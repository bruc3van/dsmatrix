# AI-Native 控制面、变更集治理与控制台原生配置整栏技术方案

- 日期：2027-01-01
- 状态：已通过源码级双盲审修订，待实施（归属 [roadmap.md](../roadmap.md) P2；L0 环境变量目录 `env-catalog.ts`、`check-env-catalog.mjs`、`environment-variables.zh.md` 与 L2 只读运行配置 `#/runtime-config` 已在 `2.3.0` 先期落地，其余变更集与 Copilot 整栏待阶段 1 实施）
- 基线版本：`v2.3.0` / `console-v2.3.0`（`PROTOCOL_VERSION = 20`，`Migration 47`；阶段 1 保持 `PROTOCOL_VERSION = 20` 并新增 `Migration 48`，阶段 2 升级至 `PROTOCOL_VERSION = 21` 并新增 `Migration 49`）
- 关联文档：[统一执行节点、Web 工作台与自主任务调度技术设计](../archive/unified-execution-and-automation-design.md)、[企业安全护栏与网关防泄漏技术设计](../archive/security-guardrails-design.md)、[企业知识库模块技术设计](../archive/enterprise-knowledge-base-design.md)、[统一 IM 会话调度网关、扫码建连与多渠道 Agent 协同技术方案](../archive/im-agent-dispatch-gateway-design-2026-12-29.md)、[统一前端与 UI 设计规范](../ui-design-guide.md)、[核心编码准则](../core-guidelines.md)、[ADR-0002](../adr/0002-desired-state-reconciliation.md)、[ADR-0003](../adr/0003-signatures-and-device-proof.md)、[ADR-0004](../adr/0004-hard-and-soft-controls.md)、[ADR-0005](../adr/0005-portable-storage-tenant-id.md)、[ADR-0011](../adr/0011-ai-native-control-plane-and-console-copilot.md)

---

## 一、背景、现网诊断与方案选型

### 1.1 现网控制面复杂度事实

管理控制台（[nav-config.ts](../../apps/console/src/nav-config.ts)、[app.ts](../../apps/console/src/app.ts)）在导航表层归并为 6 个分组、13 个侧边栏入口，底层实际涵盖 **32 条 Hash 路由、25 个功能页/多 Tab 编辑器与 18 类核心配置实体**；服务端对应的管理与端侧接口分布在 [apps/server/src/routes/](../../apps/server/src/routes) 下的 23 个路由文件中。

| 配置链路 | 跨菜单依赖范围 | 现存运维问题 |
| --- | --- | --- |
| **基础可用初始化**（登录、模型、策略、接入分发） | 跨 6 个菜单：`#/overview` → `#/identity` → `#/members` → `#/models` → `#/profiles` → `#/distribution` | 依赖关系串行，缺失任一前置项会导致下游能力不可用；缺少统一体检、一次性拓扑校验与单事务落库 |
| **全套无人值守自动化与 IM 派单** | 跨 10–12 个菜单：叠加 `#/mcps`、`#/skills`、`#/knowledge`、`#/quotas`、`#/security`、`#/service-accounts`、`#/runners`、`#/schedules`、`#/im-bindings` | 隐性约束分散，例如定时任务归档要求服务账号具备目标知识库 `maintain` 权限，代理 MCP 身份头依赖成员扩展属性或 OIDC Claim 映射 |
| **现有半自动化机制** | 19 个场景模板（[scene-packs.ts](../../apps/console/src/scene-packs.ts)）、26 家模型预设（[presets.ts](../../apps/console/src/presets.ts)）、资产反向关联（[asset-profiles.ts](../../apps/console/src/asset-profiles.ts)）、同步状态条（[rollout.ts](../../apps/console/src/rollout.ts)） | 场景模板仅支持首次新建、无法增量修订或合并至已有场景包；反向关联在前端循环调用多次 `PUT`，中途遭遇并发冲突会留下部分生效状态；`rolloutPanel` 仅做只读同步状态统计，缺乏变更前全局影响面推演 |
| **权限与防锁死约束** | [app-auth-guards.ts](../../apps/server/src/app-auth-guards.ts) 中的 `computeCapabilities`、`assertAdminChangeAllowed`、`assertFormalLoginRemains` | 支持传统单管理员、三员分立（`sysadmin`、`secadmin`、`auditor`）与委派 `kb_manager`；字段级写权限、跨员边界及防锁死校验分散在各路由处理器内，人工排查 `403` / `409` 成本高 |

### 1.2 服务器部署与源码级约束核验

经对照仓库及 `upstream/deepseek-harness` 源码核验，确认五项直接决定架构边界的技术事实：

1. **无客户端服务器环境诉求**：企业在服务器或受控跳板机完成私有化部署后，运维或管理员通常无法在本机安装桌面客户端，需要直接在浏览器打开管理控制台完成初始化、权限调整、变更预览与签批生效。
2. **默认部署不含云端工作区容器**：[docker-compose.yml](../../deploy/docker-compose.yml) 默认 `docker compose up -d` 仅启动 `server` 与 `postgres`，`@dsmatrix/orchestrator` 与 `dsmatrix-web` 属于可选 `--profile web` 扩展（单工作区容器默认占用 2 CPU / 2 GiB 内存）；首次使用 `DSMATRIX_BOOTSTRAP_TOKEN` 登录阶段尚未创建正式成员与工作区容器。
3. **同源 `<iframe>` 嵌入托管 DSH Web 击穿安全边界**：
   - [http.ts](../../apps/server/src/http.ts) 默认以 `Path=/` 签发 `dsmatrix_console` 与 `dsmatrix_web` Cookie；[app-auth-guards.ts](../../apps/server/src/app-auth-guards.ts) 的 `crossSiteWrite()` 放行 `Sec-Fetch-Site: same-origin` 请求。
   - 在浏览器同源策略（SOP）下，与 `/console/` 同源的 `/app/:workspaceId/` `<iframe>` 内脚本可直接附带 `dsmatrix_console` Cookie 调用 `/admin/api/*` 写接口与 Commit 接口，亦可读写 `window.parent.document` 监听父窗口密码框并篡改 Diff DOM。
   - 现网休眠唤醒过渡页（[pages.ts](../../apps/server/src/pages.ts)）、`/v1/web/workspaces/:id/status` 轮询接口与错误页均依赖 `Path=/` Cookie 且下发 `frame-ancestors 'none'`；混用 `Path=/app/` 会造成 401 轮询死循环、同名 Cookie 阴影覆盖与登出遗留。
   - 上游 `upstream/deepseek-harness/packages/client/ui-layout/src/client/AppFrame.tsx` 在容器宽度 `< 768px` 时强制切换至 `drawer` 模式，使用构建期哈希 CSS Modules 类名，并在抽屉打开时向主对话区写入 `inert="inert"`；通过外置 CSS 隐藏侧栏存在交互锁死与随上游升级返工风险。
4. **POSIX 控制桥与上游 MCP HTTP 传输约束**：
   - [user-control-bridge.ts](../../packages/runner/src/user-control-bridge.ts) 在 macOS 与 Linux（含全部托管 Web 容器）上监听 `0o600` Unix Domain Socket（`socketPath`），上游 `upstream/deepseek-harness/packages/mcp/mcp-client/src/transport.ts` 的 `StreamableHTTPClientTransport` 仅支持标准 HTTP/HTTPS URL。
   - [catalog.ts](../../packages/security-policy/src/catalog.ts) 与 [guard-plugin.ts](../../src/workbench-plugin/host/security/guard-plugin.ts) 在 `denyCapabilities: ['mcp']` 时会拦截全部 `mcp__*` 工具，并对全部 `mcp__*` 入参强制执行客户端 DLP 扫描（可能误拦安全策略探测样本）。
5. **存储、网关与文件行数棘轮约束**：
   - [db.ts](../../apps/server/src/db.ts) 在 SQLite 与 PostgreSQL 的事务子句柄均禁止嵌套事务（`nested transactions are not supported`），PostgreSQL 默认 `SERIALIZABLE`；[audit.ts](../../apps/server/src/audit.ts) 与全仓 `store.ts` 约定使用 `{ isolation: 'read_committed' }` 并在事务开头调用 `lockAuditChain(tx, tenantId)`。
   - [gateway.ts](../../apps/server/src/gateway.ts) 仅负责虚拟 Key 签发与吊销，实际转发位于 [proxy.ts](../../apps/server/src/proxy.ts)（仅 `DSMATRIX_GATEWAY=direct` 启用）；`upstreams` 表无 `api` 协议列，仅转发 OpenAI 风格路径。
   - [file-size.baseline.json](../../scripts/file-size.baseline.json) 对 [app.ts](../../apps/console/src/app.ts)（1531/1531）、[page-members.ts](../../apps/console/src/page-members.ts)（1949/1949）、[page-security.ts](../../apps/console/src/page-security.ts)（1792/1792）、[page-models.ts](../../apps/console/src/page-models.ts)（1089/1089）、[style.css](../../apps/console/style.css)（1535/1545）及服务端核心文件实施严格行数棘轮。

### 1.3 候选方案对比与 3–5 年演进基线

| 维度 | 方案 A：1:1 将 80+ 管理路由直出为可写 MCP 工具 | 方案 B：控制台同源 `<iframe>` 强嵌托管 DSH Web | 方案 C：仅由独立桌面端或 Web 端接入 AI 配置 | 方案 D（选定）：统一领域动作层 + 声明式 ChangeSet + 控制台右侧纯净原生整栏 + 端侧原生插件 + 外部 `/v1/admin-mcp` |
| --- | --- | --- | --- | --- |
| **无客户端单机服务器可用性** | 依赖外部 MCP 客户端 | 默认 `server + postgres` 与 `bootstrap` 均不可用 | 无法覆盖无客户端或未装 Web 端的服务器 | 服务端纯净原生整栏在单机、`bootstrap` 与集群部署均开箱即用 |
| **浏览器与会话安全边界** | 模型可直写生产表，违背 ADR-0004 | SOP 下击穿 `dsmatrix_console` Cookie 与父窗口密文隔离 | 端侧设备通道难以分辨人工点击与被攻破容器 | 零同源 `<iframe>`；控制台严格 CSP 唯一承接签批与密文；端侧硬拒绝 Commit |
| **跨菜单原子性与预览** | 碎片化串行调用，半途失败产生脏态 | 强依赖上游窄栏 CSS 裁剪与巨型页双态改造 | 须跨窗口切换核对控制台视图 | 单 ChangeSet 支持 `$ref` 拓扑、无锁快照仿真、独立只读 `/diff` 预览视图、单事务提交与分级回滚 |
| **POSIX 与上游升级稳定性** | 上下文开销大，工具误选率高 | 受上游 `AppFrame` 布局与哈希类名迭代影响持续返工 | 须单独维护端侧与控制台两套逻辑 | 端侧直接复用原生 `ctx.tools` 走 UDS 控制桥；零新增 `upstream-patches/` 补丁 |
| **开放标准与外部生态** | 过度耦合内部 REST 路径 | 绑定特定容器形态 | 缺少标准对外 MCP 端点 | `/v1/admin-mcp` 以标准 Streamable HTTP + OAuth 2.1（独立 `mcp_oauth` 会话隔离）服务外部客户端 |

**六项长期演进基线**：

