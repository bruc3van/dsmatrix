# 托管工作区弹性档位治理、Agent 自主升档与池化隔离浏览器技术方案

- 日期：2026-12-28
- 状态：已实施并归档（已在 `v2.3.0` 完整落地；现行执行面总览见 [unified-execution-and-automation-design.md](unified-execution-and-automation-design.md)）
- 实现演进备注：`v2.3.0` 后续在此方案基础上完成了上游升级至 `dsh-v0.4.0-rc.2`、全链路容器非 root `10001:10001` 与 `dsmatrix-*` 命名统一、工作区主目录持久化至 `/data/workspace/home`、`Migration 44` 持久化 `browser_sessions` 表支持多实例、`Migration 47` 孤卷宽限表 `workspace_volume_gc_state` 及 `DSMATRIX_OUTBOUND_POLICY` / `DSMATRIX_ALLOWED_PRIVATE_HOSTS` 细粒度出站控制。
- 关联文档：[统一执行节点、Web 工作台与自主任务调度技术设计](unified-execution-and-automation-design.md)、[企业安全护栏与网关防泄漏技术设计](security-guardrails-design.md)、[统一前端与 UI 设计规范](../ui-design-guide.md)、[ADR-0003](../adr/0003-signatures-and-device-proof.md)、[ADR-0004](../adr/0004-hard-and-soft-controls.md)、[ADR-0005](../adr/0005-portable-storage-tenant-id.md)

---

## 一、目标与边界

### 1.1 交付目标

本方案覆盖**桌面客户端、网页工作台、企业 IM**三端统一执行链路，将策略化工作区档位治理、桌面端「本地默认执行 + 显式转交云端」、云端任务由 Agent 两阶段自主升档与原位续跑、强制代理出站的池化隔离浏览器、声明式编排档位与两级闲置成本回收整合为一次完整交付，解决以下工程问题：

1. **三端职责清晰与零手动容器切换**：
   - **桌面客户端**保持本地执行默认行为，并在服务端启用编排器且场景包允许时，在对话输入栏工具区提供「转交云端工作区执行」快捷动作并在企业工作台「执行与审批」页提供按需建区派单面板，满足合盖续跑、释放本机键鼠与隔离执行需求；
   - **网页工作台、企业 IM 与桌面转交的云端任务**均在个人云端持久卷内运行，管理员通过场景包授予升档权限与配额边界，成员无需感知底层容器档位；当任务需要完整桌面 GUI 或人工登录接管时，由 Agent 经两阶段优雅移交协议自主触发升档并在新容器主 Host 内恢复原会话（含 IM 渠道进度通知、上下文继承与父子运行链路追踪）。
2. **解耦轻量网页能力与重型桌面算力**：通过独立部署且内置受控出口代理的池化隔离浏览器服务，使轻量 `web` 工作区与无头执行节点直接具备安全的网页访问、DOM 交互与整页截图能力，将完整 Linux 桌面 GUI、多桌面应用协同与人工登录/验证码接管收敛至 `virtual_desktop` 持久容器。
3. **建立可扩展的声明式档位抽象**：在编排层以 `WorkspaceTierSpec` 统一声明各档位镜像、CPU/内存/SHM/PIDs 上限与经白名单校验的 `runtimeClass`，消除历史数据库列值对轻量档位内存上限的污染，兼容后续扩展微虚拟机（gVisor / Kata）或高算力档位。
4. **构建无竞态的自动化成本回收闭环**：建立租户级分档并发互斥配额与“默认轻量 `web` → 任务按需由 Agent 自主升档 → 闲置自动回落 `web` / 休眠”的全自动成本控制闭环。

### 1.2 范围边界

1. 网页端企业工作台挂载与容器首次引导链路已独立收敛，不列入本方案范围。
2. 严格遵守 `upstream/deepseek-harness` 只读子模块策略（`upstream-patches/` 新增补丁数为 `0`），全部能力通过 `packages/protocol`、`packages/orchestrator`、`packages/browser-pool`、`packages/runtime-reconciler`、`packages/enterprise-host-plugin`、`packages/runner`、`apps/server`、`apps/console` 与 `src/workbench-plugin` 交付。

---

## 二、总体架构（双层执行边界 + 单一持久卷 + 受控出口池化浏览器）

### 2.1 双层执行边界设计

| 边界层级 | 文件系统与事件流关系 | 触发方式 | 设计动因 |
|---|---|---|---|
| **桌面端：本地会话 vs 云端运行** | 本机磁盘与云端持久卷相互隔离；本地对话读取本机 `SessionController`，云端运行事件经 `task_run_events` 流式回传至工作台 | **默认本地执行**；通过输入栏「转交云端执行」动作按钮或工作台「执行与审批」显式派发至云端（自动跳转云端运行实时视图） | 遵循零上游补丁约束，避免跨文件系统隐式切换导致本机 `@path` 引用与未上传附件静默失效 |
| **云端内部：`web` → `virtual_desktop`** | 共享同一份个人持久化数据卷（`/data/workspace`）与会话持久化目录 | **由 Agent 两阶段自主升档** + 闲置自动回落 | 同卷内工作区文件、会话 JSONL 与托管凭据保持连续，成员无需手动切换容器档位 |

### 2.2 总体架构图

```mermaid
flowchart TB
  subgraph Entry["访问入口"]
    DESKTOP["桌面客户端 (本地默认 / 显式转交云端)"]
    WEB_UI["浏览器访问 /app/:workspaceId/"]
    IM["企业 IM (飞书 / 钉钉 / 企业微信)"]
    CONSOLE["管理控制台 /console/"]
  end

  subgraph Control["控制平面 (apps/server)"]
    POLICY["场景包策略合成 (workspace + cua + security)"]
    WS_API["工作区路由与两阶段升档 API (/v1/workspace, /v1/workspace/escalate, /v1/runs)"]
    APPROVAL["高危操作审批与人工接管总线 (approval_requests)"]
    B_PROXY["浏览器网关 (/v1/browser/*: 设备/Runner 证明鉴权 + 会话绑定 + 硬 DLP + 审计)"]
    REAPER["两级闲置回收巡检器"]
    DB["PostgreSQL / SQLite (Migration 40)"]
  end

  subgraph Compute["编排与执行平面"]
    ORCH["容器编排器 (packages/orchestrator + WorkspaceTierSpec)"]
    BP["池化隔离浏览器 (packages/browser-pool + 内置受控出口代理)"]
    W1["轻量标准工作区 (web: 2 vCPU / 2 GiB)"]
    W2["完整虚拟桌面 (virtual_desktop: 2 vCPU / 4 GiB + Xvfb + CUA + noVNC)"]
    RUNNER["无头任务节点池 (dsmatrix-runner)"]
    VOL["个人持久数据卷 (dsmatrix-workspace-* / PVC)"]
  end

  DESKTOP -->|"转交云端执行 (按需建区 + 工作台实时流)"| WS_API
  WEB_UI --> WS_API
  IM --> WS_API
  CONSOLE --> POLICY
  POLICY --> DB
  WS_API --> DB
  WS_API --> ORCH
  REAPER --> ORCH
  ORCH --> W1
  ORCH --> W2
  W1 --- VOL
  W2 --- VOL
  W1 -->|"ControlBridge + Ed25519 设备证明"| B_PROXY
  RUNNER -->|"Runner 证明 + LeaseToken"| B_PROXY
  B_PROXY -->|"dsmatrix-browser-net 独立双节点网段单向调用"| BP
  W1 -->|"阶段 1: 预留配额并 concludeTurn / 阶段 2: session/flush 落盘 ACK 后原地替换容器"| WS_API
  W2 <-->|"高危桌面操控审批与限时 noVNC 接管"| APPROVAL
```

### 2.3 各运行层职责划分

| 运行层 | 默认规格 | 职责与能力 | 状态与网络边界 |
|---|---|---|---|
| **轻量标准工作区（`web`）** | 2 vCPU / 2 GiB | 日常对话、代码与办公文档处理、知识库检索、受控 MCP 调用；经本地控制桥与服务端网关调用池化浏览器 | 挂载个人持久卷 `/data/workspace`；驻留 `dsmatrix-exec-net`（`enable_icc=false`） |
| **完整虚拟桌面（`virtual_desktop`）** | 2 vCPU / 4 GiB + 512 MiB SHM | Xvfb + Fluxbox + Chromium + `cua-driver` + 限时 HTML5 noVNC；承载完整 Linux 桌面 GUI、多窗口协同与人工登录/验证码接管 | 复用同一份个人持久卷 `/data/workspace`；驻留 `dsmatrix-exec-net` |
| **池化隔离浏览器（`dsmatrix-browser-pool`）** | 独立服务，全局与单用户双级限流 | 无持久状态 Chromium 隔离上下文池；强制所有主文档与页内子请求经内置受控出口代理完成唯一 DNS 解析与公网 IP 校验 | 无状态（销毁上下文即清理临时目录）；驻留独立双节点桥接网络 `dsmatrix-browser-net`（仅连接 `server` 与 `browser-pool`，不接入数据库/编排器/执行节点网络且不映射宿主机端口） |
| **声明式档位注册表（`WorkspaceTierSpec`）** | 编排层配置 | 按档位权威定义镜像、CPU/内存/SHM/PIDs 上限与白名单内的 `runtimeClass`（`runc` / `runsc` / K8s `RuntimeClass`） | 无状态服务端与编排器配置 |