1. **Plan 与 Commit 物理分离（ADR-0004）**：AI 对话循环、端侧插件与 `/v1/admin-mcp` 仅拥有只读诊断、无锁仿真与草案起草（Propose）权限；任何生产配置落库必须经由受信任控制台人类签批接口并绑定规范化摘要 `plan_digest`。
2. **单一真相源领域动作注册表（[core-guidelines.md](../core-guidelines.md) `B.2`、`G.4`、`G.6`）**：所有管理写操作收口至与传输层无关的 `Admin Action Facade`，参数契约严格对齐现有协议与路由字段。
3. **前移零大模型接触密钥注入（Zero-LLM Secret Ingress）**：防泄漏检查前移至前端发送前与进模型前，所有密钥字段强制匹配 `$secret:<slot>` 占位正则，真实密文由控制台原生密码框直传服务端加密入库。
4. **单域零同源 `<iframe>` 原则**：托管 DSH Web（`/app/`）回归独立标签页承担大文件分析与复杂工作流编排，产出 ChangeSet ID 后统一回跳控制台签批。
5. **开放协议向前兼容与零新增上游补丁**：保持 `upstream/deepseek-harness` 只读子模块策略，`/v1/admin-mcp` 首版标注标准 MCP `ToolAnnotations`，并预留 `action_schema_version` 与异步任务句柄演进点。
6. **代码派生与版本锁定的持续保鲜产品知识体系**：产品使用指导、功能说明与排障答疑以 L0 源码元数据自动派生和 L1 白名单正式文档为权威源，构建期编译为离线知识包随容器镜像交付（零外置向量库依赖），并通过 `check:product-kb` 静态门禁保障持续迭代同步。

---

## 二、总体架构与四层职责边界

### 2.1 系统全景架构图

```mermaid
flowchart TB
  subgraph Console["浏览器管理控制台 (/console/) — 严格 CSP、零同源 iframe"]
    Nav["左侧导航栏（展开右栏时自动缩窄）"]
    Main["中部主视图（常规表单页 / 独立只读预览视图 copilot-preview.ts）"]
    Rail["右侧纯净原生整栏（copilot-rail.ts / copilot.css / 服务端 SSE）"]
    Modal["父窗口权威确认层（原生 dialog / $secret 密文槽 / L1 与 L2 Step-Up）"]
  end

  subgraph DshClients["独立 DSH 端与外部 MCP 客户端（仅限 Read / Diagnose / Propose）"]
    WebTab["托管 DSH Web（独立标签页 /app/）"]
    Desktop["桌面客户端（独立窗口）"]
    Plugin["@dsmatrix/plugin-admin-copilot（原生 ctx.tools / ActionCards 跳转兜底）"]
    Bridge["父进程 UserControlBridge（POSIX UDS socketPath + Ed25519 设备证明）"]
    ExtMcp["外部标准 MCP 客户端（OAuth 2.1 + PKCE）"]
  end

  subgraph Server["DSMatrix 管理服务端 (apps/server)"]
    direction TB
    L3A["协议接入层：admin-copilot 推理循环与工具执行器 / /v1/admin-agent/tools / /v1/admin-mcp"]
    L3B["治理编排层：ChangeSet 引擎（ConfigSnapshotReader 无锁仿真 / RFC 6902 Diff / 混合乐观锁 / dual_role 双签）"]
    L3C["领域执行层：Admin Action Facade（*InTx 纯 SQL 原语 / postCommitEffects / 三员与防锁死守卫）"]
    KB["离线产品知识包（dist/product-kb.json，构建期由源码与白名单文档编译）"]
    DB["可移植存储（PostgreSQL / SQLite）：admin_change_sets / admin_copilot_* / 业务表 / 哈希链审计"]
    L3A --> L3B
    L3A --> KB
    L3B --> L3C
    L3C --> DB
  end

  Nav --- Main
  Main <-->|"页面焦点上下文 / 独立 Diff 预览 / 生效热刷新"| Rail
  Rail -->|"同窗口直接唤起"| Modal
  Modal -->|"dsmatrix_console + Origin 校验 + plan_digest + step_up_token + secrets"| L3B
  Rail -->|"POST /admin/api/copilot/chat (SSE)"| L3A
  WebTab --- Plugin
  Desktop --- Plugin
  Plugin -->|"socketPath UDS"| Bridge
  Bridge -->|"Bearer + Ed25519 Device Proof（拒绝对话直签 Commit）"| L3A
  WebTab -.->|"新标签页链接回跳 /console/#/change-sets/:id 签批"| Modal
  ExtMcp -->|"OAuth 2.1 (session.kind=mcp_oauth, scope=admin:mcp:propose)"| L3A
```

### 2.2 四层职责划分

1. **领域执行层（`apps/server/src/admin-actions/`）**：维护全部控制面写操作的声明式注册表。每个动作对齐既有 `@dsmatrix/protocol` 与 HTTP 路由字段，拆分出不自启事务的纯 SQL 原语 `applyInTx(tx, ...)`、事务外副作用 `postCommitEffects[]`、角色能力判定（`AdminCapabilities`）、不可逆性分类（`reversibility`）与并发键提取。传统 `/admin/api/*` 写路由分阶段替换为薄委托层。
2. **治理编排层（`apps/server/src/admin-changeset-store.ts`、`admin-changeset-engine.ts`、`routes/admin-changesets.ts`）**：管理 `admin_change_sets`、`admin_change_set_approvals` 与 `admin_step_up_tokens` 生命周期，基于内存只读快照 `ConfigSnapshotReader` 执行无锁 Dry-Run 仿真，输出标准化 RFC 6902 Diff 与影响面报告，并执行 `READ COMMITTED` + 租户变更集咨询锁 + `lockAuditChain` 的单事务提交。
3. **协议接入层（`apps/server/src/admin-copilot/`、`apps/server/src/admin-mcp/` 与 `apps/server/src/routes/admin-agent.ts`）**：
   - `admin-copilot/runner.ts` 提供零容器进程内 Tool-Calling 循环，搭配独立的轻量化推理客户端 `admin-copilot/llm-client.ts`（显式适配 `direct`、`litellm` 与 `none` 三类网关部署模式，明确与仅负责签发吊销虚拟 Key 的 [gateway.ts](../../apps/server/src/gateway.ts) 职责分离）。
   - `admin-copilot/product-kb.ts` 加载构建期生成的离线知识包 `apps/server/dist/product-kb.json`，提供基于内存 BM25、中文 Bigram 与精确技术符号加权的只读产品文档检索引擎。
   - `/v1/admin-agent/tools/*` 服务 DSMatrix 桌面端与全屏 Web 端的 `UserControlBridge` 设备证明通道（仅 Read / Diagnose / Propose）。
   - `/v1/admin-mcp` 对外提供标准 Streamable HTTP MCP 服务端，专职服务外部标准 MCP 客户端与 `dsh` CLI（强制 OAuth 2.1 + PKCE 与 `session.kind = 'mcp_oauth'` 隔离，严禁读取 Cookie）。
4. **多端交互层（`apps/console/src/copilot-rail.ts`、`copilot-shell.ts`、`copilot-preview.ts`、`page-change-sets.ts` 与 `packages/admin-copilot-plugin/`）**：
   - 管理控制台右侧纯净原生整栏为全部部署形态下的统一主入口，零同源 `<iframe>`，配合独立只读预览视图与原生 `<dialog>` 权威确认层形成完整闭环。
   - 独立 DSH 桌面端与全屏 Web 端通过 `@dsmatrix/plugin-admin-copilot` 注册原生 `ctx.tools`（`dsmatrix_admin_*`），承担大文件分析（如 CSV / 制度 PDF 结构化抽取）与复杂规划，完成后统一通过控制台链接完成人机确认。

---

## 三、服务端控制面领域层与变更集状态机

### 3.1 声明式 Domain Action 注册表契约

在 `apps/server/src/admin-actions/types.ts` 定义与传输层无关的领域动作契约，遵循 [core-guidelines.md](../core-guidelines.md) `G.2`、`G.8` 与 `B.2`：

```ts
export type AdminRequiredRole = 'system' | 'security' | 'kb_global' | 'kb_space_manage'
export type ChangeSetRiskLevel = 'low' | 'medium' | 'high' | 'critical'
export type ActionReversibility = 'full' | 'partial' | 'partial_requires_secrets' | 'irreversible'

export interface PostCommitEffect {
  readonly kind:
    | 'reload_identity'
    | 'invalidate_store_cache'
    | 'invalidate_metering_cache'
    | 'invalidate_security_cache'
    | 'offboard_user'
    | 'revoke_device'
    | 'bump_kb_min_revisions'
    | 'prune_kb_subscriptions'
    | 'notify_revision'
    | 'wake_approvals'
  readonly payload: Readonly<Record<string, unknown>>
}

export interface AdminDomainAction<TParams, TRollback = Record<string, unknown>> {
  readonly opType: string
  readonly schemaVersion: number
  readonly domain: AdminConfigDomain
  readonly requiredRole: (params: TParams, ctx: AdminActionEvalContext) => readonly AdminRequiredRole[]
  readonly paramSchema: JsonSchemaObject
  readonly secretSlots?: (params: TParams) => readonly SecretSlotDescriptor[]
  readonly reversibility: ActionReversibility
  readonly requiresIdentityMutex?: boolean
  readonly extractConcurrencyKeys: (tx: Db, params: TParams, refMap: RefResolutionMap) => Promise<readonly ConcurrencyKey[]>
  readonly classifyRisk: (params: TParams, sim: OperationSimulationResult) => ChangeSetRiskLevel
  readonly simulate: (snapshot: ConfigSnapshotReader, actor: AdminActionActor, params: TParams, refMap: RefResolutionMap) => OperationSimulationResult
  readonly captureRollback: (tx: Db, params: TParams, refMap: RefResolutionMap) => Promise<TRollback>
  readonly applyInTx: (
    tx: Db,
    actor: AdminActionActor,
    params: TParams,
    refMap: RefResolutionMap,
    secrets: Readonly<Record<string, string>>,
  ) => Promise<{ result: OperationApplyResult; effects: readonly PostCommitEffect[] }>
  readonly buildAuditDetail: (params: TParams, result: OperationApplyResult) => Record<string, unknown>
}
```

**刚性安全与迁移约束**：
- `applyInTx` 严格限定为不自启内部事务的纯 SQL 原语（避免触发 [db.ts](../../apps/server/src/db.ts) 的 `nested transactions are not supported`）；现有 `store.ts`、`metering.ts`、`knowledge-store.ts` 须在阶段 1 拆出对应 `*InTx(tx, ...)` 函数。
- **永久禁止**在 `AdminActionRegistry` 中注册关闭 `three_admin_mode` 的动作（延续 [admin-users-org.ts](../../apps/server/src/routes/admin-users-org.ts) 的 `three_admin_disable_requires_cli` 安全约束）。
- 涉及知识空间内容或目录路径的操作，**禁止**与归属 `secadmin` 职责域的操作合并在同一份变更集内（强制拆单，防止向 `secadmin` 泄露知识库内容元数据）。
- 所有涉及身份源、管理员角色/状态、密码登录策略或三员开启的动作须标记 `requiresIdentityMutex: true`，Commit 外层统一进入 `identity.mutateIdentity()` 串行互斥区并在提交后执行 `reload_identity` 副作用。

### 3.2 变更集状态机与分级回滚规则

```mermaid
stateDiagram-v2
  [*] --> draft : "admin_create_changeset"
  draft --> draft : "admin_update_changeset"
  draft --> planned : "admin_plan_changeset（无锁快照仿真通过）"
  planned --> awaiting_confirmation : "冻结 plan_digest 与 expires_at"
  awaiting_confirmation --> draft : "admin_update_changeset（解锁重编，旧摘要失效）"
  awaiting_confirmation --> partially_approved : "三员 dual_role 模式完成单侧签批"
  partially_approved --> committing : "另一侧签批完成且复检通过"
  awaiting_confirmation --> committing : "L1 或 L2 签批完成且复检通过"
  committing --> committed : "单事务写入 + 递增 revision + 审计上链 + postCommitEffects"
  committing --> failed : "并发乐观锁冲突或约束校验失败（事务完整回滚）"
  awaiting_confirmation --> rejected : "管理员驳回"
  partially_approved --> rejected : "任一签批角色驳回"
  awaiting_confirmation --> expired : "超过 expires_at（默认 15 分钟）"
  partially_approved --> expired : "超过 expires_at"
  committed --> rolled_back : "关联回滚 ChangeSet 提交生效"
```

**分级回滚规则（由 `reversibility` 元数据决定）**：
- `full`：自动基于 `rollback_snapshot_json` 生成完整逆向变更集，重走 `plan` 与人类确认流程。
- `partial`：例如停用成员引发的 `offboard()` 级联销毁（吊销设备、清除订阅、解绑工作区与 IM 会话），逆向草案仅恢复账号启用状态并明确提示管理员无法自动恢复历史设备与会话。
- `partial_requires_secrets`：例如修改或删除模型上游 API Key、OIDC Client Secret、IM Secret、MCP 认证头或成员密码，回滚草案为相应字段生成 `$secret:*` 占位槽位，要求管理员显式录入目标密文（禁止静默复活旧密文）。
- `irreversible`：例如开启三员分立（`three_admin_mode = true`）、吊销设备与轮换 HMAC 密钥，系统拒绝自动生成回滚草案并明确标注不可逆影响范围。

### 3.3 跨实体 `$ref` 声明式操作语法（严格对齐现网 Schema）

底层领域动作参数严格复用 `@dsmatrix/protocol` 与现有 `/admin/api/*` 路由字段名；针对 AI 高频使用的快捷配置语义（如将目录模型挂载至公司网关路由或按岗位模板配置工具禁用），提供服务端确定性展开动作（`profile.set_catalog_models`、`profile.apply_permission_template`）。以下为「迪思矩阵科技有限公司」初始化示例：

```json
[
  {
    "ref": "dept_rd",
    "op": "department.upsert",
    "params": { "path": "迪思矩阵科技有限公司/研发部" }
  },
  {
    "ref": "up_deepseek",
    "op": "catalog.upstream.create",
    "params": {
      "name": "DeepSeek 官方",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKey": "$secret:deepseek_api_key"
    }
  },
  {
    "op": "catalog.model.upsert",
    "params": {
      "upstreamId": "$ref:up_deepseek",
      "id": "deepseek-chat",
      "name": "DeepSeek Chat",
      "upstreamModel": "deepseek-chat",
      "prices": { "input": 2, "output": 8, "cacheRead": 0.5 }
    }
  },
  {
    "ref": "profile_rd",
    "op": "profile.upsert",
    "params": {
      "name": "研发岗位",
      "spec": { "securityProfile": "standard" }
    }
  },
  {
    "op": "profile.set_catalog_models",
    "params": {
      "profileId": "$ref:profile_rd",
      "modelIds": ["deepseek-chat"],
      "defaultModelId": "deepseek-chat"
    }
  },
  {
    "op": "profile.apply_permission_template",
    "params": {
      "profileId": "$ref:profile_rd",
      "templateId": "engineering"
    }
  },
  {
    "op": "binding.set",
    "params": {
      "profileId": "$ref:profile_rd",
      "targetType": "department",
      "targetId": "$ref:dept_rd"
    }
  },
  {
    "op": "quota.upsert",
    "params": {
      "targetType": "llm",
      "scopeType": "department",
      "scopeId": "$ref:dept_rd",
      "period": "month",
      "metric": "cost",
      "amount": 3000,
      "action": "block"
    }
  }
]
```

其中 `profile.set_catalog_models` 在服务端确定性编译为 `ProfileSpec.models`（`{ providers: Record<string, ModelRoute>, default?: { provider, model } }`）；`profile.apply_permission_template` 复用 [policy-model.ts](../../apps/console/src/profiles/policy-model.ts) 的模板展开规则编译为 `ProfileSpec.tools`（`{ deny, denyCapabilities, message }`）。

### 3.4 无锁内存快照 Dry-Run 仿真引擎（`ConfigSnapshotReader`）

为彻底避免在 SQLite 主连接 `enqueue` 队列中持有长时 `BEGIN IMMEDIATE` 写事务并回滚，或污染 `store` / `securityStore` / `metering` 的进程级闭包缓存，Dry-Run 仿真采用独立的只读内存快照模型：

1. **单次只读快照加载**：在一次 `repeatable_read_ro` 事务中批量读取租户当前配置行（`tenants`、`departments`、`profiles`、`profile_bindings`、`tenant_security_policies`、`upstreams`、`catalog_models`、`quotas`、`kb_spaces`、`kb_permissions` 及抽样最多 20 名受影响活跃成员与身份源汇总元数据）至内存对象。
2. **内存 Overlay 叠加推演**：构造 `OverlaySnapshotReader`，按变更集顺序逐项应用 `simulate()` 并维护虚拟 `$ref` 映射与虚拟行表，随后直接复用纯函数 `@dsmatrix/protocol` 的 `mergeProfiles()`、@dsmatrix/security-policy 的策略合并函数及 `detectMergedConflicts` 计算代表成员的真实合并后生效差异与冲突提示。
3. **权责与安全不变式预检**：汇总操作所需 `requiredRoles`；校验 `three_admin_mode` 下是否禁止跨知识库内容与 `secadmin` 合并；校验创建者与潜在签批人不存在自禁用或自降权；基于快照与当前 `identity` 元数据预演 `assertAdminChangeAllowed` 与 `assertFormalLoginRemains`。
4. **混合乐观锁采集（适配现网无版本列表）**：
   - 具备单调版本列的表直接采集版本号：`tenants.config_revision`、`profiles.current_version`、`scheduled_jobs.schedule_version`；
   - 无版本列或仅含毫秒级 `updated_at` 的表（如 `departments`、`profile_bindings`、`kb_permissions`、`tenant_security_policies`、`users`、`upstreams`、`catalog_models`、`quotas`、`identity_settings`、`im_channel_bindings`）采集受影响行集或查询作用域的规范化内容哈希 `sha256(canonicalJson(rows))`。
5. **摘要冻结与标准化 Diff 生成**：生成 RFC 6902 JSON Patch 数组、脱敏字段级 Before/After 摘要与风险分级，计算 `plan_digest = sha256(canonicalJson({ tenantId, actionSchemaVersion, baseRevision, concurrencyKeys, operations, requiredSecrets }))` 并设置 `expires_at = now + 900_000`（默认 15 分钟）。

### 3.5 可移植数据库 Schema（`Migration 48`，遵守 ADR-0005）

在 [migrations-post44.ts](../../apps/server/src/migrations-post44.ts) 追加 `id: 48` 迁移，仅使用 PostgreSQL 与 SQLite 公共子集：

```sql
CREATE TABLE IF NOT EXISTS admin_change_sets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  creator_user_id TEXT NOT NULL,
  creator_device_id TEXT,
  session_ref TEXT,
  action_schema_version INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  intent_category TEXT NOT NULL,
  operations_json TEXT NOT NULL,
  required_secrets_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  base_revision BIGINT,
  concurrency_keys_json TEXT,
  plan_digest TEXT,
  risk_level TEXT NOT NULL,
  approval_mode TEXT NOT NULL,
  required_roles_json TEXT NOT NULL DEFAULT '[]',
  reversibility TEXT NOT NULL,
  simulation_report_json TEXT,
  applied_revision BIGINT,
  result_json TEXT,
  rollback_snapshot_json TEXT,
  rolled_back_by_changeset_id TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  planned_at BIGINT,
  expires_at BIGINT,
  committed_at BIGINT
);
CREATE INDEX IF NOT EXISTS admin_change_sets_tenant_status
  ON admin_change_sets (tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS admin_change_sets_tenant_creator
  ON admin_change_sets (tenant_id, creator_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_change_sets_tenant_exp
  ON admin_change_sets (tenant_id, status, expires_at);

CREATE TABLE IF NOT EXISTS admin_change_set_approvals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  change_set_id TEXT NOT NULL,
  required_role TEXT NOT NULL,
  approver_user_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  auth_level TEXT NOT NULL,
  channel TEXT NOT NULL,
  device_id TEXT,
  comment TEXT,
  decided_at BIGINT NOT NULL,
  UNIQUE (tenant_id, change_set_id, required_role, approver_user_id)
);
CREATE INDEX IF NOT EXISTS admin_change_set_approvals_cs
  ON admin_change_set_approvals (tenant_id, change_set_id, decided_at DESC);

CREATE TABLE IF NOT EXISTS admin_copilot_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  messages_json TEXT NOT NULL DEFAULT '[]',
  updated_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_copilot_sessions_owner
  ON admin_copilot_sessions (tenant_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS admin_copilot_sessions_exp
  ON admin_copilot_sessions (tenant_id, expires_at);

CREATE TABLE IF NOT EXISTS admin_copilot_usage (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  session_id TEXT,
  gateway_mode TEXT NOT NULL,
  upstream_id TEXT,
  model TEXT NOT NULL,
  prompt_tokens BIGINT NOT NULL DEFAULT 0,
  completion_tokens BIGINT NOT NULL DEFAULT 0,
  cached_tokens BIGINT NOT NULL DEFAULT 0,
  estimated_cost_micros BIGINT,
  latency_ms BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_copilot_usage_tenant_time
  ON admin_copilot_usage (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_step_up_tokens (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  change_set_id TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  auth_level TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  consumed_at BIGINT
);
CREATE INDEX IF NOT EXISTS admin_step_up_tokens_exp
  ON admin_step_up_tokens (tenant_id, expires_at);
```

**配额与留存清理（接入 [retention.ts](../../apps/server/src/retention.ts)）**：
- 单管理员未终态草案（`draft` / `planned` / `awaiting_confirmation` / `partially_approved`）上限 50 条；
- 单份变更集 `operations_json` 上限 100 项；
- 过期 `admin_step_up_tokens` 与 `admin_copilot_sessions`（默认空闲 TTL 24 小时）定期清理；
- 终态变更集的 `simulation_report_json` 默认保留 90 天，到期清空大字段并保留摘要、操作与审计关联字段；
- `admin_copilot_usage` 独立于 `gateway_requests` 存储，确保 `bootstrap` 虚拟主体与管理员对话开销不计入员工业务配额 `usedBy()` 或默认用量报表 `COUNT(DISTINCT user_id)`。