---

## 三、协议、三态策略与数据模型（`PROTOCOL_VERSION = 18`、`Migration 40`）

### 3.1 协议扩展与场景包三态策略（`packages/protocol`）

将 `PROTOCOL_VERSION` 由 `17` 升级至 `18`。为解决多场景包叠加时“全员基础场景包未开启即否决岗位场景包授权，或缺少显式封禁能力”的二态布尔矛盾，对默认关闭的授权项采用 `'enabled' | 'disabled'`（省略表示继承）三态模型：

1. **`ProfileSpec.workspace`（管理员在场景包中编辑的策略层）**：
   ```ts
   export type WebWorkspaceKind = 'web' | 'virtual_desktop'
   export type WorkspaceCapabilityPolicyMode = 'enabled' | 'disabled'

   export interface ProfileWorkspacePolicySpec {
     /** 是否允许成员使用云端托管工作区（显式设为 false 时禁止建区与转交；省略表示不限制）。 */
     cloudExecutionEnabled?: boolean
     /** 首次创建个人托管工作区时的默认档位。 */
     defaultKind?: WebWorkspaceKind
     /** 允许使用的工作区档位集合（如仅限制轻量档位可设为 ['web']）。 */
     allowedKinds?: WebWorkspaceKind[]
     /** Agent 自主升档至虚拟桌面的三态策略：'disabled' 强制禁止 > 'enabled' 授予允许 > undefined 继承（均未配置时最终为 false）。 */
     autoEscalateMode?: WorkspaceCapabilityPolicyMode
     /** 调用托管池化浏览器的三态策略：'disabled' 强制禁止 > 'enabled' 授予允许 > undefined 继承（均未配置时最终为 false）。 */
     browserPoolMode?: WorkspaceCapabilityPolicyMode
     /** 虚拟桌面无 GUI / VNC 活动后触发自动降档或休眠的空闲分钟数（范围 5–1440）。 */
     vdIdleDemoteMinutes?: number
   }
   ```
   - `validateProfileSpec` 静态一致性校验：同一场景包内若 `allowedKinds` 显式排除了 `'virtual_desktop'`，则同时配置 `defaultKind === 'virtual_desktop'` 或 `autoEscalateMode === 'enabled'` 直接判定校验失败并指出冲突路径。
   - **异构校验分离**：`ProfileSpec.workspace`（三态 `ProfileWorkspacePolicySpec`）与 `DesiredState.workspace`（布尔 `DesiredWorkspacePolicy`）字段结构不同。在 `packages/protocol/src/profile.ts` 中将 `workspace` 独立于 `PROFILE_KEYS`（不透传给 `validateDesiredState`），仿照 `skillLibrary` 与 `securityProfile` 实现独立结构校验与静态冲突校验。

2. **`DesiredState.workspace`（服务端结合部署环境裁剪后下发给端侧的最终有效策略）**：
   ```ts
   export interface DesiredWorkspacePolicy {
     cloudExecutionEnabled: boolean
     defaultKind: WebWorkspaceKind
     allowedKinds: WebWorkspaceKind[]
     autoEscalate: boolean
     browserPoolEnabled: boolean
     vdIdleDemoteMinutes: number
   }
   ```
   - 在 `apps/server/src/compose.ts` 的 `ComposeCapabilities`、`resolveComposeCapabilities`（`protocol >= 18`）、`normalizeComposeCapabilities` 与 `capabilitiesCacheTag` 中同步注册 `workspacePolicy` 能力位；连接 `PROTOCOL_VERSION < 18` 的客户端时自动裁剪 `DesiredState.workspace`，并通过独立缓存标识防止新旧协议客户端串用内存合成缓存。

### 3.2 多场景包代数合并与服务端环境裁剪规则

策略合成严格拆分为两层，保持 `packages/protocol` 纯函数零环境依赖：

1. **第一层：`mergeProfiles` 纯代数单调合并（`packages/protocol/src/profile.ts`）**：
   - `cloudExecutionEnabled`：任一命中场景包显式设为 `false` 则合并结果为 `false`；否则保留已声明的 `true` 或 `undefined`；
   - `autoEscalateMode`、`browserPoolMode`：按严格度等级 `'disabled' (2) > 'enabled' (1) > undefined (0)` 取最大值；
   - `vdIdleDemoteMinutes`：在所有显式声明的数值中取最小值；
   - `allowedKinds`：存在显式声明时求交集，且始终保留 `'web'` 作为基础档位；若合并后的 `allowedKinds` 不含 `'virtual_desktop'`，自动清除合并结果中的 `defaultKind: 'virtual_desktop'`，并将非 `'disabled'` 的 `autoEscalateMode` 收窄为 `undefined`；
   - `defaultKind`：在 `allowedKinds` 允许的前提下，按场景包优先级（个人 > 群组 > 部门 > 全组织）取最具体层的显式值。
2. **第二层：`compose.ts` 结合服务端运行环境生成 `DesiredWorkspacePolicy`**：
   - `cloudExecutionEnabled`：编排器未启用时强制为 `false`；编排器已启用时，`merged.cloudExecutionEnabled !== false` 即为 `true`；
   - `allowedKinds`：若未配置 `DSMATRIX_VIRTUAL_DESKTOP_IMAGE` 或 `!cloudExecutionEnabled`，强制收敛为 `['web']`；
   - `defaultKind`：`allowedKinds.includes('virtual_desktop') && merged.defaultKind === 'virtual_desktop'` 时为 `'virtual_desktop'`，其余情况统一为 `'web'`；
   - `autoEscalate`：仅当 `cloudExecutionEnabled && allowedKinds.includes('virtual_desktop') && merged.autoEscalateMode === 'enabled'` 时为 `true`，其余情况均为 `false`（fail-closed）；
   - `browserPoolEnabled`：仅当服务端已配置 `DSMATRIX_BROWSER_POOL_URL` 且 `merged.browserPoolMode === 'enabled'` 时为 `true`，否则强制裁剪为 `false`（确保服务端未部署浏览器池时不会向模型注册不可用的工具）；
   - `vdIdleDemoteMinutes`：取 `min(merged.vdIdleDemoteMinutes ?? +∞, DSMATRIX_VD_IDLE_DEMOTE_MINUTES)`，该值同时驱动服务端闲置巡检器按成员级有效策略执行虚拟桌面第一级降档回收；
   - **`composeForRun` 无头任务合成规则**：`composeForRun` 同样按 `protocol >= 18`（`workspacePolicy` 能力位）合成并下发 `DesiredState.workspace`。针对无头 `service_job` 强制裁剪 `cloudExecutionEnabled: false` 与 `autoEscalate: false`；`browserPoolEnabled` 由服务端已配置 `DSMATRIX_BROWSER_POOL_URL`、服务账号关联场景包的 `browserPoolMode === 'enabled'` 及任务级安全配置（未禁用 `network` 能力域）共同决定。
3. **与安全基线及管理员锁定的优先级关系**：
   - 当最终生效策略中 `cua.mode === 'disabled'` 或安全护栏禁用 `desktop-automation` 能力域时，即使容器处于 `virtual_desktop` 档位，仍强制在 `reconcile.ts` 中禁用 `cua-driver-mcp` 与桌面操控工具；
   - 管理员在控制台开启单工作区 `kind_locked_by_admin = 1` 后，服务端拒绝一切 Agent 自主升档请求与闲置自动降档。

### 3.3 数据库增量迁移（`apps/server/src/migrations.ts` — Migration 40）

遵循 [ADR-0005](../adr/0005-portable-storage-tenant-id.md)，仅使用 PostgreSQL 与 SQLite 可移植子集：

```sql
ALTER TABLE web_workspaces ADD COLUMN kind_locked_by_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE web_workspaces ADD COLUMN last_gui_active_at BIGINT;
ALTER TABLE web_workspaces ADD COLUMN pending_workspace_kind TEXT;
CREATE INDEX IF NOT EXISTS web_workspaces_tenant_kind_status
  ON web_workspaces (tenant_id, workspace_kind, status);
ALTER TABLE task_runs ADD COLUMN parent_run_id TEXT;
ALTER TABLE task_runs ADD COLUMN handed_off_to_run_id TEXT;
ALTER TABLE task_runs ADD COLUMN im_provider TEXT;
ALTER TABLE task_runs ADD COLUMN im_chat_id TEXT;
CREATE INDEX IF NOT EXISTS task_runs_parent
  ON task_runs (tenant_id, parent_run_id);
```

- `web_workspaces.pending_workspace_kind` 用于在两阶段升档阶段 1 原子占位 `virtual_desktop` 并发配额，并供 `web-proxy` 识别升档过渡态与屏蔽重复唤醒，切档完成或失败补偿后置回 `NULL`。
- `task_runs` 不冗余新增 `notify_policy` 列：定时任务续跑通过保留原 `job_id` 直接沿用 `scheduled_jobs.notify_policy`，IM 触发续跑通过 `im_provider` 与 `im_chat_id` 定点回推原会话。
- `TaskRunStatus`（`packages/protocol/src/automation.ts`）新增终态 `'handed_off'`，仅用于因自主升档将执行权移交至子续跑任务的父运行记录（`handed_off_to_run_id` 指向新创建的子运行 ID），不触发失败或取消告警。
- `TaskRunTriggerKind` 新增 `'escalation_resume'`，复用 `task_runs` 既有租约与事件流基础设施。
- 全仓所有针对 `TaskRunStatus` 与 `TaskRunTriggerKind` 的 `switch` 分支同步补齐处理逻辑，确保通过 `assertNever` 编译与静态门禁。

### 3.4 新增服务端与浏览器池环境变量

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE` | `5` | 租户级处于 `starting` / `running` 的 `virtual_desktop` 并发子配额上限（受总活跃工作区上限约束） |
| `DSMATRIX_VD_IDLE_DEMOTE_MINUTES` | `15` | 服务端全局虚拟桌面无 GUI 活动降档/休眠默认阈值（分钟） |
| `DSMATRIX_BROWSER_POOL_URL` | 空（未启用） | 托管池化浏览器服务内部地址（如 `http://browser-pool:8092`） |
| `DSMATRIX_BROWSER_POOL_TOKEN` | 空（启用时必填，≥ 32 字节） | 服务端与池化浏览器之间的内部 Bearer 鉴权密钥 |
| `DSMATRIX_BROWSER_POOL_MAX_SESSIONS` | `10` | 池化浏览器全局最大并发隔离上下文数 |
| `DSMATRIX_BROWSER_POOL_MAX_PER_USER` | `2` | 单成员（或单服务账号运行）同时持有的最大池化浏览器上下文数 |

---

## 四、全入口执行路由、两阶段自主升档与主 Host 就地续跑

### 4.1 三入口路由与桌面端「本地默认 + 显式转交云端」

1. **桌面客户端（零上游补丁可达动线）**：
   - 本地新建与常规对话保持在本地桌面 Host 执行，直接访问本机目录与本地工具。
   - 当服务端已启用编排器且当前成员 `DesiredState.workspace.cloudExecutionEnabled === true` 时：
     - **输入栏快捷转交按钮**：在 `conversation.input.left` 槽位挂载 28×28 R8 纯图标按钮「转交云端工作区执行」（配 `Tooltip` 与 `aria-label`），仅在 `InputState.phase === 'plain'` 且草稿文本非空时启用，`claimed`（斜杠命令芯片）或 `adjudicating`/`submitting`/`sending` 阶段禁用。遵循上游 `dsh-v0.4.0-rc.1` `ui-conversation` 对 docked composer 独立合成层的约束，`Tooltip` 与 R28 确认弹窗必须 Portal 挂载至 `document.body`。点击时综合检查 `InputState.occurrences.length > 0`（结构化引用芯片）、文本 `@path` 模式与 `InputState.attachmentIds.length > 0`，命中任意本地引用或附件时弹出 R28 确认框提示云端持久卷与本机磁盘相互独立；确认后调用 `POST /v1/runs`（`{ targetCloudWorkspace: true, prompt }`，不传入本地 `dshSessionId`），成功后调用 `inputActions.setDraft('')` 并遍历 `input.attachmentIds` 逐项调用 `inputActions.removeAttachment(id)` 清空本地草稿及附件，随后经工作台控制器动态读取当前 `currentPanelId` 调用 `ctx.layout.selectPanel(currentPanelId)` 跳转至企业工作台「执行与审批」对应 `runId` 实时详情页；
     - **工作台按需建区与派单**：`GET /v1/computer-nodes` 对尚未初始化 `web_workspaces` 行的授权成员返回虚拟占位节点（`workspaceProvisioning: 'on_demand'`、`workspaceKind: policy.defaultKind`），支持在工作台「执行与审批」直接选定该节点发起任务；
     - **`POST /v1/runs` 自动建区与唤醒失败补偿**：收到 `{ targetCloudWorkspace: true, prompt, dshSessionId?, permissionMode?, timeoutSeconds? }` 时，服务端校验 `policy.cloudExecutionEnabled === true`；若传入 `dshSessionId`，校验其归属该云端工作区已注册设备（首次按需建区 `ws.device_id === null` 时拒绝携带 `dshSessionId`，返回 `400 session_requires_enrolled_device`）。在事务内调用 `getOrCreateWorkspace(person.id, { workspaceKind: policy.defaultKind, ... })` 并以 `targetWorkspaceId: ws.id` 写入 `task_runs`（`trigger_kind = 'remote'`），随后异步调用 `webProxy.ensureWorkspaceRunning(ws, ws.device_id === null ? { forceVerify: true } : undefined)` 唤醒容器；在 `.catch` 补偿分支中，若该运行仍处于 `queued` 状态，原子将其更新为 `failed` 并写入脱敏错误摘要，杜绝首次拉起失败产生永久 `queued` 孤儿任务。
2. **网页工作台（`/app/`）**：
   - 访问 `/app/` 时校验 `policy.cloudExecutionEnabled === true`（未授权返回双语受限提示页），按 `policy.defaultKind` 创建或唤醒个人托管工作区；常规网页读取与截图走池化浏览器，遇桌面 GUI 或人工登录接管需求时由 Agent 自主触发升档。
3. **企业 IM（飞书 / 钉钉 / 企业微信）**：
   - **IM → `web_workspace`**：在 Webhook 入站处新增目标成员合成策略校验（`policy.cloudExecutionEnabled === false` 时拒绝建区并向 IM 回复策略受限提示）；首次自动建区时传入 `workspaceKind: policy.defaultKind`，调用 `createMemberRun` 时将 `im_provider` 与 `im_chat_id` 持久化入 `task_runs`；
   - **IM → `service_job`**（无头 Runner 池）：按服务账号策略与出站安全规则调用池化隔离浏览器，不触发个人虚拟桌面升档；
   - **IM → `computer_node`**（物理电脑）：直接在本机物理桌面执行，不触发云端容器升档。

### 4.2 两阶段优雅移交与新容器主 Host 就绪门控

为消除“升档请求期间杀停容器导致会话 JSONL 悬空未闭合”以及“新容器启动瞬间 `deviceRunPollLoop` 早于 `dsh web` 插件就绪导致续跑报错或写锁冲突”两项竞态，采用**两阶段优雅移交协议**与**主 Host 就绪等待门控**：

```mermaid
sequenceDiagram
  participant Agent as 旧 web 容器 (Agent / Host)
  participant Bridge as 本地 ControlBridge
  participant Server as apps/server
  participant Orch as packages/orchestrator
  participant NewHost as 新 virtual_desktop 容器

  Agent->>Bridge: 1. 调用 dsmatrix_escalate_virtual_desktop(reason, resumePrompt?)
  Bridge->>Server: 2. POST /v1/workspace/escalate (Ed25519 设备证明 + sessionId + currentRunId?)
  Note over Server: 租户配额锁 + 写入 pending_workspace_kind='virtual_desktop' + UPSERT session_catalog<br/>父运行置为 handed_off + 创建 escalation_resume 子运行
  Server-->>Bridge: 3. 202 Accepted { status: 'escalating', resumeRunId }
  Bridge-->>Agent: 4. 返回确定性工具结果并调用 exec.concludeTurn() + agent/pre-step 封锁后续新步
  Note over Agent: 闭合 tool/result 与 turn/end，显式等待 session/flush 落盘
  Agent->>Bridge: 5. 刷盘完成后发送 POST /workspace/escalate-ack
  Bridge->>Server: 6. POST /v1/workspace/escalate-ack (或服务端 5s 兜底超时触发)
  Note over Server: inFlightWake 单飞锁内推送过渡页并保持槽位占用
  Server->>Orch: 7. inFlightWake 单飞锁内更新 workspace_kind='virtual_desktop' -> orchestrator.ensure 原地替换容器
  Orch-->>NewHost: 8. 挂载同一 /data/workspace 卷启动
  Note over NewHost: deviceRunPollLoop 领取 escalation_resume<br/>强制等待 waitForHostSessionRunner 就绪后经 dispatchHostRun 原位恢复
```