**事务隔离级别与全局锁序约定（与 [audit.ts](../../apps/server/src/audit.ts) 与 `store.ts` 严格对齐）**：
1. 若变更集包含任一 `requiresIdentityMutex: true` 的动作，Commit 外层先获取 `identity.mutateIdentity()` 互斥锁。
2. 数据库事务统一调用 `retryTransaction(db, fn, { isolation: 'read_committed' })`。
3. 事务内固定按以下顺序执行：
   1. 在 PostgreSQL 上获取租户变更集串行咨询锁 `pg_advisory_xact_lock(hashtext('dsmatrix:changeset:' || $1))`（消除 `READ COMMITTED` 下并发管理员降级或删除最后登录方式引发的 Write Skew）；
   2. 调用 `await lockAuditChain(tx, tenantId)`（与现有 `store.ts`、`routes/skills-mcps.ts`、`identity/sync.ts` 锁序一致，消除 AB-BA 死锁与 `audit_events` 主键 `23505`）；
   3. 条件更新占锁 `admin_change_sets`（`WHERE tenant_id = $1 AND id = $2 AND plan_digest = $3 AND status IN ('awaiting_confirmation', 'partially_approved')`），保证幂等防重；
   4. 重算全部 `concurrency_keys_json`（版本号或规范化内容哈希），任一漂移即回滚返回 `409 changeset_stale`；
   5. 复检全部签署主体（创建者与所有审批人）的实时 `AdminCapabilities`、自停用/自降权限制及防锁死不变式；
   6. 顺序执行各动作的 `applyInTx` 写入并收集 `postCommitEffects[]`；
   7. 递增 `tenants.config_revision`，将 `admin_change_sets` 更新为 `committed`，调用 `appendAuditInTransaction` 写入变更集及子动作审计事件。
4. 事务提交成功后，依次执行 `postCommitEffects[]`（重载身份连接器、失效各 Store/Metering/Security 缓存、执行 `offboard()`、推进知识库增量版本与订阅修剪、广播 `revisionNotifier`）。

---

## 四、控制面工具接口与 `/v1/admin-mcp` 协议设计

### 4.1 三条隔离接入通道（严禁复用 `sk-dsmatrix-*` 与 Cookie）

| 接入通道 | 适用端形态 | 传输与认证方式 | 权限边界与红线 |
| --- | --- | --- | --- |
| **通道 1：控制台进程内直调** | 管理控制台右侧原生整栏 | 同进程函数调用，绑定已校验的 `dsmatrix_console` 会话（含 `bootstrap`）与实时 `AdminCapabilities` | 仅在服务端进程内运行，不经外部 HTTP；严格执行 `Origin` / `Sec-Fetch-Site` 防 CSRF |
| **通道 2：控制桥设备通道** | DSMatrix 桌面端、全屏托管 Web 端（`/app/`） | 端侧插件注册原生 `ctx.tools`（`dsmatrix_admin_*`），经 `UserControlBridge` 的 `socketPath` UDS 由父进程附带 `Bearer access_token` + `Ed25519 Device Proof` 调服务端 `/v1/admin-agent/tools/*` | 仅限 `Read / Diagnose / Propose`；**硬拒绝** `web_managed`、`headless`、`computer_node` 及任何设备通道调用 Commit |
| **通道 3：外部标准 MCP 端点** | 独立 `dsh` CLI、第三方标准 MCP 客户端 | Streamable HTTP `/v1/admin-mcp`（阶段 2 开放），强制 **OAuth 2.1 + PKCE**（`session.kind = 'mcp_oauth'`、`scope=admin:mcp:propose`、RFC 8707 `resource` 绑定） | **严禁读取任何 Cookie**，**严禁接受 `sk-dsmatrix-*` 业务网关密钥**；仅限 `Read / Diagnose / Propose`，提交须点击返回链接回浏览器控制台完成 |

**阶段 2 OAuth 2.1 隔离改造（`Migration 49`）**：
- 为 `auth_codes`、`sessions`、`access_tokens` 三表新增 `client_id TEXT`、`scope TEXT`、`resource TEXT` 列；
- 独立划分 `session.kind = 'mcp_oauth'`，强制 `guards.signedIn()` 仅接受 `session.kind = 'client'` 并硬拒绝 `mcp_oauth`（防止受限 MCP Token 调用 `POST /v1/devices` 注册伪造设备实现全权提权）；
- 暴露 `/.well-known/oauth-protected-resource`（RFC 9728）与 `/.well-known/oauth-authorization-server`（RFC 8414），扩展 `/v1/auth/authorize` 支持预注册/受限 loopback 回调白名单（含上游 MCP 客户端的 `/mcp/oauth/callback/<sha256>`）、PKCE S256、`iss` 参数校验与显式授权同意页。

### 4.2 MCP Resources 契约（5 类只读按需读取）

| URI / 模板 | 访问范围与裁剪规则 | 返回内容 |
| --- | --- | --- |
| `dsmatrix://admin/overview` | 任意控制台角色（按 scope 裁剪） | 租户基本信息、当前 `config_revision`、登录方式健康度、初始化待办清单、三员模式状态、在线设备同步率 |
| `dsmatrix://admin/capabilities` | 任意控制台角色 | 当前调用人的 `AdminCapabilities` 矩阵及允许起草与确认的 `opType` 清单 |
| `dsmatrix://admin/schema/{domain}` | 对应域有读/写权限的角色 | 指定域的声明式操作 Schema、枚举常量、约束说明与 `reversibility` 分类 |
| `dsmatrix://admin/change-sets/{id}` | 创建者、审批人或全局只读角色（`secadmin` 自动脱敏裁剪知识库内容元数据） | 指定变更集的草案操作、干跑仿真报告、风险分级、所需密文槽及审批进度 |
| `dsmatrix://admin/docs/{docId}` | 任意控制台角色（按 `lang` 与 `applies_to_roles` 适配） | 指定产品帮助主题或正式文档章节的完整原文、配置示例、关联控制台路由与适用版本范围 |

### 4.3 高内聚领域 Tools 契约（共 13 个，附 MCP `ToolAnnotations`）

遵循 [core-guidelines.md](../core-guidelines.md) `P.1`（工具参数约定与约束写入自身 `description` 与 Schema）及 `toolLoading: 'on-demand'` 机制，按调用人实时 `AdminCapabilities` 动态裁剪工具列表；角色或 `three_admin_mode` 变动后，`/v1/admin-mcp` 下发 `notifications/tools/list_changed` 触发客户端原子刷新。

| 工具名称 | 权限门控 | `ToolAnnotations`（RO / Destructive / Idempotent / OpenWorld） | 功能与返回值 |
| --- | --- | --- | --- |
| `admin_inspect_workspace` | 任意控制台角色（按 scope 裁剪） | `true / false / true / false` | 体检租户初始化完整度、异常设备、孤立服务账号、高危告警与待审项 |
| `admin_query_entities` | 按域裁剪（`kb_manager` 仅限 `managedSpaceIds`；三员下仅 `auditor` 可查 `audit`；`secadmin` 禁查 KB 内容路径） | `true / false / true / false` | 统一分页检索 18 类配置实体与运行状态，自动脱敏密钥字段 |
| `admin_explain_effective_access` | `full` 读权限（或 `kb_manager` 限受管空间） | `true / false / true / false` | 复用合并规则输出指定成员/服务账号的 360° 生效配置与规则来源溯源 |
| `admin_validate_connectivity` | 对应域读/写权限 | `true / false / true / true` | 无副作用外部探测（OIDC Discovery/JWKS、模型上游连通、IM 通道诊断、通讯录差异预览、DLP 试测） |
| `admin_search_docs` | 任意控制台角色 | `true / false / true / false` | 基于内存 BM25、中文 Bigram、标题加权及错误码/环境变量精确匹配检索 `product-kb.json`，返回 Top-5 章节 ID、标题面包屑、片段与关联控制台路由 |
| `admin_read_doc` | 任意控制台角色 | `true / false / true / false` | 按 `docId` 与 `sectionId` 按需读取完整文档章节原文、Nginx/配置代码片段与排障步骤 |
| `admin_generate_onboarding_plan` | `canManageSystem` 或 `canManageSecurity` | `false / false / false / false` | 复用预设目录生成完整初始化 `ChangeSet` 草案 |
| `admin_diagnose_permission_gap` | `consoleScope === 'full'` | `true / false / true / false` | 反向排查无法调用模型、MCP、知识库或定时任务的根因，并可选生成修复草案 |
| `admin_create_changeset` | 非 `auditor` 管理员（`kb_manager` 强制限定 `opType` 与 `managedSpaceIds` 白名单） | `false / false / false / false` | 创建 `draft` 变更集并写入有序 `operations[]`（支持 `$ref` 与 `$secret:*` 占位槽） |
| `admin_update_changeset` | 创建者或同权管理员 | `false / false / false / false` | 增量修订草案操作，若原处于 `awaiting_confirmation` 则退回 `draft` 并作废旧摘要 |
| `admin_plan_changeset` | 创建者或同权管理员 | `false / false / true / false` | 调用 `ConfigSnapshotReader` 执行无锁 Dry-Run 仿真、冻结 `plan_digest`，返回预览与控制台确认链接 |
| `admin_list_changesets` | 按可见范围（含角色字段裁剪） | `true / false / true / false` | 分页查询待确认与历史变更集及审批状态 |
| `admin_propose_rollback` | 对应域写权限 | `false / false / false / false` | 按 `reversibility` 规则基于快照生成逆向回滚型 `ChangeSet` 草案 |

**硬性红线**：上述工具处理器集合与 `/v1/admin-mcp` 路由在代码层物理不存在 `commit` 工具。

---

## 五、控制台右侧纯净原生整栏与独立预览视图体系

### 5.1 单一纯净原生整栏与三网关模式推理适配

管理控制台顶栏右侧（用户头像左侧）常驻「配置助手」开关按钮（快捷键 `Cmd/Ctrl + J`、`aria-expanded` 与待签批角标）。无论是单机 `server + postgres` / SQLite、`bootstrap` 初始化阶段，还是已部署 `--profile web` 的集群环境，右侧整栏统一运行纯净原生 TS/DOM 模块（`apps/console/src/copilot-rail.ts`），复用 [ui.ts](../../apps/console/src/ui.ts) 与 `--dsw-*` 语义令牌，**零同源 `<iframe>`**。

1. **多副本无粘性会话与断连熔断**：
   - 对话历史持久化于 `admin_copilot_sessions` 表（服务端按 `sessionId + tenant_id + user_id` 读取）；客户端仅提交当前轮用户文本与只读聚焦上下文，**服务端严禁信任客户端回传的历史 `tool` 返回消息**。
   - SSE 流式接口 `POST /admin/api/copilot/chat` 绑定 `AbortController`；浏览器关闭或断开连接时立即取消上游模型请求并释放并发槽位。
   - 单轮上限 12 次工具调用、单请求总超时 120 秒、单租户并发限流（默认 4 路并发），全部 token 消耗落入独立 `admin_copilot_usage` 表。