1. **阶段 1：状态查询与移交登记接口（`apps/server/src/app.ts`）**：
   - **`GET /v1/workspace`**（支持网页会话 Cookie 与设备证明鉴权）：返回 `workspaceId`、`workspaceKind`、`pendingWorkspaceKind`、`status`、`provisioned`、`cloudExecutionEnabled`、`allowedKinds`、`autoEscalate`、`browserPoolEnabled`、`lockedByAdmin`、`virtualDesktopAvailable` 与分档配额摘要。
   - **子代理调用约束（端侧前置拦截）**：`dsmatrix_escalate_virtual_desktop` 处理器读取 `exec.agent.session.header?.origin`，仅允许非子代理会话（`origin !== 'subagent'`）发起升档；若当前为 `origin === 'subagent'` 的子代理会话，直接返回结构化拒绝提示，引导子代理向主 Agent 汇报并由主会话发起升档，避免误将 `side`、`rewind` 或历史普通 `fork` 的 `parentSession` 识别为子代理，也避免强杀子代理造成父子状态割裂。
   - **`POST /v1/workspace/escalate`**（仅限当前工作区本人设备经本地控制桥携带 Ed25519 设备证明发起）：
     - 请求体：`{ targetKind: 'virtual_desktop', sessionId: string, reason: string, currentRunId?: string, resumePrompt?: string }`
     - **前置校验与租户级配额互斥**：
       1. 校验成员有效策略 `autoEscalate === true` 且 `allowedKinds` 包含 `'virtual_desktop'`（否则返回 `403 workspace_escalation_forbidden`）；
       2. 校验 `kind_locked_by_admin === 0`（否则返回 `403 workspace_kind_locked`）；
       3. 若传入 `currentRunId`，校验其归属当前 `userId` 与当前工作区、处于活跃状态且 `parent_run_id IS NULL`（限制单条任务链最多升档 `1` 次，防止异常循环升档；已升档过返回 `409 workspace_escalation_limit_reached`）；
       4. 校验工作区不存在**除 `currentRunId` 以外**的活跃/排队 `task_runs`、待决 `approval_requests` 或活跃 noVNC 隧道，且 `pending_workspace_kind IS NULL`（冲突返回 `409 workspace_busy`）；
       5. 获取租户级阻塞互斥锁（PostgreSQL `db.withBlockingLock` / SQLite 写事务），按 `status IN ('starting', 'running') AND (workspace_kind = 'virtual_desktop' OR pending_workspace_kind = 'virtual_desktop')` 统计并发数并校验严格小于 `DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE`（超限返回 `429 workspace_tier_quota_exceeded`，工具向模型返回可读原因以便降级处理），在同一事务内原子写入 `pending_workspace_kind = 'virtual_desktop'` 预留槽位，闭合 5 秒排空窗口的并发超配漏洞。
     - **原子移交登记**：
       1. 在同一事务内对 `session_catalog` 执行 `(tenant_id, user_id, device_id, sessionId)` 占位 `UPSERT`（确保首轮新建尚未同步目录的会话不会命中会话不存在错误）；
       2. 创建 `escalation_resume` 子运行（`target_workspace_id = ws.id`、`device_id = ws.device_id`、`dsh_session_id = sessionId`、`prompt` 采用 `resumePrompt?.trim()` 或默认系统续跑指令 `"虚拟桌面环境已就绪，请基于上文进度继续完成任务。"`）；若存在 `currentRunId`，将其原子更新为 `status = 'handed_off'`、`handed_off_to_run_id = resumeRunId`（抑制父运行的终态完成/失败通知），并将父运行的 `job_id`（定时任务场景以沿用 `scheduled_jobs.notify_policy`）、`im_provider`、`im_chat_id`、`permission_mode`、`security_profile` 完整复制至子运行；
       3. 同步改造 `apps/server/src/app.ts` 中的 `onRunTerminal` 及审批/接管卡片 IM 推送路由：遇到 `status === 'handed_off'` 直接抑制终态通知；凡 `im_provider` 与 `im_chat_id` 非空（涵盖 `trigger_kind === 'im'` 与 `'escalation_resume'`），直接向该 `(im_provider, im_chat_id)` 定点回推升档过渡提示、审批卡片、限时 noVNC 链接与最终结果；
       4. 写入哈希链审计事件 `workspace.agent_escalated`，向网页端、桌面端及原 IM 会话发送升档过渡提示，返回 `202 Accepted`（`{ status: 'escalating', resumeRunId }`）。

2. **阶段 2：`exec.concludeTurn()` 收敛、`session/flush` 落盘屏障与编排器原地替换**：
   - **端侧优雅收敛与落盘屏障**：
     - `dsmatrix_escalate_virtual_desktop` 声明 `host: 'independent'`、`isConcurrencySafe: () => false` 及完整 `output: { schema, render }`；
     - 收到 `202` 后，将当前 `sessionId` 加入本进程升档封锁表，调用上游 `dsh-v0.4.0-rc.1` 原生 `ToolRunContext.concludeTurn()` 并返回确定性文本，使本步正常写入 `tool/result`、`step/end` 并以 `{ kind: 'completed' }` 闭合 `turn/end`，不再发起下一轮模型调用（在 `web` 主 Host 与 `headless` 无头子进程完全通用）；
     - `agent/pre-step` 监听器检测到当前 `sessionId` 位于升档封锁表中时返回 `{ kind: 'reject' }`，阻断 `inbox.hasPending` 在旧容器内开启新 Turn；
     - 同步修正 `packages/enterprise-host-plugin/src/host-session-runner.ts` 中对上游 `TurnEndReason` 中止枚举的判断（`turnEndReason?.kind === 'aborted'`）；
     - 监听到 `turn/end` 后，显式执行持久化落盘屏障：调用 `await ctx.parallel?.('session/flush', session)`（并视服务可用性调用 `await ctx.get('sessionPersistence')?.flush()`），确认异步 write-behind 缓冲区全部 `fsync` 落盘后再调用本地控制桥 `POST /workspace/escalate-ack`。
   - **服务端单飞锁原地替换与防竞态**：
     - `pending_workspace_kind !== null` 期间，`web-proxy.ts` 屏蔽常规 `/app/` 刷新唤醒重入，对 HTML 文档请求直接返回升档专属过渡页，对非文档请求返回 `503 workspace_escalating`；
     - 服务端在收到 `POST /v1/workspace/escalate-ack` 或达到 `5` 秒兜底排空超时后，将切换流程纳入 `webProxy` 的 `inFlightWake` 单飞锁：主动关闭残留隧道、更新 `status = 'starting'`、`workspace_kind = 'virtual_desktop'`、`memory_limit_bytes = tierSpec.memoryLimitBytes`、`vnc_internal_endpoint = NULL`、`last_gui_active_at = now`，并**直接调用 `orchestrator.ensure`**（利用驱动既有 `specHash` 变更检测机制，先优雅停止旧 `web` 容器——保留 `SIGTERM` 退出宽限期使 `dsh` 完成关闭——再原地拉起 `virtual_desktop` 容器），全程保持编排器 `inFlightEnsure` 与 `reservedWorkspaces` 槽位不释放，消除先 `stop` 再 `ensure` 的间隙抢占；
     - 切换成功或失败补偿后均原子清空 `pending_workspace_kind = NULL`。
   - **旧容器退出幂等与拉起失败补偿**：`automationStore.completeRun` 遇到状态已为 `'handed_off'` 的父运行时直接幂等返回，忽略旧容器收到 `SIGTERM` 退出时上报的断开事件；若 `orchestrator.ensure` 拉起新容器失败，服务端立即清空 `pending_workspace_kind`、将 `web_workspaces.status` 置为 `'error'`，并将待消费的 `escalation_resume` 子运行置为 `'failed'`（记录脱敏错误摘要并向原 IM 会话与工作台发送失败通知），杜绝永久 `queued` 孤儿任务。

3. **新容器主 Host 就绪门控、双桥接覆盖与 `session-search-sqlite` 跨容器隔离（`packages/runner` & `packages/runtime-reconciler`）**：
   - **双桥接路由**：在 `UserControlBridge`（服务于交互式 `dsh web` 与 `hostSessionRunner`）和 `startDeviceRunBridge`（服务于 `dshSessionId` 初始为空的 IM/远程首发无头子进程，运行期内自动捕获 `dshSessionId`）中同步暴露 `/workspace/escalate` 与 `/workspace/escalate-ack` 本地转发端点。
   - **消除启动抢跑与禁止无头降级**：在 `packages/runner/src/web-cli.ts` 与 `device-executor.ts` 中新增 `requireHostSessionForContinuations`（在 `web_managed` 模式下恒为 `true`）。只要领取的运行携带 `dshSessionId`（含 `trigger_kind === 'escalation_resume'`，无论 `sessionPreset` 是否为 `null`），先调用 `await bridge.waitForHostSessionRunner(readyTimeoutMs)` 等待主 `dsh web` 进程完成插件挂载与 `/host-runs/stream` 连接，随后强制通过 `dispatchHostRun` 在主 Host `SessionController` 内原位恢复该会话；等待超时则 fail-closed 报错并终止本次租约，禁止静默降级至 `headless` 子进程，确保网页端重连 `/app/:workspaceId/` 时直接呈现实时流式输出且无会话写锁冲突。
   - **`session-search-sqlite` 跨容器 PID 隔离**：针对上游 `dsh-v0.4.0-rc.1` 在 `dsh-base` 默认挂载的 `@deepseek-ai/dsh-session-search-sqlite`（活事件归属依赖本地 PID 判重，跨容器切档复用低位 PID 易引发索引异常或 WAL 锁残留），`packages/runtime-reconciler` 在 `webManaged === true` 时将其 `indexPath` 锁定配置到容器本地临时文件（如 `/tmp/dsmatrix-session-search.sqlite` 并纳入 `LOCKED_PATCH_IDS`），避免跨容器共享持久卷内同一 SQLite 检索索引文件。