2. **轻量化推理适配层（`apps/server/src/admin-copilot/llm-client.ts`）**：
   - 统一收敛至 **OpenAI Chat Completions（`POST /chat/completions` + standard `tools`）** 单一协议边界，避免在零 LLM 依赖的管理服务端维护多协议 SDK；对不支持标准 Tool-Calling 的模型在下拉选择器中显式标注能力状态。
   - 完整覆盖三种 `DSMATRIX_GATEWAY` 部署模式：
     - `direct`：读取 `metering.upstreamTarget()`（支持默认环境变量上游或目录模型，默认使用管理员所选模型）；
     - `litellm`：通过 `LITELLM_URL/v1/chat/completions` 调用（读取 `DSMATRIX_COPILOT_MODEL` 与受控服务端密钥）；
     - `none`：支持通过独立环境变量 `DSMATRIX_COPILOT_LLM_URL`、`DSMATRIX_COPILOT_LLM_KEY`、`DSMATRIX_COPILOT_MODEL` 接入专用辅助模型，未配置时友好引导至手动菜单或补配环境变量。
3. **Day-0 零模型冷启动闭环**：
   - `GET /admin/api/copilot/status` 检测到尚无可用模型上游时，在右侧整栏渲染一步模型接入引导卡（复用 [presets.ts](../../apps/console/src/presets.ts) 26 家厂商预设与 [paste.ts](../../apps/console/src/paste.ts) 解析器，API Key 经原生密码框直传服务端加密保存并测通）。
   - 首个模型启用后立即切换对话态，自动执行一次 `admin_inspect_workspace` 体检并展示初始化快捷操作芯片。
4. **托管 DSH Web 独立标签页协同**：
   - 若集群已启用 `--profile web` 且管理员拥有云端工作区权限，右侧整栏顶栏提供「在完整 Web 工作区中深度编排」外链按钮，在新标签页打开 `/app/`（支持拖入大体积 CSV 或合规制度 PDF）。
   - 外部文件辅助配置遵循**数据-指令隔离**：先由无控制面工具权限的抽取步骤将文档转换为严格 JSON Schema 草案，再交由规划工具生成 `ChangeSet`，完成后点击直达链接回到 `/console/#/change-sets/:id` 完成权威确认。
   - 注：未来如确有在控制台内嵌 DSH Web 的强诉求，须同时满足四项硬前提：配置独立跨源 `DSMATRIX_WEB_APP_ORIGIN`（与控制台不同 Origin）、统一 `dsmatrix_web` 为 `Path=/`、数据库 `sessions` 表新增 `parent_session_id` 实现全链路联锁吊销，以及上游提供不依赖哈希类名的显式嵌入布局模式。

### 5.2 左右双向协同与零侵入独立只读预览视图

1. **左→右：轻量页面焦点上下文同步**：
   - 路由切换时由 `apps/console/src/copilot-shell.ts` 将只读轻量上下文 `{ routeHash, pageId, tab, entityType, entityId, entityLabel }` 同步给右侧整栏，在输入框上方以可移除 `Pill` 芯片呈现（如 `当前聚焦：成员 · 张明`）。严禁采集或发送表单未提交密文。
2. **右→左：基于标准化 RFC 6902 Diff 的独立预览视图（零侵入存量编辑表单）**：
   - 新增只读接口 `GET /admin/api/change-sets/:id/diff`，返回统一契约：`{ changeSetId, planDigest, riskLevel, approvalMode, reversibility, patches: JsonPatchOp[], groups: EntityDiffGroup[], memberImpacts: MemberImpactSummary[], warnings: string[] }`。
   - 点击「在左侧预览」后，中部主区由独立只读模块 `apps/console/src/copilot-preview.ts` 接管渲染，顶部固定预览横幅（展示变更集编号、风险徽标、受影响人数/设备数、「退出预览」「确认并正式生效」），主体按实体分组展示语义化 Before → After 对比，并直接复用现有纯展示组件：`renderEffectiveSecuritySummary`（[page-security.ts](../../apps/console/src/page-security.ts)）、`summarizeState`（[page-members.ts](../../apps/console/src/page-members.ts)）与 `profiles/preview-drawer.ts` 的冲突检测模型。
   - 存量 5 个巨型命令式表单页（`page-members.ts`、`page-security.ts`、`page-profiles.ts`、`page-models.ts`、`page-quotas.ts`）保持原样零双态侵入，杜绝预览态误调写接口风险。
3. **生效后热刷新与脏表单保护**：
   - Commit 成功后退出预览视图并刷新侧边栏角标（`/admin/api/navigation`）；若管理员原停留页面位于 `affectedRoutes` 且 `dirty === false`，立即重载最新数据；若 `dirty === true`，弹出非阻断 Toast 与「刷新以查看最新配置」按钮保护手工草稿。
4. **产品指导回答与控制台操作衔接**：
   - 命中 `product-kb.json` 的产品说明或排障回复在末尾附带可点击导航芯片（如 `[前往：登录与通讯录 #/identity]`），点击直接在中部主视图跳转定位；
   - 涉及可执行配置的问题在解释原理、前提条件与影响后，提供一键衔接起草对应 `ChangeSet` 并进入预览；
   - 每条产品指导回答底部提供轻量「有帮助 / 未解决」匿名标记（阶段 3 启用统计），仅记录 `topic_id`、`helpful`、`missing_category` 与 `server_version`，严禁记录对话正文与租户业务数据。

### 5.3 样式解耦、CSP 保持与文件行数棘轮合规

- **独立样式表与门禁适配**：新增 `apps/console/copilot.css` 承载三栏 Grid 覆盖、整栏对话流、四断点响应式（`>= 1440px` 三栏并排、`1024px–1439px` 左栏自动缩窄 `56px` 图标轨、`<= 1023px` 右侧浮层抽屉、`<= 767px` 全屏抽屉且输入框字号 `>= 16px`）及预览高亮样式。阶段 1 同步更新：
  - `apps/console/index.html` 引入 `copilot.css`；
  - [scripts/build-console.mjs](../../scripts/build-console.mjs) 静态复制列表增加 `'copilot.css'`；
  - [scripts/check-console-logic.mjs](../../scripts/check-console-logic.mjs) 改为扫描控制台全部非 `tokens.css` 样式表执行令牌/圆角/描边/字重/hover 与未定义类名检查。
- **0 余量基线文件保护**：新增路由接线与三栏开关逻辑沉淀在独立模块 `apps/console/src/copilot-shell.ts`，仅在 [app.ts](../../apps/console/src/app.ts)（基线 `1531/1531`）与 [style.css](../../apps/console/style.css)（基线 `1535/1545`）做最小化挂载替换并保证净增行 `<= 0`，严格通过 `pnpm run check:file-size`。
- **零 CSP 放宽**：[console-static.ts](../../apps/server/src/routes/console-static.ts) 维持既有严格策略 `default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`，无需新增 `frame-src`。

---

## 六、产品使用指导、离线知识包与持续迭代保鲜体系

控制面 AI 对话同时承担「产品使用指导、功能说明与排障答疑」职责，与声明式变更集共同构成「咨询原理 → 结合实态定位 → 预览并确认配置」闭环。本节定义四层权威知识源、零外置依赖构建期离线知识包以及面向持续迭代的自动保鲜工程门禁。

### 6.1 四层权威产品知识模型与防污染边界

| 层次 | 知识内容 | 权威来源 | 防漂移与防污染机制 |
| --- | --- | --- | --- |
| **L0：代码自动派生事实（Code-as-Truth）** | 控制台菜单与路由地图、公开环境变量与默认值、错误码业务解释、岗位权限模板、模型/MCP 预设、内置 DLP 规则目录、领域动作 Schema | [nav-config.ts](../../apps/console/src/nav-config.ts)、[app.ts](../../apps/console/src/app.ts)（`ROUTES`）、[config.ts](../../apps/server/src/config.ts)、[api.ts](../../apps/console/src/api.ts)（`KNOWN_ERRORS` / `ALL_ERROR_DESCRIPTIONS`）、[policy-model.ts](../../apps/console/src/profiles/policy-model.ts)、[presets.ts](../../apps/console/src/presets.ts)、[scene-packs.ts](../../apps/console/src/scene-packs.ts)、[dlp.ts](../../packages/security-policy/src/dlp.ts)、`admin-actions/` | 构建期由脚本直接从源码元数据抽取生成，新增菜单、环境变量、错误码与动作零人工二次维护 |
| **L1：随版本封包的正式用户文档（Docs-as-Code）** | 企业部署、SSO 与通讯录接入、模型网关与额度、知识库治理、桌面客户端行为、安全与合规说明、高频排障主题页 | 严格白名单：[enterprise.zh.md](../enterprise.zh.md) / [enterprise.md](../enterprise.md)、[user-guide.zh.md](../user-guide.zh.md) / [user-guide.md](../user-guide.md)、[security-compliance.zh.md](../security-compliance.zh.md)、状态为「已采纳」的 `docs/adr/*.md`、阶段 2 新增的模块化双语主题库 `docs/product-guide/<topic>.{zh,en}.md` | 物理排除研发中或待实施的 `docs/*-design-*.md`、[roadmap.md](../roadmap.md)、`docs/archive/` 以及状态非「已采纳」的 ADR，杜绝将未上线规划当作现网功能输出 |
| **L2：运行态实例上下文（Runtime Grounding）** | 当前 `SERVER_VERSION`、`DSMATRIX_GATEWAY` 模式（`direct`/`litellm`/`none`）、`threeAdminMode` 开关、已启用身份源、`orchestrator` 可用状态、当前管理员 `AdminCapabilities` 与界面语言 | 服务端运行时 `config`、`store.tenant()`、`identity`、`computeCapabilities()` | 每次会话动态注入轻量状态摘要，避免给出与当前实例部署模式或权限不符的操作路径 |
| **L3：版本变更与升级说明** | 当前运行版本及近 3 个正式版本的新功能、行为变化与 `### 升级兼容性说明` | [CHANGELOG.md](../../CHANGELOG.md)、[apps/console/CHANGELOG.md](../../apps/console/CHANGELOG.md) | 构建期按 `SERVER_VERSION` 截取对应及近期正式版本段落，精准解答版本差异与升级兼容疑问 |

### 6.2 构建期离线知识包与三层渐进式注入（零外置向量库）

DSMatrix 面向用户的正式产品文档与代码元数据总量约 150–350 KB，且运维咨询高度集中于精确技术符号（如飞书错误码 `40004`、`DSMATRIX_TLS_CA_FILE`、`OIDC_TRUST_EMAIL`、`three_admin_mode`、`kb_manager`）。为维持私有化离线单容器部署（`server + postgres`）零外网、零 Embedding 模型、零向量库依赖，采用**构建期语义切分 + 内存词法/BM25 检索**：

1. **构建与镜像封包**：
   - 新增 `scripts/build-product-kb.mjs`，按 Markdown `H2`/`H3` 标题切分章节，完整保留代码块、配置表与层级面包屑（如 `企业部署指南 > 身份源 > 飞书`），融合 L0 自动派生事实与 L3 近期 Changelog，输出单一确定性产物 `apps/server/dist/product-kb.json`（含 `schemaVersion`、`serverVersion`、`gitSha`、内容 SHA-256 及各文档条款）。
   - 在 [apps/server/Dockerfile](../../apps/server/Dockerfile) Stage 1 执行 `node scripts/build-product-kb.mjs`（耗时 < 1 秒），Stage 2 仅拷贝 `product-kb.json`（不将内部设计文档打入生产镜像）；本地 `pnpm run server` 同步前置执行该构建步骤。
2. **内存检索引擎（`apps/server/src/admin-copilot/product-kb.ts`）**：
   - 结合内存 BM25、中文 Bigram 分词、标题权重加成以及错误码/环境变量/路由精确匹配，对技术符号的召回稳定度高于通用向量检索；支持按 `category` 与 `lang` 过滤并严格排除对当前角色不可见的管理域条目。
3. **三层渐进式披露（控制 Token 成本与 KV Cache 命中率）**：
   - **第一层（常驻 System Prompt 固定段，约 600–900 Tokens）**：仅注入 L2 运行态特征、产品主题单行目录索引与核实约束（涉及具体参数、错误码、步骤或权限边界时先检索原文再回答，未收录内容直接说明并指引对应页面），同版本内稳定命中上游前缀 KV Cache；
   - **第二层（按需检索与通读工具）**：经 `admin_search_docs` 与 `admin_read_doc`（及阶段 2 `/v1/admin-mcp` 的 `dsmatrix://admin/docs/{docId}` Resource）按需读取完整章节原文与示例；
   - **第三层（交互衔接）**：依据命中文档的 `related_routes` 与 L0 路由表输出可点击控制台直达芯片，并在涉及可执行配置时无缝衔接 `admin_create_changeset`。

### 6.3 持续迭代功能后的自动保鲜工程体系

```mermaid
flowchart LR
  PR["功能变更 PR（源码与 docs/product-guide 同提交）"] --> Build["build-product-kb.mjs（L0 源码派生 + L1 白名单 + L3 Changelog）"]
  Build --> Gate["check:product-kb（静态强门禁 / watched_sources 鲜度 / Golden QA）"]
  Gate --> Pass["CI 放行与发版打标（release-console.yml）"]
  Pass --> Img["版本锁定镜像（dist/product-kb.json 严格匹配 SERVER_VERSION）"]
  Img --> Feedback["运行期匿名缺口计数（topic_id / helpful / missing_category）"]
  Feedback --> PR
```

**模块化主题页 YAML Frontmatter 规范（`docs/product-guide/<topic>.{zh,en}.md`）**：

```yaml
---
id: identity-feishu-sync
title: 飞书通讯录同步与常见问题排查
lang: zh
category: identity
version_since: "2.0.0"
applies_to_roles: [admin, sysadmin, secadmin]
related_routes: ["#/identity", "#/members"]
watched_sources:
  - apps/server/src/identity/feishu.ts
  - apps/server/src/identity/sync.ts
code_anchors:
  - route:#/identity
  - env:FEISHU_APP_ID
  - env:DSMATRIX_DIRECTORY_MAX_DISABLE_PERCENT
  - error:directory_sync_threshold_exceeded
last_verified_commit: 7794458
---
```

**五项自动化保鲜门禁与机制**：

1. **代码锚点硬门禁（`code_anchors`）**：任意文档声明或正文引用的 `route:`、`env:`、`error:`、`action:` 锚点若在源码中重命名或删除，`scripts/check-product-kb.mjs` 直接阻断 CI。
2. **新增公开面覆盖率门禁（遵循 [core-guidelines.md](../core-guidelines.md) `G.3`）**：[nav-config.ts](../../apps/console/src/nav-config.ts) 新增菜单项、[app.ts](../../apps/console/src/app.ts) 新增主路由、[config.ts](../../apps/server/src/config.ts) 新增公开 `DSMATRIX_*` 环境变量或 `admin-actions/` 新增动作时，构建期自动校验其已导出说明元数据并收录至 L0 派生事实包。
3. **源码-文档联动鲜度检测（`watched_sources`）**：PR CI 比对 `git diff` 触达的文件是否命中主题页 `watched_sources`——触达公开行为、接口契约或错误码变化时要求同步核对文档并更新 `last_verified_commit`；纯内部重构输出非阻断复核提醒清单并汇总至发版前核查。
4. **版本强锁定交付与 Changelog 解析门禁**：每次 `console-v*` 或 `v*` 发版流水线重新编译 `product-kb.json`，并断言当前发布版本号的 Changelog 段落与 `### 升级兼容性说明` 可正常解析；确保运行 `console-v2.3.x` 的离线环境严格获得 `v2.3.x` 对应知识，升级镜像后自动同步更新。
5. **离线 Golden QA 检索回归与匿名缺口飞轮**：维护 30–50 题高频真实运维问答测试集（覆盖飞书 `40004`、三员权限边界、防锁死撤除密码应急通道、内网无 HTTPS 与私有 CA、`direct`/`litellm`/`none` 网关差异），随 CI 验证 `admin_search_docs` Top-3 召回率与关键锚点命中；阶段 3 结合匿名「未解决」主题分布持续补齐高频文档缺口。

---

## 七、DSH 双端插件与协议演进（桌面端与独立 Web 端同构）

### 7.1 协议演进与能力门控（阶段 2：`PROTOCOL_VERSION = 21`）

- 阶段 1 保持 `PROTOCOL_VERSION = 20` 不变。
- 阶段 2 将 [packages/protocol/src/api.ts](../../packages/protocol/src/api.ts) 的 `PROTOCOL_VERSION` 递增至 `21`，在 [packages/protocol/src/desired-state.ts](../../packages/protocol/src/desired-state.ts) 新增可选字段 `adminCopilot?: DesiredAdminCopilotPolicy`，并在 [compose.ts](../../apps/server/src/compose.ts) 的 `ComposeCapabilities` 新增 `adminCopilot: boolean`（`protocol >= 21`）。普通 `member`（非 `kb_manager`）始终不下发该字段，旧版客户端自动裁剪。

### 7.2 双端自包含插件 `packages/admin-copilot-plugin/`

参照 [packages/knowledge-plugin/](../../packages/knowledge-plugin) 工程规范构建（零 `@deepseek-ai/*`、`zod`、`electron` 静态导入，Browser/Node 严格分离）：

1. **Host 侧（`src/host/`）**：
   - **原生 `ctx.tools` 注册（绕开 POSIX UDS 不兼容与 `denyAllMcp`）**：当 `DesiredState.adminCopilot.enabled === true` 时，通过 `ctx.tools.register` 按需注册 `dsmatrix_admin_*` 工具集，内部复用 [bridge-client.ts](../../packages/enterprise-host-plugin/src/bridge-client.ts) 的 `socketPath` 调用 `UserControlBridge` → 服务端 `/v1/admin-agent/tools/*`。权限回收或退出企业模式时经 `ctx.effect()` disposer 自动注销。
   - **Slash 命令与独立 Skill**：通过 `ctx.commands.register({ name: 'admin', ... })` 注册入口，并通过 `ctx.skills.register()` 独立注册运维技能（不挂载在 `actionCards.skillProvider` 下，避免受“个性化推荐”开关误关）。
   - **ActionCard 只读跟踪与跳转**：注册 `action: 'dsmatrix-admin-changeset'`（鸭嘴 `{ safeParse }` 仅收 `{ changeSetId, planDigest }`），`reconcile()` 拉取最新终态并写入回执；**禁用任何端侧 Commit 动作与 `$secret` 载荷传递**。