### 4.3 运行链路追踪与跨版本 REST 兼容

1. **父子运行链路关联**：`GET /v1/runs`、`GET /v1/runs/:id` 以及管理控制台 `GET /admin/api/runs`、`GET /admin/api/runs/:id` 同步新增 `parentRunId` 与 `handedOffToRunId` 字段并支持 `'handed_off'` 与 `'escalation_resume'`；工作台与管理控制台查看或轮询运行状态时，若遇到 `status === 'handed_off'` 且 `handedOffToRunId` 非空，自动无缝跳转/跟随子运行的实时事件流、审批项与交付产物；`POST /v1/runs/:id/cancel` 命中 `'handed_off'` 父运行时自动向后代活跃运行级联执行取消。
2. **存量旧客户端向下兼容**：`GET /v1/runs` 与 `GET /v1/runs/:id` 显式读取 `device(ctx)` 解析的 `protocol` 字段（`user-session.ts` 与 `server-session.ts` 均在请求头统一携带 `PROTOCOL_HEADER`）；当协议版本 `< 18` 的旧桌面客户端请求时，服务端在序列化层将 `'handed_off'` 兼容映射为 `'cancelled'`（保留 `errorSummary: 'handed_off_to_virtual_desktop'`），将 `'escalation_resume'` 映射为 `'remote'`，保障存量客户端在滚动升级窗口期内无未知枚举解析异常。

### 4.4 Agent 工具挂载边界、Preset 作用域与 `ctx.browserUse` 互斥（`packages/runtime-reconciler` & `packages/enterprise-host-plugin`）

- **工具契约与条件注入**：所有新增企业工具（`dsmatrix_escalate_virtual_desktop`、`dsmatrix_browser_*`）统一声明 `host: 'independent'` 与标准 `output: { schema, render }`。`packages/runtime-reconciler/src/reconcile.ts` 仅在托管容器环境（`web_managed`）且当前档位为 `'web'`、`DesiredState.workspace?.autoEscalate === true` 时向 `dsmatrix-enterprise-host` 注入 `workspaceEscalation: { enabled: true }`；桌面客户端本地环境不注入该配置，避免本地会话误暴露云端升档工具。
- **上游 `dsh-v0.4.0-rc.1` Preset 作用域边界**：Host 层通过 `ctx.tools.register(...)` 注册的企业工具在 `standard`、`ptc`、`minimal` 预设下自动可见；上游 `chat` 预设自带 `tool-registry-native` 白名单 `allow: [web_search, web_fetch]`，维持纯对话轻量边界，不向 `chat` 预设注入浏览器操控或虚拟桌面升档工具。
- **与上游 `ctx.browserUse` 单例注册表互斥**：启用托管池化浏览器（`browserPoolEnabled === true`）时，`reconcile.ts` 不再挂载 `VirtualDesktopCuaOptions.browserUseEntries` 中的实验性本地 `browser-use-*` provider；当宿主存在 `ctx.browserUse` 服务时，由 `enterprise-host-plugin` 调用 `ctx.browserUse.register('dsmatrix-browser-pool')` 占位，防止第三方浏览器插件并存或绕过受控出口代理。
- 系统提示词明确工具路由顺序：常规网页读取、表单交互与页面截图优先调用 `dsmatrix_browser_*` 池化浏览器工具；仅当任务依赖完整 Linux 桌面 GUI 应用、多窗口协同、持久浏览器登录态或遇到登录/验证码需人工接管时，调用 `dsmatrix_escalate_virtual_desktop` 升档。升档至 `virtual_desktop` 后，实际桌面操控仍受 `cua.mode`（`approval-required` / `enabled`）与限时 HTML5 noVNC 接管机制约束。

---

## 五、池化隔离浏览器服务（`packages/browser-pool`）

### 5.1 强制本地出口代理、零直连架构与网络平面隔离

新增独立包 `packages/browser-pool` 与镜像 `deploy/Dockerfile.browser-pool`（以可选 Compose profile `browser` 部署）：

1. **内置受控出口代理根除 DNS Rebinding 与子请求绕过**：
   - `browser-pool` 进程内部启动受控本地 HTTP / `CONNECT` 出口代理（绑定 `127.0.0.1:<ephemeralPort>`），每个 `BrowserContext` 通过独立内部代理凭据关联对应调用方的租户 `NetworkEgressPolicy`。
   - Chromium 进程启动强制附加以下锁死参数：
     - `--proxy-server=http://127.0.0.1:<ephemeralPort>`
     - `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`（彻底阻断 Chromium 自身发起任何 DNS 解析或绕过代理直连 IP）
     - `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`（阻断 WebRTC STUN/UDP 旁路探测与内网地址泄露）
     - 拦截并禁止 `file://`、`chrome://`、`view-source:`、`data:`、`blob:` 等非 `http(s):` 顶层导航及文件落盘下载。
   - **不可放宽的公网硬基线与唯一连接时校验（Single-Resolution Connect）**：主文档、30x 重定向及页内所有子资源请求（`fetch`、`XHR`、`WebSocket`、`<iframe>`、`<img>`、`<script>`、ServiceWorker）统一经由该本地出口代理处理。由于 `@dsmatrix/security-policy` 中面向本机桌面的 `evaluateNetworkUrl` 默认放行 `localhost` 与内网明文 HTTP，池化浏览器出口代理必须先执行**不可放宽的公网硬基线**：仅允许 `http:`/`https:` 协议，对 `CONNECT` 与明文请求强制目标端口白名单（默认仅 `80`/`443`，阻断借代理探测任意 TCP 端口），无条件拒绝内网后缀（`.local`/`.internal`/`.corp`/`.lan`/`.intranet`）与云元数据主机名；租户 `NetworkEgressPolicy` 仅叠加收窄规则（`denyDomains`、`allowDomains`/`hostnameAllowlist`、`remoteHttpEffect: 'deny'`），严禁通过 `allowIntranetHttp` 或 `allowedCidrs` 穿透浏览器池所在内网。随后调用 `dns.lookup(..., { all: true })` 执行唯一一次 DNS 解析，强校验返回的**全部** IPv4/IPv6 地址均满足 `classifyIpAddress(ip) === 'public'`（含解包 IPv4-mapped IPv6 与 NAT64 `64:ff9b::/96` 后仍为公网地址，且不属于 `169.254.169.254`、`100.100.100.200`、`fd00:ec2::254` 等云元数据地址；任一地址不合规则整次 fail-closed 拒绝），最后直接将上游 Socket 连接至已校验 IP（或通过自定义 `lookup` 回调固定该 IP 并保留原 `servername` 用于 TLS SNI），在传输层彻底消除 TOCTOU DNS Rebinding。
2. **容器最小权限与专用双节点网络平面（`dsmatrix-browser-net`）**：
   - 容器基于 `node:24-bookworm-slim` + 固定版本 `chromium` + `tini` + `fonts-noto-cjk`；以非 root 用户运行，`CapDrop: ALL`、`no-new-privileges:true`、固定 `ShmSize`（`1 GiB`）与 `PidsLimit`（`512`），不挂载 `/var/run/docker.sock` 与任何持久卷。
   - **专用双节点网络隔离**：在 `deploy/docker-compose.yml` 与 `deploy/offline/compose.yaml` 中划定独立双节点桥接网络 `dsmatrix-browser-net`（不设置 `enable_icc=false`，确保同网段 `server` 容器可通过内部 DNS 直连 `http://browser-pool:8092`；仅将 `server` 与 `browser-pool` 接入该网络，且不映射宿主机端口）。`browser-pool` **不接入** `dsmatrix-app-net`、`dsmatrix-backend-net` 与 `dsmatrix-exec-net`，结合 `DSMATRIX_BROWSER_POOL_TOKEN` 保证仅接受 `apps/server` 的单向调用；Kubernetes 部署同步提供配套 `NetworkPolicy`，仅允许 `server` Pod 入站访问 `8092` 端口及公网 `53/80/443` 出站，封锁 RFC1918、链路本地与集群 Pod/Service 网段。