2. **Client UI 侧（`src/client/`）**：
   - `package.json` 的 `dsh.client.inject` 显式声明 `@deepseek-ai/dsh-client-ui-action-cards` 与 `@deepseek-ai/dsh-client-ui-tool`。
   - **确定性兜底入口**：在 `dsmatrix_admin_plan_changeset` 的 `tool.call.toolview` 视图直接消费工具返回的结构化 `changeSetId` / `planDigest` / `consoleUrl`，渲染权威摘要与「前往控制台确认」按钮（防止模型漏写或抄错 `` ```action-card `` 围栏）；`ActionCard` 卡片体禁用模型生成的 `props.summary`，全部展示数据直接从服务端权威接口拉取。
3. **打包、锁定与架构边界清单同步**（阶段 2 必改）：
   - `packages/runtime-reconciler/src/reconcile.ts`（`LOCKED_PATCH_IDS` 与 `BuiltinPluginEntries`）；
   - `src/pro/resources.ts`、`scripts/build-pro.mjs`（以及新增构建脚本）；
   - [scripts/check-architecture-boundaries.mjs](../scripts/check-architecture-boundaries.mjs) 纳入新插件纯 Node / Browser 隔离校验；
   - [user-control-bridge.ts](../packages/runner/src/user-control-bridge.ts) 与 [desktop-runner-bridge.ts](../src/pro/desktop-runner-bridge.ts) 新增 `/admin-agent/tools/*` 与 `/admin-agent/change-sets/*`（只读）受控转发。

---

## 八、纵深安全防线、零 LLM 密钥注入与合规审计

### 8.1 前移 Zero-LLM Secret Ingress（三道防线）

针对 [dlp.ts](../packages/security-policy/src/dlp.ts) 中 `BUILTIN_HIGH_CONFIDENCE_DLP_RULES` 仅含 13 条固定前缀正则、无法覆盖飞书/钉钉/企微 Secret、无 `sk-` 前缀模型 Key 与成员密码的现状，将密钥防泄漏前移并建立三道防线：

1. **前端发送前预检**：控制台右侧输入框提交前在本地执行 `BUILTIN_HIGH_CONFIDENCE_DLP_RULES` 与 `BUILTIN_LOW_CONFIDENCE_DLP_RULES`（含 `kv-secret-heuristic`）联合扫描，命中疑似凭据时立即就地阻断发送并引导至 `$secret` 占位录入流程。
2. **进模型前服务端拦截**：`POST /admin/api/copilot/chat` 在把本轮用户消息发往上游 LLM 及写入 `admin_copilot_sessions` 前执行同源 DLP 扫描与脱敏，阻断意外漏网的明文凭据外传至模型厂商或落盘会话表。
3. **参数白名单与审计**：所有领域动作 Schema 标记为密钥类的字段强制校验正则 `^\$secret:[a-z][a-z0-9_]{1,63}$`；普通字段检测到明文密钥时拒绝入库、返回引导提示并写入 `admin_changeset.secret_leak_blocked` 高危审计。真实密文仅在控制台权威确认弹窗的原生 `<input type="password" autocomplete="off">` 录入并随 Commit 直传服务端加密保存，处理后立即释放引用。

### 8.2 信任边界与五道服务端硬防线

1. **控制台为唯一权威签批面**：服务端 Commit 接口硬拒绝 `web_managed`、`headless`、`computer_node` 及 `mcp_oauth` 通道（未来若桌面端支持端内 L1，仅允许由独立于 DSH Host 的 Electron 主进程原生确认框触发）。
2. **单事务提交前全量复检**：依 §3.5 锁序复检签批人实时 `AdminCapabilities`、会话活跃度、`plan_digest`、`expires_at`、全部 `concurrency_keys_json` 以及防锁死不变式。
3. **服务端权威渲染抗提示词注入**：确认弹窗与预览视图全部直连服务端 `/diff` 接口并核对 `plan_digest`，杜绝模型通过自述文本篡改审批内容。
4. **三员分立与 `kb_manager` 隔离**：阶段 1 直接交付 `dual_role` 双签；永久禁止 HTTP 关闭三员分立；禁止将知识库内容/目录操作与 `secadmin` 域合并在同一变更集；`admin_change_sets` 查询按角色裁剪字段；`plan`、每次 `approve` 与 `commit` 阶段均对创建者与全部签署人校验 `cannot_disable_self` 与 `cannot_demote_self`；`kb_manager` 入口硬白名单校验 `opType`、`managedSpaceIds` 与 `kbCrossDeptAllowed`。
5. **全链路防篡改哈希链审计**：接入 [audit.ts](../apps/server/src/audit.ts)，新增 8 类事件（`admin_changeset.created`、`planned`、`approved`、`committed`、`rejected`、`rolled_back`、`commit_denied`、`secret_leak_blocked`，后两项纳入 `HIGH_RISK_ACTIONS`），`detail` 记录 `changeSetId`、`planDigest`、`riskLevel`、`initiator`、`confirmedBy`、`authLevel`、`channel` 与 `sessionRef`。

### 8.3 收紧后的风险分级与全主体 L2 Step-Up 矩阵

| 风险级别 | 覆盖操作范围 | 单管理员模式确认方式 | 三员分立模式确认方式 |
| --- | --- | --- | --- |
| **L1（`low` / `medium`）** | 部门非敏感命名、模型显示名与参考单价调整、配额收紧、场景包纯展示元信息、常规只读与草案创建 | 控制台确认弹窗一键提交（绑定 `dsmatrix_console` + `plan_digest`） | 单一职责域内由对应 `sysadmin` 或 `secadmin` 一键确认 |
| **L2（`high` / `critical`）** | 管理员角色变更或成员停用、成员部门变更、SSO/OIDC/通讯录或密码策略变更、服务账号创建/修改、定时任务编排、场景包 `tools`/`securityProfile`/`cua`/`knowledgeLibrary`/`mcp` 变更、知识空间授权变更、DLP 与客户端护栏放宽/关闭、开启三员分立、吊销设备、新增外部非代理 MCP 或新模型上游、单次影响活跃成员 `>= 20%` 或 `>= 50` 人 | 控制台确认弹窗获取短时 `step_up_token`（绑定 `sessionId + changeSetId + planDigest`，5 分钟单次有效）后提交 | 对应职责角色完成 Step-Up 核验；跨 `system` + `security` 复合变更集强制 `dual_role` **双人分别签批**（阶段 2 打通 `approvalStore` 与 `im-gateway` 推送只读待办提醒与直达链接） |

**分主体 L2 Step-Up 核验机制（解决 `bootstrap` 与纯 SSO 闭环）**：

| 当前登录主体 | Step-Up 核验方式 | 安全控制与审计标注 |
| --- | --- | --- |
| **有密码正式管理员** | 弹窗内输入本地密码调 `POST /admin/api/step-up/password` | 复用 `auth.ts` 的 `serializePasswordAuth` 与失败锁定策略防爆破，`authLevel: 'step_up_password'` |
| **纯 SSO 正式管理员**（`passwordLoginMode === 'off'`） | 保持原弹窗不丢失 `$secret` 状态，`window.open` 独立顶层窗口完成重新认证后回传 `step_up_token` | OIDC 强制 `prompt=login&max_age=0` 并校验 `auth_time <= 120s` 与 `sub` 一致（`step_up_oidc`）；不支持强制重认证的飞书/钉钉/企微叠加风险确认词并显式标注 `authLevel: 'step_up_im_sso_degraded'` |
| **`bootstrap` 临时管理员** | 弹窗内重验 `DSMATRIX_BOOTSTRAP_TOKEN` | 使用 `safeEqual` 常量时间比对 + IP/会话限流，`authLevel: 'step_up_bootstrap_token'` |
| **`devLogin` 评估模式** | 高危确认短语核验 | 仅限 `DSMATRIX_DEV_LOGIN=1` 开启期间生效，审计显式标注 `authLevel: 'dev_confirm'` |

---

## 九、端到端典型场景时序与走查

### 9.1 控制台右侧纯净原生整栏与独立预览时序

```mermaid
sequenceDiagram
  actor Admin as 企业管理员
  participant Left as 中部主视图 / copilot-preview.ts
  participant Rail as 右侧原生整栏 (copilot-rail.ts)
  participant Modal as 原生 dialog 权威确认层
  participant Server as 服务端控制面与 ChangeSet 引擎

  Left->>Rail: 同步只读聚焦上下文（如 成员详情：张明）
  Admin->>Rail: 输入配置意图（前端先做发送前 DLP 预检）
  Rail->>Server: POST /admin/api/copilot/chat (SSE，进模型前二次 DLP 拦截)
  Server->>Server: 进程内调用只读工具（admin_inspect_workspace / admin_explain_effective_access）
  Server-->>Rail: 流式输出分析与结构化澄清选项
  Admin->>Rail: 点选确认配置偏好

  Rail->>Server: admin_create_changeset（$ref + $secret 占位）+ admin_plan_changeset
  Server->>Server: ConfigSnapshotReader 单次只读快照内存仿真 + 混合乐观锁 + 冻结 plan_digest
  Server-->>Rail: 返回 { changeSetId, planDigest, riskLevel, approvalMode, reversibility }

  Rail->>Left: 触发独立只读预览视图
  Left->>Server: GET /admin/api/change-sets/:id/diff
  Server-->>Left: 返回 RFC 6902 Patch / 分组 Before-After / 代表成员影响面
  Left-->>Admin: 渲染预览横幅与语义化对比（存量编辑表单零侵入）

  Admin->>Rail: 点击「确认并正式生效」
  Rail->>Modal: 打开原生确认弹窗（直连服务端核对 planDigest）
  Admin->>Modal: 录入 $secret 密文并完成分主体 L2 Step-Up（获取 step_up_token）
  Modal->>Server: POST /admin/api/change-sets/:id/commit
  Server->>Server: READ COMMITTED + changeset 咨询锁 + lockAuditChain + 复检并发键 + *InTx 写入 + 审计上链 + postCommitEffects
  Server-->>Modal: 返回 { appliedRevision, affectedRoutes, auditSeqs }
  Modal->>Left: 退出预览态并按 dirty 状态热刷新
  Modal->>Rail: 更新变更集终态回执
```

### 9.2 场景 A：迪思矩阵科技有限公司 Day-0 服务器无客户端初始化

1. **前置**：运维使用默认 `docker compose up -d` 启动 `server + postgres`，以 `bootstrap` 会话登录 `/console/`。
2. **零模型冷启动**：展开右侧纯净原生整栏，在一步引导卡选择 DeepSeek 预设并录入 API Key，测通并保存首个上游模型。
3. **体检与规划**：右侧自动体检并提示缺失部门与场景包。管理员输入：“为迪思矩阵科技有限公司初始化研发部（30 人，研发模板）、财务部（10 人，仅文档办公并开启身份证号 DLP 拦截），全员默认每人每月 100 元额度。”服务端基于 `ConfigSnapshotReader` 完成无锁仿真，生成含 12 项声明式操作的变更集，在独立预览视图高亮展示变更前后的模型、工具权限与额度对比。
4. **签批生效**：因涉及全员初始化与场景包策略，命中 L2 风险；`bootstrap` 管理员在弹窗内重输 `DSMATRIX_BOOTSTRAP_TOKEN` 完成 Step-Up 核验并确认生效，服务端单事务提交后刷新控制台并给出员工自助加入地址。

### 9.3 场景 B：Day-2 成员权限排障与三员分立 `dual_role` 双签

1. **定位**：`sysadmin` 在控制台打开「成员详情：张明」，右侧整栏自动附带芯片 `当前聚焦：成员 · 张明`。
2. **诊断**：管理员询问：“张明调用不了内部 ERP MCP，且需要给他开通项目知识库建库权限。”右侧定位出：① 张明所在场景包未包含 `erp-mcp`，且缺失代理头所需的 `employee_id` 属性（若 `employee_id` 已配置为 OIDC `matchAttribute` 则归属 `secadmin`，否则对普通成员归属 `sysadmin`）；② `users.can_create_kb_space` 当前为 `false`（始终归属 `secadmin`）。
3. **仿真与双签**：服务端判定变更集同时跨越 `system`（场景包关联 MCP）与 `security`（建库权与匹配的身份属性），标记 `approval_mode = 'dual_role'` 且均命中 L2。`sysadmin` 在弹窗完成 Step-Up 签批后状态进入 `partially_approved` 并点亮 `secadmin` 待签批角标；`secadmin` 登录控制台在 `#/change-sets` 审阅独立预览并完成 Step-Up 后，服务端单事务提交，张明端侧经 `/v1/desired-state/watch` 热更新生效。

### 9.4 场景 C：产品使用指导、故障排查与咨询直达配置

1. **运行态结合答疑**：管理员在 `DSMATRIX_GATEWAY=litellm` 部署下询问：“为什么控制台看不到模型定价页，另外飞书通讯录同步报错 `40004` 怎么处理？”
2. **检索与精准依据**：右侧整栏结合 L2 运行态特征（`gateway.kind === 'litellm'`）调用 `admin_search_docs({ query: "飞书 40004 litellm 模型目录" })` 与 `admin_read_doc`，依据同版本 `product-kb.json` 明确答复：LiteLLM 模式下模型目录、定价与预算统一由 LiteLLM 管理界面维护；飞书 `40004` 表示通讯录权限范围未设为全部成员导致递归读取根部门失败，并附 `[前往：登录与通讯录 #/identity]` 导航芯片。
3. **咨询直达配置**：若管理员追问：“开启三员分立后安全管理员还能看知识库文档吗？为迪思矩阵科技有限公司开启三员分立需要准备什么？”右侧依据 [enterprise.zh.md](../enterprise.zh.md) 与 L0 权限矩阵说明 `secadmin` 无法访问知识库文档内容，同时自动调用 `admin_inspect_workspace` 体检当前是否已存在活跃的 `sysadmin`、`secadmin` 与 `auditor`；缺角色时输出操作步骤与直达 `#/members` 链接，角色齐备时可直接衔接起草对应变更集并走 L2 Step-Up 确认。

---

## 十、分阶段实施路线、模块清单与验证门禁

### 10.1 三阶段交付矩阵

| 阶段 | 核心交付闭环 | 服务端与协议改动 | 控制台、端侧与门禁改动 |
| --- | --- | --- | --- |
| **阶段 1：单机与集群同构即刻闭环**（保持 `PROTOCOL_VERSION = 20`，新增 `Migration 48`） | 1. 拆出 `*InTx` 纯 SQL 原语与 `postCommitEffects`，建立 `Admin Action Facade`（核心 8 域：成员与角色、部门、模型目录、场景包与绑定、MCP/Skill 关联、额度、基础安全档位、组织设置）并将对应原路由替换为薄委托（保留知识库增量版本推进、服务账号兼容检查、模型删除引用检查等全部跨模块副作用）；<br>2. `ConfigSnapshotReader` 无锁仿真、混合乐观锁、分级回滚、`dual_role` 双签、分主体 `step_up_token`、`admin_copilot_usage` 独立计量与 `admin_copilot_sessions` 持久化；<br>3. 轻量化 `llm-client.ts` 适配 `direct`/`litellm`/`none` 三种网关模式；<br>4. 构建期离线产品知识包（`product-kb.json`：L0 源码派生 + L1 现有白名单正式文档 + L3 Changelog）、`admin_search_docs`/`admin_read_doc` 与 `check:product-kb` 静态门禁；<br>5. 控制台右侧纯净原生整栏、路由直达芯片、前置 DLP 预检、独立只读预览视图（RFC 6902 `/diff`）、父窗口确认层与 `#/change-sets` 页面 | `apps/server/src/migrations-post44.ts`（`Migration 48`）、`admin-actions/`、`admin-changeset-store.ts`、`admin-changeset-engine.ts`、`admin-copilot/{runner,llm-client,product-kb}.ts`、`routes/admin-changesets.ts`、`routes/admin-copilot.ts`、`store.ts`/`metering.ts`/`security-store.ts`/`knowledge-store.ts` 拆 `*InTx`、`retention.ts`、`audit.ts`、`apps/server/Dockerfile`（Stage 1 编译 `product-kb.json`） | `apps/console/src/{copilot-rail,copilot-shell,copilot-preview,page-change-sets}.ts`、`apps/console/copilot.css`、`apps/console/index.html`、`app.ts`/`nav-config.ts`/`style.css`（零净增行挂载）；`scripts/build-product-kb.mjs`、`scripts/check-product-kb.mjs`、`scripts/run-ci-checks.mjs`（纳入 `STATIC_TASKS`）、`scripts/build-console.mjs`、`scripts/check-console-logic.mjs`（多样式表检查） |
| **阶段 2：端侧双端插件 + 全域 18 实体 + 外部 OAuth 2.1 MCP + 文档保鲜体系**（`PROTOCOL_VERSION = 21`，新增 `Migration 49`） | 1. `Migration 49` 为 `auth_codes`/`sessions`/`access_tokens` 增加 `client_id`/`scope`/`resource` 并隔离 `session.kind = 'mcp_oauth'`；<br>2. 开放 `/v1/admin-mcp`（RFC 9728/8414/8707、`ToolAnnotations`、`notifications/tools/list_changed`、`dsmatrix://admin/docs/{docId}` Resource 与 13 个工具）；<br>3. 交付 `packages/admin-copilot-plugin/`（原生 `ctx.tools` 经 UDS `UserControlBridge` + `tool.call.toolview` 兜底跳转控制台确认）；<br>4. 建设 `docs/product-guide/` 模块化双语主题库并启用 `watched_sources` PR 鲜度检测；<br>5. 补齐剩余 10 类配置域至全量 18 实体，并打通 `approvalStore` 与 `im-gateway` 推送 L2 / `dual_role` 待签批提醒 | `apps/server/src/migrations-post44.ts`（`Migration 49`）、`admin-mcp/`、`routes/admin-agent.ts`、`routes/auth.ts`、`app-auth-guards.ts`、`compose.ts`、`admin-actions/` 全域补齐；`packages/protocol/src/{api,desired-state}.ts` | `docs/product-guide/*.{zh,en}.md`、`packages/admin-copilot-plugin/`（`dsh.client.inject` 显式声明依赖）、`packages/runner/src/user-control-bridge.ts`、`packages/runtime-reconciler/src/reconcile.ts`（`LOCKED_PATCH_IDS`）、`src/pro/{desktop-runner-bridge,resources}.ts`、`scripts/build-pro.mjs`、`scripts/check-architecture-boundaries.mjs` |
| **阶段 3：运维智能化、灰度编排与知识缺口闭环** | 变更集定向灰度分批下发（先试点部门/设备验收同步结果再扩量）、配置漂移与安全基线定期自动巡检、多管理员变更集模板复用，以及产品答疑匿名「有帮助 / 未解决」缺口统计与季度主题补全 | `apps/server/src/admin-changeset-rollout.ts`、`admin-copilot/baseline-audit.ts` | 控制台灰度批次视图、基线巡检视图、模板复用入口与匿名文档反馈标记 |

### 10.2 自动化验证门禁（真实进程与双库联调，业务代码禁用 Mock）

1. **静态与架构门禁**：全量通过 `pnpm run lint`、`pnpm run typecheck`、`pnpm run check:architecture`、`pnpm run check:protocol`、`pnpm run check:console-tokens`、`pnpm run check:console`（多样式表令牌与零内联 `style`）、`pnpm run check:file-size`、`pnpm run check:empty-catch`、`pnpm run check:no-unknown-casts`、`pnpm run check:product-kb`（注册进 `STATIC_TASKS`）。
2. **产品知识包鲜度与回归门禁（`scripts/check-product-kb.mjs`）**：
   - 校验全部 `code_anchors`（`route:`、`env:`、`error:`、`action:`）与正文 `#/...` 链接在源码中真实存在；
   - 校验新增导航项、公开环境变量与控制面动作已同步覆盖至 L0 派生事实包；
   - 断言白名单物理排除 `docs/*-design-*.md`、`roadmap.md`、`archive/` 及未采纳 ADR，无本机绝对路径、跨仓路径与敏感密钥样例；
   - 校验中英双语主题目录成对存在、`SERVER_VERSION` 对应 Changelog 段落可正常解析；
   - 执行 30–50 题高频真实运维 Golden QA 回归，校验 `admin_search_docs` Top-3 召回率与关键锚点命中；阶段 2 追加 `watched_sources` PR 差异鲜度检测。
3. **既有业务等价回归门禁**：阶段 1 路由收口为薄委托后，复跑 `check:server`、`check:role-workflows`、`check:security`、`check:knowledge-server`、`check:automation-server`，确认原有跨模块副作用无遗漏。
4. **阶段 1 服务端双库集成测试（SQLite + `DSMATRIX_CHECK_DATABASE_URL` PostgreSQL）**：新增 `scripts/check-admin-copilot-server.mjs`，覆盖：
   - `$ref` 拓扑解析、无锁快照仿真、混合乐观锁冲突（`409 changeset_stale`）、分级回滚（`full`/`partial`/`partial_requires_secrets`/`irreversible`）；
   - 前置 DLP 拦截与占位白名单、密文不落盘 `simulation_report_json`/`rollback_snapshot_json`/`admin_copilot_sessions`；
   - PostgreSQL `READ COMMITTED` + 租户变更集咨询锁 + `lockAuditChain` 并发提交竞态（无 `23505` / 死锁 / Write Skew）与 `verifyAudit` 全链校验；
   - 三员 `dual_role` 双签、知识库与 `secadmin` 禁合单与字段裁剪、创建者/签批人自降权拦截、`kb_manager` 白名单约束；
   - 分主体 `step_up_token`（密码锁定、OIDC `auth_time`、`bootstrap` 常量时间 + 限流）与 `admin_copilot_usage` 与 `gateway_requests` 严格隔离；
   - 三种 `DSMATRIX_GATEWAY` 模式（`direct`/`litellm`/`none`）对本地真实 HTTP 协议桩的 Tool-Calling 与产品知识检索联调。
5. **阶段 1 控制台 Playwright 端到端测试**：新增 `scripts/check-console-copilot-rail.mjs`，验证 `1440px` / `1024px` / `767px` 三栏响应式布局、CSP 零违规、零同源 `<iframe>`、发送前明文密钥阻断、产品问答导航芯片跳转、独立只读预览视图与 `dirty === true` 手工草稿保护、以及 `bootstrap` 冷启动至回滚全链路。
6. **阶段 2 扩展门禁**：
   - `scripts/check-admin-copilot-server.mjs` 追加：`web_managed`/`headless`/`computer_node` 拒签 Commit、`mcp_oauth` Token 调 `POST /v1/devices` 遭拒、`/v1/admin-mcp` 拒收 Cookie 与 `sk-dsmatrix-*`、外部 OAuth 2.1 + PKCE 全流程（含 `/mcp/oauth/callback/*` 与 `dsmatrix://admin/docs/{docId}`）；
   - 新增 `scripts/check-admin-copilot-plugin.mjs`（真实 Loader 树验证 UDS 控制桥工具调用、角色撤销自动注销、`tool.call.toolview` 兜底入口与禁用模型摘要）；
   - [scripts/check-upstream-cordis-seams.mjs](../../scripts/check-upstream-cordis-seams.mjs) 补充 `action-cards` 与 `tool.call.toolview` 契约集成校验。

---

## 十一、边界条件、版本兼容与工程风险缓解

### 11.1 已核验范围与发布兼容前提

- **已核验范围**：本方案所有修订与代码实证均基于仓库内 `apps/server/src/`、`apps/server/Dockerfile`、`apps/console/src/`、`packages/`（`protocol`、`enterprise-host-plugin`、`knowledge-plugin`、`orchestrator`、`runner`、`runtime-reconciler`、`security-policy`）、`src/pro/`、`src/workbench-plugin/`、`deploy/docker-compose.yml`、`docs/`、`scripts/`（`check-file-size.mjs`、`build-console.mjs`、`check-console-logic.mjs`、`check-architecture-boundaries.mjs`、`run-ci-checks.mjs`）及 `upstream/deepseek-harness/packages/`（`mcp`、`interaction/action-cards`、`client/ui-action-cards`、`client/ui-layout`、`client/ui-theme`、`locale`）的源码实读。
- **双端发布兼容**：阶段 1 仅升级服务端与控制台（`console-v*`），保持 `PROTOCOL_VERSION = 20`，存量桌面客户端零影响。阶段 2 先发布支持 `PROTOCOL_VERSION = 21` 与 `Migration 49` 的服务端版本，新版本桌面客户端上线后自动激活原生 `ctx.tools` 管理工具，旧版本客户端由 `ComposeCapabilities` 自动裁剪保持平稳运行。

### 11.2 工程风险与缓解措施

| 风险项 | 影响面 | 缓解措施 |
| --- | --- | --- |
| **存量 0 余量基线文件改动阻断门禁** | `app.ts`、`style.css` 及服务端核心文件受 `check:file-size` 棘轮严格锁定 | 将新增代码收敛至独立新模块（`copilot-shell.ts`、`copilot.css`、`admin-actions/`），基线文件仅保留最小接线并保证净增行 `<= 0` |
| **双轨过渡期校验与副作用遗漏** | 核心 8 域迁入 `admin-actions/` 时可能遗漏原路由跨模块联动 | 阶段 1 同步将原 HTTP 路由改为薄委托，并以 `check:server`、`check:role-workflows`、`check:security`、`check:knowledge-server`、`check:automation-server` 做等价回归 |
| **功能快速迭代引发产品知识漂移或设计文档误入索引** | 管理员收到过时操作步骤或未上线功能指引 | L0 源码自动派生 + 正式文档严格白名单物理排除设计稿与路线图 + `check:product-kb` 门禁校验 `code_anchors`/覆盖率/Golden QA + `watched_sources` 联动提醒 + 容器镜像版本强锁定 |
| **外部文档间接提示词注入** | 在独立 DSH Web 中拖入 CSV/PDF 生成配置时可能夹带恶意指令 | 强制数据-指令分离：抽取阶段无控制面工具权限，仅输出严格 Schema JSON，且 Commit 仍由人类在控制台核对权威 Diff 签批 |
| **IM SSO 缺少强制重认证参数** | 飞书/钉钉/企微部分场景下浏览器留有登录态会静默回跳 | 叠加高危风险确认词并在审计日志中显式标注 `authLevel: 'step_up_im_sso_degraded'`，同时保留可选本地密码应急核验 |
| **上游 `action-cards` 与 `ui-tool` 契约漂移** | 升级子模块后可能影响阶段 2 端侧卡片与工具摘要视图 | 最小化鸭嘴契约、在 `tool.call.toolview` 保留确定性跳转入口，并由 `check-upstream-cordis-seams.mjs` 持续守门 |