3. **会话零残留生命周期**：每个会话创建独立临时 `BrowserContext` 与内存/临时目录，单会话最长存活时间默认 `120` 秒（闲置 `60` 秒自动回收），关闭或超时立即销毁上下文与临时目录。

### 5.2 服务端网关鉴权、会话强绑定与硬 DLP（`apps/server`）

`web` 工作区与无头 `runner` 统一经 `apps/server` 的 `/v1/browser/*` 网关访问浏览器池，采用与 [ADR-0003](../adr/0003-signatures-and-device-proof.md) 一致的硬件/进程证明鉴权，消除对组织网关模型密钥（`sk-dsmatrix-*`）是否签发的耦合：

1. **双通道强身份鉴权**：
   - **托管工作区与设备运行**：由容器内 `enterprise-host-plugin` 经本地 `ControlBridge`（`UserControlBridge` / `DeviceRunBridge`）携带 Ed25519 设备证明请求服务端 `/v1/browser/*`；
   - **无头 Runner 节点（`service_job`）**：经 Runner 本地桥接携带 Ed25519 Runner 证明与活跃运行 `leaseToken`（`RUNNER_ID_HEADER` + `RUNNER_PROOF_HEADER` + `RUNNER_LEASE_HEADER`）请求服务端 `/v1/browser/*`。
2. **权限、归属绑定与两级并发配额**：
   - 校验调用方合成策略 `browserPoolEnabled === true` 且未禁用 `network` 能力域；
   - 校验单用户/单运行当前活跃会话数小于 `DSMATRIX_BROWSER_POOL_MAX_PER_USER`（默认 `2`）且全局活跃数小于 `DSMATRIX_BROWSER_POOL_MAX_SESSIONS`（默认 `10`），超限返回 `429 browser_pool_quota_exceeded`；
   - 服务端维护 `browserSessionId -> { tenantId, userId, deviceId, runnerId, runId, expiresAt }` 绑定记录，后续 `interact`、`screenshot`、`close` 强校验调用方身份完全匹配，阻断跨用户或跨运行会话访问。
3. **双向硬 DLP 与哈希链审计**：
   - **出站请求参数硬 DLP**：`/v1/browser/navigate` 的目标 URL（含 Query 参数）与 `/v1/browser/interact` 的输入文本（`fill`/`type`）在转发至 `browser-pool` 前统一经过服务端硬 DLP 引擎扫描（命中 `block` 直接拦截并返回 `403 dlp_blocked`，命中 `redact` 按策略脱敏或阻断，防止企业机密经公网表单外泄），并记入哈希链审计（`browser_pool.dlp_blocked`）；
   - **响应内容硬 DLP 与截图限额**：页面提取标题、DOM 文本摘要与交互返回文本统一经过服务端硬 DLP 引擎扫描（按租户策略脱敏或阻断）；截图产物限制单张最大尺寸与字节数（PNG 格式校验）；导航与拦截事件记入哈希链审计（`browser_pool.navigate`、`browser_pool.blocked`）。

### 5.3 面向 Agent 的标准工具集

`packages/runtime-reconciler` 仅在 `web_managed` 或 `headless` 运行环境且 `DesiredState.workspace?.browserPoolEnabled === true` 时启用以下工具（桌面客户端本地环境不挂载），全部工具声明 `host: 'independent'` 与标准 `output: { schema, render }`；无头 `service_job` Runner 通过 `packages/runner/src/control-bridge.ts`（新增 `/browser/*` 转发与 Runner 证明签名）与 `packages/runner/src/executor.ts`（按策略注入配置）接入：

- `dsmatrix_browser_navigate`：在指定或新建隔离会话中打开 URL，返回 `browserSessionId`、页面标题、最终 URL 与经过 DLP 处理的可交互元素/正文摘要；
- `dsmatrix_browser_interact`：在已绑定的 `browserSessionId` 内执行点击、输入、按键、滚动或选择器等待；
- `dsmatrix_browser_screenshot`：截取当前视口或整页 PNG 图像，`execute` 返回结构化结果，由 `output.render` 投影为多模态图像块；
- `dsmatrix_browser_close`：显式提前销毁 `browserSessionId` 释放并发槽位。

---

## 六、编排器档位抽象与两级闲置自动回收

### 6.1 声明式 `WorkspaceTierSpec` 与运行时白名单（`packages/orchestrator`）

在 `packages/orchestrator/src/types.ts` 中新增 `WorkspaceTierSpec`，收敛 `docker-driver.ts` 与 `kubernetes-driver.ts` 的资源规格映射：

```ts
export interface WorkspaceTierSpec {
  readonly id: WebWorkspaceKind
  readonly image: string
  readonly cpus: number
  readonly memoryLimitBytes: number
  readonly diskQuotaBytes: number
  readonly pidsLimit: number
  readonly enableVnc: boolean
  readonly vncPort?: number
  readonly shmSizeBytes?: number
  readonly runtimeClass?: string
}
```

- **按当前档位权威计算内存与资源上限**：`ensureWorkspaceRunning` 直接采用 `WorkspaceTierSpec[workspace.workspace_kind]` 的 `cpus`、`memoryLimitBytes`、`shmSizeBytes` 与 `pidsLimit`（`web` 默认 2 GiB，`virtual_desktop` 默认 4 GiB + 512 MiB SHM）；升档、降档与管理员手动切档时同步更新 `web_workspaces.memory_limit_bytes`（并在 `formatWorkspace` 中保持与当前档位规格一致），解决初始创建为 `virtual_desktop` 后降档回 `web` 仍沿用或展示 4 GiB 历史列值的问题。
- **运行时白名单硬校验与逐请求透传**：在 `EnsureWorkspaceRequest`、`packages/orchestrator/src/server.ts`（`validateEnsurePayload`）、`docker-driver.ts`、`kubernetes-driver.ts` 与 `driver-common.ts`（`computeSpecHash`）中完整打通可选 `runtimeClass` 字段；Docker 驱动校验 `ALLOWED_RUNTIMES = {'runc', 'runsc'}`，Kubernetes 驱动校验配置的 `allowedRuntimeClasses` 白名单，并将 `runtimeClass` 纳入 `computeSpecHash`，拒绝任何未列入白名单的 `runtimeClass` 参数。切档统一经 `orchestrator.ensure` 依靠 `specHash` 变更完成原地停旧启新（预留 `SIGTERM` 优雅退出宽限期）。

### 6.2 `last_gui_active_at` 采集源与两级闲置回收（`apps/server`）

1. **`last_gui_active_at` 三源准确采集**：
   - `virtual_desktop` 容器启动或升档就绪时，将 `last_gui_active_at` 初始化为当前毫秒时间戳；
   - `apps/server/src/web-proxy.ts` 在 `kind === 'vnc'` 的限时接管 WebSocket 隧道建连、数据帧收发与断开时按 30 秒节流更新 `last_gui_active_at`；
   - 容器内 `enterprise-host-plugin` 在观测到 `cua-driver-mcp` 工具调用或 `/vnc/session` 启停时，经本地控制桥向服务端上报节流更新 `last_gui_active_at`。
2. **安全回收前置排除条件（零误杀保障）**：
   - 定时巡检器在 SQL 与内存双重校验以下**全部**空闲条件满足时才允许回收工作区：
     1. 不存在关联该工作区的未结束运行：`NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.tenant_id = w.tenant_id AND (r.device_id = w.device_id OR r.target_workspace_id = w.id) AND r.status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover'))`（完整覆盖刚入队尚未被容器轮询领取的 `queued` 任务）；
     2. 不存在关联该工作区设备的待决审批或接管：`NOT EXISTS (SELECT 1 FROM approval_requests a WHERE a.tenant_id = w.tenant_id AND a.device_id = w.device_id AND a.status = 'pending' AND a.expires_at > $now)`（完整覆盖 `run_id IS NULL` 的网页交互式审批与人工接管）；
     3. `webProxy` 中该工作区无活跃 `kind === 'vnc'` 隧道，`pending_workspace_kind IS NULL`（不误回收正处于升档移交窗口的工作区），且不在本轮定时任务预唤醒集合（`wokenIds`）中。
3. **两级回收执行规则**：
   - **第一级（虚拟桌面闲置降档休眠）**：巡检器先以全局下限阈值（`min(5 分钟, DSMATRIX_VD_IDLE_DEMOTE_MINUTES)`）拉取运行中的 `virtual_desktop` 候选行，再读取各工作区所属成员合成策略中的有效 `vdIdleDemoteMinutes`（复用 `composer` 缓存）逐条判定。当满足上述全部安全排除条件且 `now - COALESCE(last_gui_active_at, started_at, updated_at)` 超过该成员有效 `vdIdleDemoteMinutes` 时：若无活跃 `/app/` 隧道则直接停止容器；若存在 `/app/` 隧道，区分 WebSocket 保活心跳与真实业务请求，仅当连续无有效 HTTP/业务对话活动超过明确静默阈值（`max(effectiveVdIdleDemoteMinutes, 15)` 分钟）时才主动关闭残留应用隧道并停止容器（避免误断纯文字对话，同时防止空白标签页长期占用虚拟桌面）。对 `kind_locked_by_admin === 0` 的工作区同步将 `workspace_kind` 回落为 `'web'` 并更新 `memory_limit_bytes` 为 `web` 档位规格（下次访问 `/app/` 或派发云端任务自动以轻量 `web` 启动），写入 `workspace.demoted_idle` 审计事件；
   - **第二级（总闲置休眠归零）**：任意档位满足上述安全排除条件、无活跃应用隧道且距离 `last_active_at` 超过 `DSMATRIX_WEB_IDLE_MINUTES` 时停止容器释放算力，保留持久数据卷，写入 `workspace.slept_idle` 审计事件。

---

## 七、控制台、网页工作台与桌面客户端界面变更

全部界面严格遵循 [docs/ui-design-guide.md](../ui-design-guide.md) 的 `--dsw-*` 语义令牌、控件选型红线（表单待保存项使用 `Checkbox` / `SegmentedControl`，立即生效二态项使用 `Switch`）与 `zh`/`en` 双语规范：

### 7.1 管理控制台（`apps/console`）

- **场景包「工具与安全」页**（`apps/console/src/page-profiles.ts`，点击「保存」提交生效）：新增「托管工作区与浏览器」配置区块：
  - 云端托管工作区限制：`checkboxCard`（`Checkbox`，「禁用云端托管工作区」，勾选写入 `cloudExecutionEnabled: false`，未勾选删除字段保持继承）；
  - 虚拟桌面档位限制：`checkboxCard`（`Checkbox`，「禁用虚拟桌面档位」，勾选写入 `allowedKinds: ['web']`，勾选时联动禁用下方默认档位与自主升档控件）；
  - 默认工作区档位：2 项 `SegmentedControl`（`轻量 Web` / `虚拟桌面`）；
  - Agent 自主升档至虚拟桌面：3 项 `SegmentedControl`（`默认不开启` / `允许` / `禁止`，映射 `undefined` / `'enabled'` / `'disabled'`）；
  - 托管池化浏览器策略：3 项 `SegmentedControl`（`默认不开启` / `允许` / `禁止`，映射 `undefined` / `'enabled'` / `'disabled'`）；
  - 虚拟桌面闲置回收时长（分钟）：数字输入框（范围 5–1440，占位提示服务端默认值）。
- **「托管工作区」页**（`apps/console/src/page-workspaces.ts`）：
  - 顶部展示分档并发占用摘要（轻量 Web 活跃数、虚拟桌面活跃数 / `DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE` 及总活跃上限）；
  - 保留管理员手动切换档位入口，列表展示的内存上限随档位同步更新；列表操作区新增立即生效的「锁定档位」`Switch`（36×20），锁定态展示只读 `Tag` 徽标，切换时写入审计并触发 `revisionNotifier.notify`。
- **「任务运行」页**（`apps/console/src/page-runs.ts`）：
  - 对接 `/admin/api/runs` 与 `/admin/api/runs/:id` 新增字段，展示 `'handed_off'` 中性状态徽标、`'escalation_resume'` 触发来源标签及父子运行（`parentRunId` / `handedOffToRunId`）互跳链接。

### 7.2 网页工作台（`src/workbench-plugin/client` & `apps/server/src/web-proxy.ts`）

- **只读档位与授权能力展示**：工作台前端不提供成员手动切换容器档位控件；在已连接态下的「概览」页以只读 `Tag` 展示当前运行档位（`轻量 Web` / `虚拟桌面`）与已生效能力（池化浏览器 / 自动升档 / 管理员已锁定）。
- **两阶段自动升档过渡页**：容器切换停机期间前端与容器连接已断开，升档过渡态页面由服务端 `apps/server/src/web-proxy.ts` 的 `workspaceWakePage`（检测 `pending_workspace_kind === 'virtual_desktop'`）直接呈现（“正在自动升级至虚拟桌面环境，就绪后自动继续当前会话”）并自动轮询唤醒状态，新容器主 Host 就绪后自动重连至原会话呈现流式输出。

### 7.3 桌面客户端（`src/workbench-plugin/client`）

- **输入栏「转交云端工作区执行」动作按钮**：在服务端已启用编排器且 `cloudExecutionEnabled === true` 时，于 `conversation.input.left` 注册 28×28 R8 纯图标按钮（配 `Tooltip` 与 `aria-label`），仅在 `InputState.phase === 'plain'` 且草稿非空时启用（`Tooltip` 与 R28 确认框 Portal 挂载至 `document.body`）；基于 `occurrences`、`@path` 与 `attachmentIds` 检测本地隔离风险后弹出确认框，提交至 `POST /v1/runs`（`{ targetCloudWorkspace: true, prompt }`），成功后清空草稿并逐项 `removeAttachment(id)`，按工作台控制器动态读取的 `currentPanelId` 切至「执行与审批」实时运行详情视图。
- **「执行与审批」按需建区与父子运行追踪**：对尚未访问过 `/app/` 的授权成员直接展示「我的云端工作区（按需创建）」目标节点；运行详情遇到 `handed_off` 状态时自动平滑跟随 `handedOffToRunId` 子运行展示完整续跑轨迹、审批卡片、限时 noVNC 接管入口与交付产物。

---

## 八、涉及模块清单、升级兼容性与端到端集成验收标准

### 8.1 涉及模块与文件

| 模块 | 变更内容 |
|---|---|
| `packages/protocol` | `PROTOCOL_VERSION = 18`、`ProfileWorkspacePolicySpec`（含三态 `autoEscalateMode` / `browserPoolMode`）、`DesiredWorkspacePolicy`、`'handed_off'` 状态与 `'escalation_resume'` 触发类型、`parentRunId` / `handedOffToRunId` / `targetCloudWorkspace` 接口契约、`mergeProfiles` 代数合并以及 `profile.ts` 独立于 `PROFILE_KEYS` 的结构与静态冲突校验 |
| `packages/orchestrator` | `WorkspaceTierSpec` 声明式档位结构、`EnsureWorkspaceRequest.runtimeClass` 透传、`server.ts` 白名单硬校验、`driver-common.ts` 将 `runtimeClass` 纳入 `computeSpecHash`、Docker 与 Kubernetes 双驱动统一资源映射及 `specHash` 驱动原地替换（预留优雅退出宽限期） |
| `packages/browser-pool` & `deploy/Dockerfile.browser-pool` | 内置不可放宽公网硬基线 + `CONNECT` 80/443 端口限制 + 单次 DNS 全量公网 IP 校验受控出口代理的无头 Chromium 隔离上下文池服务与镜像；`deploy/docker-compose.yml`、`deploy/offline/compose.yaml` 与 K8s 清单新增独立双节点隔离网络 `dsmatrix-browser-net`（不开启 `enable_icc=false`，不映射宿主机端口） |
| `packages/runtime-reconciler` | 按目标环境（`web_managed` vs `headless` vs `desktop`）向 `dsmatrix-enterprise-host` 条件注入 `browserPool` 与 `workspaceEscalation` 配置，桌面端本地环境严格隔离不注入；启用托管池化浏览器时禁用本地 `browserUseEntries` 互斥；`webManaged` 下将 `session-search-sqlite` 的 `indexPath` 锁定至容器本地临时文件 |
| `packages/enterprise-host-plugin` | 声明 `host: 'independent'` 与 `output: { schema, render }` 的池化浏览器工具集（`dsmatrix_browser_*`）及 `ctx.browserUse` 占位注册；两阶段自主升档工具（`dsmatrix_escalate_virtual_desktop`，`origin === 'subagent'` 子代理拒调、`exec.concludeTurn()` 收敛、`agent/pre-step` 升档封锁与 `session/flush` 持久化落盘屏障后发送 `escalate-ack`）；同步修正 `host-session-runner.ts` 对 `turnEndReason.kind === 'aborted'` 的判定与 CUA 活动上报 |
| `packages/runner` | `UserControlBridge` 与 `startDeviceRunBridge` 新增 `/workspace/escalate`、`/workspace/escalate-ack`、`/browser/*` 与 GUI 活动上报桥接；`control-bridge.ts` 与 `executor.ts` 补齐无头 `service_job` 的 `/browser/*` 签名转发与配置注入；`web-cli.ts` 与 `device-executor.ts` 增加 `requireHostSessionForContinuations` 与 `waitForHostSessionRunner` 强制等待门控（禁止静默降级至无头子进程） |
| `apps/server` | Migration 40（含 `pending_workspace_kind`）、`ComposeCapabilities.workspacePolicy`（含 `capabilitiesCacheTag`、`compose` 与 `composeForRun` 环境裁剪）、`GET /v1/workspace`、两阶段 `POST /v1/workspace/escalate` 与 `escalate-ack`（含租户配额锁与 `pending_workspace_kind` 占位、`session_catalog` 占位补齐、`inFlightWake` 单飞锁内 `orchestrator.ensure` 原地替换与失败补偿）、`POST /v1/runs` 按需建区（本地 `dshSessionId` 隔离与首次唤醒失败补偿）、IM `web_workspace` 策略门控、`onRunTerminal`/审批卡片按 `im_provider`+`im_chat_id` 定点回推、`/v1/browser/*` 双证明鉴权/会话绑定与出站+响应双向硬 DLP、`web-proxy` 升档过渡页、`last_gui_active_at` 采集与用户级 `vdIdleDemoteMinutes` 两级闲置回收、`memory_limit_bytes` 切档同步、`< 18` 旧客户端 REST 状态兼容映射及 `/admin/api/runs` 适配 |
| `apps/console` | 场景包三态 `SegmentedControl` 与 `checkboxCard` 配置区、「托管工作区」分档并发统计、随档位同步的内存规格展示与立即生效的管理员锁定 `Switch`、「任务运行」页（`page-runs.ts`）对 `'handed_off'`、`'escalation_resume'` 与父子运行互跳的适配（通过 `pnpm run check:console` 与双语校验） |
| `src/workbench-plugin` | 网页端只读档位 `Tag`；桌面端 `conversation.input.left` 转交云端动作按钮（`phase === 'plain'` 门控、Portal 弹窗与提示、`occurrences`/`attachmentIds` 隔离检测、清空草稿与附件、动态 `currentPanelId` 跳转）、「执行与审批」按需建区派单与 `handedOffToRunId` 自动追踪 |

### 8.2 跨版本升级兼容性与发布顺序

1. **升级顺序**：桌面客户端（`v*`）与管理控制台/服务端（`console-v*`）保持独立解耦发布；部署本特性时**先升级服务端与控制台（并按需启用 `browser` Compose profile），再升级桌面客户端**。
2. **双向兼容行为**：
   - 新版服务端连接存量 `PROTOCOL_VERSION < 18` 桌面客户端时，`compose.ts` 自动裁剪 `DesiredState.workspace`，`GET /v1/runs` 自动将 `'handed_off'` 与 `'escalation_resume'` 映射为存量客户端可识别枚举；
   - 新版桌面客户端连接未升级的 `PROTOCOL_VERSION = 17` 服务端或未启用编排器/浏览器池的服务端时，`DesiredState.workspace` 缺省不出现，桌面端自动隐藏「转交云端工作区执行」按钮，本地对话与既有工作台功能不受影响。
3. **数据库迁移与检索索引说明**：Migration 40 仅包含可空列或带默认值的非空列新增与索引创建，在 SQLite 与 PostgreSQL 上均支持在线平滑升级，不触发既有知识库缓存重建；托管 Web 容器将 `session-search-sqlite` 索引迁移至容器本地临时文件后，容器切档重建时会在后台按需基于持久卷 JSONL 增量重建局部会话检索索引，不阻塞容器唤醒。

### 8.3 端到端集成验收标准（真实进程、真实数据库、真实 Loader、真实 Docker，禁用 Mock）

1. **协议、三态合并与缓存隔离测试**（`scripts/check-protocol.mjs`、`scripts/check-web-platform.mjs`、`scripts/check-console.mjs`）：
   - 验证「全员基础场景包未配置 + 岗位场景包 `'enabled'` + 风控场景包 `'disabled'`」三层叠加下的精确优先级、`ProfileSpec.workspace` 独立于 `PROFILE_KEYS` 的结构与静态冲突拒绝、`compose` 与 `composeForRun` 在服务端未配置 `DSMATRIX_VIRTUAL_DESKTOP_IMAGE` 或 `DSMATRIX_BROWSER_POOL_URL` 时的自动裁剪、`v17` 与 `v18` 客户端并发拉取 `DesiredState` 的缓存隔离，以及控制台控件规范门禁 `pnpm run check:console` 全绿；Migration 40 在 SQLite 与 PostgreSQL 双引擎验证通过。
2. **两阶段升档、配额互斥、失败补偿与闲置回收集成测试**（`scripts/check-web-platform.mjs`、SQLite 与 PostgreSQL）：
   - 验证未授权（`403`）、管理员锁定（`403`）、其他并发活跃任务（`409`）、同一任务链二次升档（`409`）、`origin === 'subagent'` 子代理拒调、以及 5 秒排空窗口内通过 `pending_workspace_kind` 占位严格执行 `DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE` 互斥上限（`429`）；
   - 验证新建会话首轮（`session_catalog` 尚未同步）触发升档不报 `404`；`exec.concludeTurn()` + `agent/pre-step` 拦截残留 `inbox` + `session/flush` 持久化落盘屏障确保 JSONL 尾部完整；编排器 `ensure` 原地替换在满载下零槽位抢占；父运行转 `handed_off` 后旧容器退出补发的 `complete` 被幂等忽略且不误发失败通知；模拟编排器拉起新容器失败时 `pending_workspace_kind` 清空且子运行自动补偿置为 `failed` 无永久 `queued` 孤儿；`POST /v1/runs` 首次按需建区唤醒失败自动补偿为 `failed`；取消父运行时级联取消活跃子运行；
   - 验证降档回 `web` 后容器内存上限与 `web_workspaces.memory_limit_bytes` 均精确复位为 2 GiB；验证场景包级 `vdIdleDemoteMinutes` 生效；闲置巡检器对处于 `queued` 状态的待领取任务、`target_workspace_id` 待绑定任务、`pending_workspace_kind IS NOT NULL` 升档中工作区及 `run_id IS NULL` 的交互式 `pending` 审批均零误杀，超时后准确触发降档与休眠。
3. **池化隔离浏览器抗 DNS Rebinding、双向硬 DLP 与安全冒烟测试**（`scripts/smoke-execution-docker.mjs` + 真实本地 HTTP/DNS 桩服务）：
   - 容器以非 root、`CapDrop: ALL`、`no-new-privileges` 在独立双节点 `dsmatrix-browser-net` 启动且与 `server` 正常连通（不映射宿主机端口、不接入业务/执行网段）；
   - 验证顶层导航、302 重定向、页内 `fetch`/`<iframe>` 子请求、非 80/443 `CONNECT` 端口请求、`localhost`/内网后缀/即使租户配置 `allowIntranetHttp` 或 `allowedCidrs` 尝试穿透的场景，以及模拟首次返回公网 IP、二次切换至 `127.0.0.1` / `169.254.169.254` / RFC1918 内网 IP 的 DNS Rebinding 场景均被内置出口代理按 fail-closed 阻断并写入哈希链审计；
   - 验证跨用户盗用 `browserSessionId` 返回 `403`、单用户超 `DSMATRIX_BROWSER_POOL_MAX_PER_USER` 返回 `429`、两次独立会话零 Cookie/Storage 残留、出站 URL 与输入文本及响应文本触发双向硬 DLP 拦截/脱敏、正常页面导航/交互/PNG 截图完整闭环，以及无头 `service_job` Runner 经 `control-bridge.ts` 完整调用闭环。
4. **全链路三渠道真实容器 E2E 验证**：
   - **网页渠道**：轻量 `web` 容器通过池化浏览器完成网页读取与截图（确认与 `ctx.browserUse` 无冲突、`chat` 预设保持轻量边界）；触发桌面 GUI 需求时经两阶段移交升档至 `virtual_desktop`，验证服务端 `web-proxy` 返回升档过渡页，新容器强制等待 `hostSessionRunner` 就绪后在主 Host 内无损续跑原会话（无 `host_session_runner_unavailable`、`session/writer-held` 冲突及 `session-search-sqlite` 跨容器锁冲突），跑通限时 HTML5 noVNC 接管与闲置自动回落 `web`；
   - **IM 渠道**：验证 `cloudExecutionEnabled = false` 时入站拦截；授权成员从 IM 发起需桌面 GUI 的无 `dshSessionId` 首发任务，验证 `startDeviceRunBridge` 触发两阶段升档、发送一次升档进度提示、抑制父运行终态通知，新容器内主 Host 恢复无 `sessionPreset` 会话并加载 `cua-driver-mcp`，且 `onRunTerminal` 与审批路由按 `im_provider` + `im_chat_id` 将审批卡片、限时 noVNC 链接与最终结果准确回推原 IM 会话；
   - **桌面客户端渠道**：验证本地会话不暴露云端专属工具；验证 `conversation.input.left` 按钮在 `claimed`/发送态禁用、Portal 渲染 `Tooltip` 与 R28 确认框、含本机引用/附件触发隔离确认并成功后同步清空草稿与附件、经动态 `currentPanelId` 跳转至运行详情视图；或在工作台选择按需建区节点派单后，自动初始化云端工作区、跳转实时事件流并完整跟随 `handedOffToRunId` 续跑链路。
