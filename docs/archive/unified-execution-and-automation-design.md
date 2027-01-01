# 统一执行节点、Web 工作台与自主任务调度技术设计

- 日期：2026-12-24（最近同步：2027-01-01）
- 状态：已落地并演进至 `v2.3.0`（阶段零至阶段三、工作区弹性档位与池化隔离浏览器、多平台 IM 长连接网关、Kubernetes 驱动与部署清单、离线按需打包及 7 份双架构镜像流水线均已实现；代码演进至 `PROTOCOL_VERSION = 20` / `Migration 47`）
- `v2.3.0` 增量演进摘要：在初版 `Migration 36–38` 基础上继续演进至 `Migration 47`（涵盖工作区档位与持久化 `browser_sessions`、`task_run_post_actions`、`personal_schedule_sync_chunks`、`run_input_attachments`、`workspace_volume_gc_state`、`scheduled_jobs.schedule_version` 乐观锁）；全链路容器统一非 root `10001:10001`、资源命名统一 `dsmatrix-*`、工作区主目录持久化至 `/data/workspace/home`；新增桌面专职执行节点与急停锁存、Runner 临时停用与作用域重绑；服务端拆分为 `apps/server/src/routes/{automation-admin,member-runs,member-workspace-nodes,runner}.ts`、`automation/` 与 `web-proxy/`。
- 关联文档：[ADR-0002](../adr/0002-desired-state-reconciliation.md)、[ADR-0003](../adr/0003-signatures-and-device-proof.md)、[ADR-0004](../adr/0004-hard-and-soft-controls.md)、[ADR-0005](../adr/0005-portable-storage-tenant-id.md)、[ADR-0010](../adr/0010-agent-runtime-pack.md)、[enterprise-knowledge-base-design.md](enterprise-knowledge-base-design.md)、[security-guardrails-design.md](security-guardrails-design.md)、[im-agent-dispatch-gateway-design-2026-12-29.md](im-agent-dispatch-gateway-design-2026-12-29.md)、[工作区弹性档位与浏览器池增量归档](workspace-tier-and-browser-pool-design-2026-12-28.md)、[历史用户需求归档](user-requirements-2026-12-18.md)、[roadmap.md](../roadmap.md)

---

## 1. 背景、需求范围与架构原则

### 1.1 目标场景与范围边界

本设计统一覆盖三类企业落地场景：

1. **服务端定时调度与无头批处理**：由管理服务端按计划触发隔离节点上的 `dsh --profile headless` 执行无人值守任务，归档交付文件，并在管理控制台提供步骤事件流、耗时、模型与 MCP 消耗、DLP 与工具拦截审计记录。
2. **Web 工作台登录、跨端配置共用与会话协同**：支持无图形桌面 Linux 服务器及普通浏览器用户登录使用企业工作台；同一成员在桌面客户端与 Web 工作台共用场景包、个人偏好与轻量会话目录，支持从 Web 端向本人在线桌面端或自主电脑节点发起远程任务。
3. **持久化虚拟电脑与真实电脑自主执行**：在云端持久化 Linux 虚拟桌面容器或企业授权物理主机上持续运行多步骤任务、例行任务与企业 IM 触发任务，支持浏览器自动化、桌面 GUI 操作、高危工具主动拦截审批以及第三方系统登录或验证码挑战的限时人工接管。

**范围边界说明**：

1. [archive/user-requirements-2026-12-18.md](user-requirements-2026-12-18.md) 第 1 节涉及的商业多租户 SaaS 运营能力（租户级套餐、租户席位授权上限、租户独立管理后台、按部门自定义品牌视觉、额外数据库方言适配）归属独立的多租户治理方案；本设计所有新增数据表均携带 `tenant_id`，并为执行节点预留部门级作用域（`department_id`）以满足集团多科室隔离要求。
2. 面向业务部门结构化表单派单的「专家应用中心」能力（人设目录、`input_schema_json` 表单渲染、输出契约与跨角色委托 RBAC）归属上层应用中心设计；本设计在 `task_runs` 预留 `job_id`、`triggered_by`、单任务并发上限、安全档位与运行级权限交集快照供上层直接调用。

### 1.2 架构原则

1. **零新增上游源码补丁**：保持 `upstream/deepseek-harness` 只读子模块策略（`upstream-patches/` 新增补丁数为 0）。桌面客户端通过 `desktop-host --patch-file` 运行 `profiles/desktop`；无头批处理运行 `dsh --profile headless --patch <locked-overlay.yml>`；Web 工作台与云端 Linux 虚拟桌面容器统一运行 `dsh --profile web --patch <locked-overlay.yml>`；Windows/macOS 专职物理执行节点运行桌面客户端 `profiles/desktop`。
2. **三插件高内聚矩阵与零静态耦合**：对齐 [security-guardrails-design.md](security-guardrails-design.md) 的单一工作台入口与 `scripts/check-architecture-boundaries.mjs` 静态门禁，端侧与宿主扩展收敛为 3 个 Cordis 插件——既有双端知识库插件 `@dsmatrix/plugin-knowledge`、既有双端工作台与工具护栏插件 `src/workbench-plugin`（`dsmatrix-workbench`），以及新建纯 Host 运行时管控插件 `@dsmatrix/plugin-enterprise-host`（按配置开关按需激活 Web 认证、运行遥测、定时任务同步与远程审批子模块，零 Client 代码、零 `@deepseek-ai/*` 与 `zod` 静态导入）。
3. **控制面、编排面与执行面物理及网络双隔离**：管理服务端（`apps/server`）负责认证鉴权、期望状态合成、模型与 MCP 代理网关（含硬 DLP）、任务队列调度、审批流转与哈希链审计；容器生命周期由独立最小权限编排代理（`packages/orchestrator`）或 Kubernetes API 管理，管理服务端禁止挂载 `/var/run/docker.sock`；所有执行容器置于禁止东西向互访的受限网络，通过节点引导进程（`@dsmatrix/runner`）以单向出站拉取（Pull-based）模式领取任务。
4. **用户配置、专属终端与共享执行池三元分离及运行级目录隔离**：
   - 配置按账号（`user_id`，区分 `'human' | 'service'`）合成场景包、安全基线与个人偏好。
   - 归属单一用户的客户端与持久个人容器登记于 `devices` 表（`device_kind` 取值 `'desktop' | 'web_cli' | 'web_managed' | 'computer_node'`，仅 `'desktop'` 计入 `max_devices_per_user` 桌面并发配额）。
   - 跨账号复用的无头 Worker 登记于 `runners` 表（支持绑定 `department_id` 限定部门级私有执行池），按单次 `TaskRun` 动态签发绑定 `(run_id, user_id)` 的短期凭据，并为每次运行分配独立的瞬态 `<runnerRunRoot>/<runId>/dsh-home`、`client-home` 与 `work` 目录，运行结束后整体销毁，消除跨账号会话日志、护栏状态、知识文件与办公转换缓存残留。
5. **前置收敛与三阶段同构演进、安全护栏默认内建**：阶段零先行完成 `packages/runtime-reconciler` 抽离与管理控制台 TypeScript + `esbuild` 工程化收敛，消除跨端对账耦合与前端类型断层；阶段一基于多 Profile 协调器、引导宿主（`@dsmatrix/runner`）与宿主管控插件（`@dsmatrix/plugin-enterprise-host`）构建无头基础镜像；阶段二持久容器叠加固定构建的 Linux `cua-driver`、浏览器环境与按需鉴权 noVNC 层演进为阶段三云端虚拟桌面节点；无头运行与虚拟桌面默认启用 `packages/security-policy` 护栏与 PTC `disableNodeApi: true`。

### 1.3 总体架构

```mermaid
flowchart TB
  subgraph Shared["共享协议与安全引擎"]
    PROTO["packages/protocol (v14-v16)"]
    SECPOL["packages/security-policy (DLP / 路径 / 命令 / 网络规则)"]
  end

  subgraph CP["控制平面 (apps/server + apps/console)"]
    AUTH["统一认证与三员分立 (SSO / OIDC / 账密 / 设备码 / IM 回调入口)"]
    CFG["期望状态合成 (ResolvedComposeCapabilities + 运行级交集裁剪)"]
    SCHED["调度与协同中心 (Cron 队列 / TaskRun 账本 / 审批中心 / 轻量会话目录)"]
    GW["模型与 MCP 代理网关 (运行级密钥鉴权 + 硬 DLP + 链式审计)"]
    DB["PostgreSQL / SQLite (Migration 36-38)"]
    KB_CAS["知识库 CAS (kb_blobs)"]
    ART_CAS["运行产物与截图 CAS (artifact_blobs)"]
    ORCH["容器编排隔离代理 (packages/orchestrator: runc / runsc + 网络与配额隔离)"]
    AUTH --> CFG
    CFG --> DB
    SCHED --> DB
    GW --> DB
    SCHED --> KB_CAS
    SCHED --> ART_CAS
    SCHED --> ORCH
  end

  subgraph EP["执行平面 (共享 @dsmatrix/runtime-reconciler 与父进程本地控制桥)"]
    N1["桌面客户端 (Electron + profiles/desktop)"]
    N2["无头执行节点池 (@dsmatrix/runner + 单次隔离 DSH_HOME + profiles/headless)"]
    N3["Web 工作台实例 (@dsmatrix/runner + profiles/web)"]
    N4["自主电脑节点 (云端虚拟桌面 profiles/web + cua-driver 或授权物理机 profiles/desktop)"]
  end

  subgraph PLUG["收敛后的三插件矩阵"]
    P1["src/workbench-plugin (双端工作台 UI + 远程派单 + 端侧安全护栏)"]
    P2["@dsmatrix/plugin-knowledge (双端企业知识空间同步)"]
    P3["@dsmatrix/plugin-enterprise-host (纯 Host: auth / telemetry / scheduleSync / remoteApproval)"]
  end

  Shared --> CP
  Shared --> EP
  Shared --> PLUG
  CFG -->|"签名 DesiredState + 运行级短期凭据"| EP
  SCHED <-->|"出站拉取任务 / 租约令牌回传事件与交付物"| N2
  ORCH -->|"白名单镜像 / 禁东西向网络 / 内存与卷配额"| N3
  ORCH -->|"白名单镜像 / 禁东西向网络 / 内存与卷配额"| N4
  SCHED <-->|"主动前置审批 / 人工结果 / 限时鉴权 noVNC 代理"| N4
  EP -->|"sk-dsmatrix-* 调用 (设备级或 run_id 运行级)"| GW
  EP --- PLUG
```

---

## 2. 上游能力复用与三插件架构契约

### 2.1 上游能力映射表

| 能力域 | 上游已有包与服务接口 | DSMatrix 模块或插件 | 职责划分 |
|---|---|---|---|
| 多 Profile 期望状态对账 | `dsh --patch`、`desktop-host --patch-file`、`cordis.patch.yml` | `@dsmatrix/runtime-reconciler` | 参数化对账 `desktop` / `headless` / `web` Profile、凭据文件、插件 `- insert:` 与锁定覆盖层 |
| 节点引导、控制桥与进程监护 | `apps/cli` (`dsh --profile <headless\|web>`) | `@dsmatrix/runner` | 节点注册、轮询、无密钥环凭据密封、单次运行目录生命周期、本地控制桥与 `dsh` 子进程监护 |
| 双端企业工作台与端侧护栏 | `ctx.typert`、`ctx.remote`、`ctx.slots`、`tools/pre-execute`、`ctx.tools.guard`、`tools/post-execute` | `src/workbench-plugin` (`dsmatrix-workbench`) | 跨桌面与 Web 渲染品牌白标、资源订阅、远程任务派单、审批待办与端侧确定性安全护栏 |
| 企业知识空间同步 | `ctx.typert`、`ctx.systemPrompt`、`ctx.workingDirectory` | `@dsmatrix/plugin-knowledge` | 企业知识空间增量 CAS 同步、会话引用与产出物投稿 |
| Web 认证与实时会话吊销 | `'connection'`、`'connection.authentication'`、`ctx.deviceHub`、`ctx.webServer` | `@dsmatrix/plugin-enterprise-host` (`auth` 子模块) | 在 `'webserver/request'` 签发会话 Cookie，同步验签准入 `PeerScope`，登记 `deviceHub` 并响应实时吊销断连 |
| 运行事件采集与交付物归档 | `session/*` 事件、`agent/error`、`'session-telemetry/record'`、`@deepseek-ai/dsh-tool-present` | `@dsmatrix/plugin-enterprise-host` (`telemetry` 子模块) | 采集已提交 `SessionEvent` 与 `ops` 事件，经脱敏瀑布与本地磁盘队列幂等上报，流式归档 `deliverables/presented` 文件 |
| 个人定时任务同步与唤醒索引 | `@deepseek-ai/dsh-schedule` (`ctx.schedule`)、`tool-schedule`、`ui-schedule` | `@dsmatrix/plugin-enterprise-host` (`scheduleSync` 子模块) | 监听 `'schedule/changed'` 调用 `ctx.schedule.catalog()` 同步 7 类规则与活跃 `scheduledAt`，执行管理台远程停用 |
| 主动前置审批与验证码接管 | `tools/pre-execute`、`@deepseek-ai/dsh-user-approval`、`@deepseek-ai/dsh-user-questions` | `@dsmatrix/plugin-enterprise-host` (`remoteApproval` 子模块) | 在 `tools/pre-execute` 补充 `cua-driver-mcp` 与任务级必审 MCP 的 `{ kind: 'ask' }`，接管双瀑布并提供 `request_human_takeover` |
| 虚拟/物理桌面与浏览器操作 | `packages/computer-use/*`、`experimental/computer-use-cua-driver-mcp`、`experimental/browser-use-*` | `@dsmatrix/runtime-reconciler` + `Dockerfile.virtual-desktop` | 物理机复用 `cua-windows` / `cua-macos`；Linux 虚拟桌面固定构建 `cua-driver` 原生二进制并独立挂载服务行 |
| 企业 IM 连接与外部事件入口 | `@deepseek-ai/dsh-feishu`、`@deepseek-ai/dsh-wecom`、`@deepseek-ai/dsh-dingtalk` | `apps/server` IM 回调网关 + 按需装配连接器 | 控制面统一验签接收企业 IM 回调事件，按绑定表唤醒工作区容器或派发 `TaskRun` 并异步回推卡片 |

### 2.2 核心模块与插件详细契约

#### 1. `@dsmatrix/runtime-reconciler`（`packages/runtime-reconciler`）

自 `src/pro/enterprise/reconcile.ts`、`src/pro/enterprise/plugin-sync.ts`、`src/pro/enterprise/plugin-manager-guard.ts` 席位检测纯函数及 `src/pro/bundled-market` 的 YAML `!js` `PATCH_SCHEMA` 抽离，解除对 `src/pro/resources.ts`（含 `electron`）的依赖且无对 `src/pro/` 的反向导入，供桌面主进程与 `@dsmatrix/runner` 共用：

- **多 Profile 参数化与分桶台账**：显式接收 `targetProfile: 'desktop' | 'headless' | 'web'`（同步参数化 `plugin-sync` 中的 `dsh plugin --profile <targetProfile>` 与 `profiles/<targetProfile>` 路径）；受管台账按 `<dshHome>/.dsmatrix-managed.<profile>.json` 分桶记录，避免同一 `$DSH_HOME` 下多 Profile 切换时互删台账。
- **凭据安全落盘**：写入 `<dshHome>/.credentials.yaml` 前过滤空字符串引用值（适配上游 `@deepseek-ai/dsh-credentials-local` 的 `parseRefs` 非空校验），并以 `0o600` 权限原子替换（满足 POSIX `assertOwnerOnly` 组/其他用户零权限位要求）。
- **内置插件绝对路径 `- insert:` 与安全护栏 `clientHome` 强制注入**：由调用方显式传入 `dsmatrix-workbench`、`@dsmatrix/plugin-knowledge`、`@dsmatrix/plugin-enterprise-host` 构建产物 `lib/index.js` 绝对路径以及非空受控目录 `clientHome`（确保 `src/workbench-plugin/host/security/guard-plugin.ts` 在无头与 Web 模式下均完整挂载端侧文件/命令/网络/DLP 护栏），在生成的 `locked-overlay.yml` 中内聚完成 `- insert:` 挂载（保留 `<profileDir>/node_modules/@dsmatrix/plugin-knowledge` 已安装时的去重判断），同时联动 [security-guardrails-design.md](security-guardrails-design.md) 为 `id: ptc-runtime` 写入 `config: { disableNodeApi: true }`。
- **`targetProfile === 'headless'` 锁定覆盖策略**：
  - 输出 `[{ id: 'credentials', disabled: false }, { id: 'authorization', disabled: false }, { id: 'session-telemetry-otel', disabled: true }]`，启用托管凭据读取并关闭内置 OTel 会话上报。
  - 通过 `- insert:` 显式挂载上游无头模式默认未激活的宿主与办公能力（均位于 `apps/cli` -> `@deepseek-ai/dsh-web-app` 生产依赖 `installation` 作用域内）：`@deepseek-ai/dsh-mcp-manager`（`inject: ['credentials']`）、`@deepseek-ai/dsh-tool-present`、`@deepseek-ai/dsh-deliverable-file-references`、`@deepseek-ai/dsh-office-kit`（显式配置 `outputDirectory` 为 `<dshHome>/office-kit/outputs`）、`@deepseek-ai/dsh-tool-document`、`@deepseek-ai/dsh-skill-office`（显式声明 `config: { pythonEnvironment: 'user' }` 以使用容器 `PATH` 首位的锁定 Python 3.12 环境，避免触发无头未挂载的 `load_workspace_dependencies` 工具）。无头模式省略面向浏览器卡片的 `@deepseek-ai/dsh-file-reference-local`。
  - 知识库插件配置默认写入 `onDemandOnly: true`（仅加载授权空间清单供 `dsmatrix_kb_search` 与 `dsmatrix_kb_read` 按需检索拉取，跳过启动期后台全量 `syncNow()` 下载；仅当任务显式开启 `kb_preload_files = 1` 时在启动 `dsh` 前完成同步预热）。
  - 阶段一无人值守模式下，默认将 `'ask_user_question'`、`'plugin_manager'`、`'plugin_market'` 纳入 `tools.deny`。
- **`targetProfile === 'web'` 锁定覆盖策略**：
  - 禁用 `session-telemetry-otel`、`desktop-product-telemetry` 与默认 `authentication-token`；中心化托管模式下同步禁用 `remote-connection` 二维码/配对码入口。
  - 默认将上游 `standard` / `ptc` Preset 暴露的模型工具真实名称 `'plugin_manager'` 与 `'plugin_market'` 加入 `tools.deny`。
  - 当场景包未开启个人定时任务（`schedule.personalEnabled !== true`）时，在 Host 层设置 `schedule` 与 `ui-schedule` 为 `disabled: true`，并同步将 Preset 内 `tool-schedule` 注册的 4 个模型工具 `'schedule_create'`、`'schedule_list'`、`'schedule_view'`、`'schedule_edit'` 加入 `tools.deny`。
  - 云端 Linux 虚拟桌面容器启用 CUA（`cua.disabled !== true && cua.mode !== 'disabled'`）时，独立 `- insert:` 一条无 `cuaEnabled` 注入依赖的 `@deepseek-ai/dsh-computer-use` 服务行；针对不在 `apps/cli` 生产依赖 `installation` 作用域内的实验包 `@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp`（及按需挂载的 `@deepseek-ai/dsh-experimental-browser-use-*`），在 `- insert:` 的 `name` 字段直接写入其构建产物 `lib/index.js` 的绝对文件路径，并配置 `config: { command: '/usr/local/bin/cua-driver' }`。当 `cua.disabled === true || cua.mode === 'disabled'` 时跳过注入上述组件，并在 `tools.denyMcp` 追加 `{ server: 'cua-driver-mcp' }` 双重封锁。
- **插件管理器 HMAC 策略同步与 CLI 旁路防护**：随 `@dsmatrix/runner` 构建产物打包 `pro-plugin-manager-guard.cjs`，成对生成并向子进程导出 `DSH_PRO_PLUGIN_MANAGER_GUARD`、`DSH_DESKTOP_PLUGIN_POLICY` 与 `DSH_DESKTOP_PLUGIN_POLICY_KEY`（消除非 Electron 环境因缺失 `process.resourcesPath` 回退至 `{ available: false }` 全只读锁定的问题），使补丁 `02-plugin-manager-and-recovery-enterprise-guard.patch` 在 `desktop`、`headless`、`web` 三种 Profile 下均执行 HMAC 验签锁定；同时在受管容器与 Web 模式下通过命令护栏与 Profile 目录写权限限制 `tool-bash` 直接调用 `dsh plugin` CLI 修改配置。

#### 2. `@dsmatrix/runner`（`packages/runner`）

薄引导宿主承担四项职责：

1. **节点注册、轮询与无密钥环凭据密封**：
   - 共享无头 Worker 凭 `runner_tokens` 一次性令牌调用 `/v1/runner/register` 登记节点 Ed25519 公钥并获取 `runner_id`；通过携带 Ed25519 请求证明的 `/v1/runner/poll` 维持心跳并按节点并发槽位（`DSMATRIX_RUNNER_CONCURRENCY`，默认 `1`）领取 `TaskRun`。轮询响应返回已按任务范围交集裁剪的签名 `DesiredState`（默认启用 `skillBlobs: true`，由 Runner 凭本次运行级 `sk-dsmatrix-*` 密钥按白名单拉取 `/v1/skills/bundles/:sha256` 并复用容器级只读 CAS 缓存目录 `<runnerCacheRoot>/skill-bundles/`；`skillBlobs: false` 内联回退路径限制单次响应 Skill 总体积上限 `4 MiB`）、短期运行级 `sk-dsmatrix-*` 网关密钥与可选 `kb_run_tokens`。
   - 单用户 `web` 与虚拟桌面节点登记于 `devices` 表（`device_kind = 'web_cli' | 'web_managed' | 'computer_node'`）。
   - 无图形密钥环 Linux 环境遵循 [ADR-0003](../adr/0003-signatures-and-device-proof.md) fail-closed 原则：容器从挂载 Secret 或环境变量读取 32 字节主密钥，以 AES-256-GCM 密封持久化长期节点私钥；运行级短期凭据仅写入单次运行的 `0o700` 瞬态目录并在运行结束后擦除；Linux 自托管 CLI 支持 `systemd-creds`、`libsecret` 或显式环境变量主密钥。
2. **父进程本地控制桥（Local Control Bridge）**：
   - `@dsmatrix/runner` 与 Electron 主进程共用同一本地控制桥协议，仅监听 `127.0.0.1` 随机端口或权限 `0o600` 的 Unix Domain Socket；注入子进程的控制桥环境变量统一命名为 `DSH_PRO_CONTROL_BRIDGE_SOCKET` 与 `DSH_PRO_CONTROL_BRIDGE_TOKEN`（命中补丁 `01` 在 `@deepseek-ai/dsh-subprocess` 中对 `DSH_*` 及 `/KEY|PASSWORD|SECRET|TOKEN/i` 的自动清洗规则，防止凭据泄漏至 `tool-bash` 或第三方 `stdio` MCP 子进程）。
   - 集中代理 `dsmatrix-workbench` 与 `@dsmatrix/plugin-enterprise-host` 的全部控制面请求，统一执行 Ed25519 设备证明签名、串行 OAuth `refresh_token` 轮换（消除父子进程并发刷新触发 `session.refresh_reused` 熔断）、订阅变更即时对账、向 `dsh web` 子进程下推会话实时吊销通知，并在 `device_kind === 'web_managed'` 下于执行点拒绝切换个人模式与离开组织请求。
3. **共享 Runner 单次运行全目录物理隔离**：
   - 每次无头 `TaskRun` 创建独立运行根目录 `<runnerRunRoot>/<runId>/`（权限 `0o700`），内部划分为 `<runnerRunRoot>/<runId>/dsh-home`（设为子进程 `DSH_HOME`）、`<runnerRunRoot>/<runId>/client-home`（作为 `reconcile` 的 `clientHome` 存储单次护栏状态与本地审计）与同级 `<runnerRunRoot>/<runId>/work`（设为子进程 `cwd`，位于 `DSH_HOME` 之外以满足知识库与交付物路径围栏）。
   - 预置基础插件通过容器内只读缓存层符号链接初始化至瞬态 `dsh-home/profiles/headless/node_modules`，经 `@dsmatrix/runtime-reconciler` 写入本次运行的签名 `DesiredState` 与短期凭据；任务结束且遥测队列排空后，先通过 `lstat` 识别并 `unlink` 解除符号链接，再递归删除整个 `<runnerRunRoot>/<runId>/`。
4. **`dsh` 子进程监护、标准输入协议与正交退出判定**：
   - 统一向子进程注入 `DSH_TELEMETRY_DISABLED=1`（确保上游启动器顶层遥测开关关闭），并复用 `host-output-redactor` 对子进程 `stdout` / `stderr` 诊断日志流执行凭据脱敏。
   - 无头模式启动命令：`dsh --profile headless --patch <locked-overlay.yml> --json --permission-mode <mode> --approval-policy <never|ask> -`（Launcher 参数 `--profile` 与 `--patch` 置于最前；首次运行省略 `--session-id`；阶段一固定 `--approval-policy never`，阶段三启用远程审批的任务传 `--approval-policy ask`）；子进程启动后向 `stdin` 写入非空 UTF-8 Prompt 并立即调用 `stdin.end()` 发送 EOF，解析 `stdout` 首帧 JSON 事件：当 `event.type === 'session'` 时提取 `event.sessionId` 写入 `dsh_session_id`；当 `event.type === 'error'` 时提取 `event.message` 记入 `error_summary` 并终止运行。
   - 托管 Web 模式启动命令：`dsh --profile web --patch <locked-overlay.yml> --host <container-ip> --port 3080 --no-open --trusted-host <external-authority> --public-url <external-origin>/app/<workspaceId>/`（`--trusted-host` 严格传入不含协议头与路径的小写 `host` 或 `host:port`）。
   - 上游 `dsh` 捕获 `SIGTERM` 后会在 `PROCESS_SHUTDOWN_TIMEOUT_MS`（5 秒）内优雅排空 Fiber 并以退出码 `0` 退出；`@dsmatrix/runner` 将 `exitCode`、`signal`、`timedOut`、`cancelled` 作为正交独立字段上报服务端，当因超时发送 `SIGTERM`（5 秒未退出升级 `SIGKILL`）时，即使 `exitCode === 0` 仍依据 `timedOut === true` 裁定终态为 `'timed_out'`。

#### 3. `src/workbench-plugin`（`dsmatrix-workbench`，双端工作台与端侧安全护栏）

保持现有 `src/workbench-plugin` 位置与单一双端入口结构，与 [security-guardrails-design.md](security-guardrails-design.md) 共用同一打包链路（`scripts/build-workbench-plugin.mjs`）：

- **Host 侧**：通过 `ctx.typert.register` 注册按领域拆分的 `dsmatrixWorkbench` 远程服务；所有面向企业服务端的查询、资源订阅切换、Skill 投稿、个人偏好读写、轻量会话目录同步、个人远程任务派发与待办审批提交统一经父进程本地控制桥转发；同时挂载 `policy-plugin` 配置编辑器守卫与 `host/security/` 软护栏流水线（唯一负责端侧安全规则在 `tools/pre-execute`、`ctx.tools.guard` 与 `tools/post-execute` 的判定）。
- **Client 侧**：在 `scripts/build-workbench-plugin.mjs` 生成的 `dsh.client.inject` 中补齐 `@deepseek-ai/dsh-api-gateway` 与 `@deepseek-ai/dsh-api-remotes`，客户端入口声明 `inject = ['slots', 'locale', 'layout', 'remote']`，移除非 Electron 环境提前退出的限制，通过 `ctx.remote.$mount` 在桌面客户端与 `dsh --profile web` 浏览器端渲染一致的「企业工作台」（扩展「执行与审批」视图，支持查看名下执行节点、发起远程任务、处理带截图的审批/接管卡片及查阅安全护栏拦截摘要，全部请求路径保持无前导 `'/'` 的相对 URL 以兼容子路径反代）；桌面应用自更新、离线运行时包导入、系统托盘、主进程网络代理、旧版桌面数据导入与本地诊断包导出仅在检测到 `window.desktop` 对应能力时渲染；在 `device_kind === 'web_managed'` 的中心化托管容器中隐藏并禁用切换个人模式与解绑组织入口。

#### 4. `@dsmatrix/plugin-enterprise-host`（`packages/enterprise-host-plugin`，统一纯 Host 运行时管控插件）

零 Client 产物、零 `@deepseek-ai/*` 与 `zod` 静态导入，按配置项 `config.{ auth, telemetry, scheduleSync, remoteApproval }` 模块化装配：

1. **`auth` 子模块（Web 认证与实时吊销）**：
   - 通过 `ctx.inject(['webServer'], ...)` 挂载 `'webserver/request'` 瀑布：在管理服务端反向代理注入短期 HMAC 请求头票据（`X-DSMatrix-Ticket`，核验 `tenant_id`、`user_id`、`workspace_id`、`session_id` 与有效期）模式下，通过 `res.setHeader('Set-Cookie', ...)` 签发 `HttpOnly`、`SameSite=Lax`（HTTPS 下含 `Secure`）会话 Cookie 后调用 `await next()` 交由 `frontend-static` 渲染首页；在 URL 票据或步骤 2.1 Linux CLI OAuth/设备码回调模式下，签发 `Set-Cookie` 的同时直接返回 `303 See Other`（`Location: ./`）。
   - 在 `ctx.connection.authentication.register` 的严格同步 `authenticate(request)` 中执行纯内存 HMAC 验签与吊销表核对（同时支持校验 `request.headers.cookie` 及首跳同次请求的 `request.headers['x-dsmatrix-ticket']`，适配 `WebServer.handle` 首跳对 `'/'` 的 `auth: 'required'` 校验）；按 `session_id` 缓存并复用同一个 `PeerScope` 实例（调用 `ctx.connection.createPeer({ principal: { kind: 'owner' } })` 创建以保留远程交互权限），仅在该 `PeerScope` 首次创建时以稳定 `login.id` 调用一次 `ctx.deviceHub.bindLogin(peer, login)`（避免重复绑定不同 ID 触发 `DEVICE_HUB_DUPLICATE` `503`）。
   - 监听本地控制桥下推的会话吊销事件（用户登出、密码重置、空闲超时或账号停用），立即将该 `session_id` 记入内存吊销集并调用 `await peer.dispose()` 向关联的 `/api/remote.mux` WebSocket 发送 `1001` 关闭帧及中止 `peer.signal`；步骤 2.1 CLI 直连模式下同步监听 `'webserver/upgrade'` 跟踪底层 `Duplex` Socket 并在 `dispose` 3 秒后强制 `socket.destroy()`。
2. **`telemetry` 子模块（运行事件采集与交付物上传）**：
   - 仅订阅已提交的会话与错误事件（`session/created`、`session/event`、`session/flush`、`session/disposed`、`agent/error`），过滤 `agent/assistant-stream` 流式 Token 增量帧，控制事件吞吐与存储体积。
   - 因 `DSH_TELEMETRY_DISABLED=1` 关闭了内置 `session-telemetry-otel`，子模块自行构造遥测记录并同步调用 `ctx.waterfall('session-telemetry/record', ...)` 叠加 `@dsmatrix/security-policy` DLP 规则脱敏（瀑布异常时 fail-closed 丢弃单条记录，保持 Agent 主循环连续运行）。
   - 为 `channel = 'ledger'` 记录从 `session.header.version` 读取 `format_version`，并填入从 `0` 起算的上游 `event.seq`（服务端入库校验允许 `ledger` 通道 `seq >= 0`）；为 `channel = 'ops'` 记录（`agent/error`、`ctx.tools.guard` 拒绝计数、本地 `stdio` MCP 调用计数）固定 `format_version = 0` 并在进程内分配单调递增正整数 `seq`（`seq >= 1`），确保全部上报记录具备非空无冲突幂等键。
   - 采用 `<dshHome>/.dsmatrix-telemetry-spool/` 本地追加文件队列缓存批次，在 `session/flush` 与 Fiber `dispose` 阶段执行有界排空与退避重传，凭当前 `lease_token` 上报 `/v1/runner/runs/:id/events`。
   - 在 `ctx.on('session/event', (session, event) => ...)` 中匹配 `event.type === 'deliverables/presented'`（由 `@deepseek-ai/dsh-tool-present` 通过 `session.append` 写入），提取 `event.data.files[].path` 宿主机路径，经 `realpathSync` 围栏（限定在本次工作目录或 `office-kit/outputs` 内且排除敏感凭据文件）校验后流式上传至服务端 `artifact_blobs`。
3. **`scheduleSync` 子模块（个人定时任务同步）**：
   - 监听无参数 `'schedule/changed'` 事件，调用 `ctx.schedule.catalog()` 采集全部 7 类规则（`'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron' | 'rrule'`）及 `lastDelivery` 回执。
   - 严格映射上游 `ScheduleCatalogEntry` 字段：提取 `entry.status`（`'active' | 'paused' | 'ended'`）与 RFC 3339 时间字符串 `entry.scheduledAt`；仅当 `entry.status === 'active'` 时设置 `enabled = 1` 并将 `Date.parse(entry.scheduledAt)` 写入 `next_run_at`，当 `entry.status !== 'active'` 时设置 `enabled = 0` 与 `next_run_at = NULL`（防止管理服务端对已暂停或已结束任务重复唤醒休眠容器）；对含顶层 `timeZone` 的 `'daily' | 'weekly' | 'cron'` 直接映射时区，对 `'rrule'` 提取 `TZID`（缺失回退 `'UTC'`），对 `'after' | 'at' | 'every'` 填充 `'UTC'` 以满足 `time_zone TEXT NOT NULL`；各规则异构参数统一序列化存入 `schedule_expr` JSON 文本列，且同步请求强制携带非空 `source_device_id` 与 `external_schedule_id`。
   - 响应管理台紧急停用指令时，调用 `ctx.schedule.edit({ id, action: 'update', patch: { active: false } })`，使用 `try / catch` 捕获 `ScheduleInputError` 异常并检查返回联合对象是否包含 `code` 字段（`'schedule_not_found' | 'schedule_conflict'`），将真实结果回写审计。
4. **`remoteApproval` 子模块（主动前置审批、双瀑布接管与验证码人工接管）**：
   - **单一职责前置拦截（`tools/pre-execute` 瀑布）**：与 `src/workbench-plugin` 分工协同——常规安全护栏 `effect: 'prompt'` 规则继续由 `workbench-plugin` 唯一判定并返回 `{ kind: 'ask' }`；`remoteApproval` 在 `tools/pre-execute` 中仅针对上游默认未触发审批的 `cua.mode === 'approval-required'` 下 `mcp__cua-driver-mcp__*` 调用及任务级额外必审业务 MCP 返回 `{ kind: 'ask', reason, displayReason }`，统一交由上游 `ToolExecutionPipeline.serviceAsk` 记录 `approval/asked` 会话日志并派发至 `'approval/request'` 瀑布，消除双重审批拦截。
   - **双瀑布远程挂起（`'approval/request'` 与 `'user-questions/request'`）**：结合同 `callId` 脱敏参数与当前桌面窗口截图（上传至 `artifact_blobs`），创建 `approval_requests` 记录并长轮询等待决策。`'approval/request'` 完整对齐上游 4 项 `ApprovalOutcome`：批准返回 `'allowed-once'`，拒绝返回 `'rejected'`，`req.signal` 中止返回 `'cancelled'`，超时或失联 fail-closed 返回 `'unavailable'`；`'user-questions/request'` 区分两类上游调用：对无 `request.wait` 的 Windows/macOS 原生 CUA 应用授权（`question.intent?.kind === 'approval'`），超时抛出携带 `{ name: 'UserQuestionError', code: 'ASK_TIMED_OUT' }` 的 `Error` 对象使上游按单次超时拒绝处理；对带 `request.wait` 的交互式 `ask_user_question`（上游 `askTimed` 在前台短窗口到期后返回 `{ pending: true, callId }` 转入 `continued` 挂起态），迟到抵达的工作台或企业 IM 回答调用 `ctx.userQuestions.answer(agent, request.wait.callId, answer)` 注入会话。
   - **登录与验证码强制接管（`request_human_takeover`）**：注册显式工具 `request_human_takeover`，遵循提示词内聚规范将触发场景、参数定义与返回契约写进工具自身的 `description` 与 JSON Schema，并通过 `ctx.systemPrompt.context` 注入精简跨工具安全指令（覆盖原生 `computer-use.md` 的验证码默认描述并约束 Linux `cua-driver-mcp`）：遇到账号登录、扫码、双因素认证或任何图形/滑块/点选验证码时，必须调用 `request_human_takeover` 挂起任务至 `awaiting_takeover`，禁止模型自行识别或点击验证码。

---

## 3. 核心业务治理与运行机制

### 3.1 服务账号全链路隔离、身份头适配与三员分立权限

1. **账号模型约束**：`users` 表新增 `account_kind`（`'human' | 'service'`）与 `owner_user_id`。创建与更新 `account_kind = 'service'` 账号时在存储层硬编码约束：`email = NULL`、`password_hash = NULL`、`source = NULL`、`external_id = NULL`、`role = 'member'`、`can_create_kb_space = 0`，禁止交互式登录与管理台提权；必须绑定活跃自然人责任人（`owner_user_id`），支持关联归属 `department_id` 与自定义 `user_attributes`（如系统编码、成本中心）。
2. **既有查询与写入隔离清单**：
   - **过滤 `account_kind = 'human'` 的路径**：
     - OIDC、IM SSO 与账号密码登录（`resolvePerson`、`store.userByAttribute` 的 `OIDC_MATCH_ATTRIBUTE` 属性匹配、`passwordLogin`，防止服务账号属性干扰自然人登录或触发越权绑定）；
     - 通讯录目录同步的本地账号接管、最后一名管理员保护与开启三员分立角色统计；
     - 管理员应急恢复 CLI（`recover-admin`）；
     - `store.users()`、`store.usersPaged()`、`store.attributeKeys()` 默认查询（提供显式选项查询 `'service'` 或 `'all'`）以及管理台 `/admin/api/users/*` 列表、CSV 导入导出与单用户写接口（`PATCH /admin/api/users/:id`、改密、删密、解锁接口统一前置校验 `account_kind === 'human'`，违者返回 `400 service_account_operation_forbidden`）；
     - 概览侧栏在职成员数（`counts.members`）与知识空间自然人触达人数（`reachCount`）；
     - 默认员工配额规则回退与预警榜单（`metering.quotasFor` 在 `account_kind === 'service'` 时跳过 `scope_type = 'member_default'`；`metering.overview` 统计 `member_default` 达 80% 预警用户名单时关联 `users` 过滤 `account_kind = 'human'`）；
     - 全员市场资源与知识空间隐式继承（`market.forPerson` 与 `mcp-proxy.ts` 的 `personCanUseMcp` 对服务账号跳过 `distribution = 'everyone'` 的 MCP 与 Skill，同时保留组织级 `tools.deny`、`plugins.blocked`、托管插件 `registryUrl` 与租户安全基线；`knowledgeStore.resolveSpaceMemberRoles` 对服务账号跳过 `target_type IN ('tenant', 'department')` 的隐式空间继承，仅接受显式 `target_type = 'user'` 空间授权，`listSpaceMembers` 与客户端文件夹共享选人仅展示自然人，管理台 `/admin/api/kb/org-picker` 独立分组展示服务账号）。
   - **保留全表 ID 反查的路径**：`store.user(id)` 与 `store.usersByIds(ids)` 维持返回全量账号（携带 `account_kind` 与 `owner_user_id`），确保目录反查、审计导出、用量 CSV 导出、场景包绑定回显及 `/v1/market/:token/*` 托管插件 `.tgz` 拉取正常运作。
   - **部门删除级联告警**：通讯录同步或手动删除部门将 `users.department_id` 置为 `NULL` 时，若影响 `account_kind = 'service'` 或关联私有 `runners.department_id`，写入审计告警并在管理台提示部门绑定失效，避免私有 Runner 任务静默滞留。
3. **代理 MCP 身份头（`identityHeaders`）显式契约**：在 `apps/server/src/attributes.ts` 的 `USER_FIELDS` 与 `IdentityHeaderContext` 新增 `{{ user.account_kind }}` 与 `{{ user.owner_id }}` 变量支持（禁止将 `{{ user.email }}` 隐式回退至自定义属性）；当管理台将包含 `required: true` 且引用 `{{ user.email }}` 的代理 MCP 绑定至服务账号场景包（或将含此类 MCP 的场景包绑定给服务账号）时，保存校验阶段直接阻断并提示管理员将身份头模板调整为 `{{ user.attr.<key> }}`、`{{ user.id }}` 或 `{{ user.owner_id }}`，避免运行期触发 HTTP `403` JSON-RPC 错误 `identity_attribute_missing`。
4. **三员分立（`three_admin_mode`）权限映射与责任人离职级联**：
   - 对齐 `apps/server/src/app.ts` 的 `AdminCapabilities`：
     - **系统管理员（`canManageSystem`）**：管理服务账号创建/移交、Runner 节点与注册令牌、组织级 `scheduled_jobs` 配置、托管 Web 工作区运维与常规运行触发；
     - **安全管理员（`canManageSecurity`）**：配置任务安全档位基线、高危工具审批策略、紧急吊销异常 Runner 节点、强制中止违规 `TaskRun`，并在安全中心（校验 `canManageSecurity || canViewAudit`）查阅高危运行、越界拦截与接管安全告警；
     - **成员个人任务与企业服务账号任务隐私边界**：管理台 `/admin/api/approvals` 列表、详情及 `counts.pendingApprovals` 仅展示所属主体为 `account_kind = 'service'` 的自动化审批单、本人作为审批人的请求，以及成员离职后 `approver_user_id IS NULL` 的公共待审池；在职员工个人任务（`account_kind = 'human'`）审批单对其他管理员隐藏且不可代审，员工离职后转入公共待审池的审批单仅允许 `canManageSystem` 管理员执行 `cancel`/`deny`（禁止代签 `approve`/`resume`/`answer`），个人桌面截屏与个人虚拟桌面 noVNC 对其他管理员始终拒绝。管理台 `/admin/api/runs` 与 `/admin/api/runs/:id` 对员工个人任务仅返回治理元数据（状态、耗时、Token、拦截数与强停控制），隐藏 `prompt`、`error_summary`、`events` 与 `artifacts` 明细；`GET /v1/artifacts/:id` 仅放行个人任务所属成员本人或服务账号任务管理员（`secadmin` 仍受隔离）；`/admin/api/schedules` 对 `source_kind = 'personal_synced'` 隐藏 `prompt` 正文并返回 `promptPrivate: true`。
     - **审计专用权限边界**：全量哈希链审计查询与审计包导出限定于 `canViewAudit`，`auditor` 角色禁止创建/触发任务、提交审批决策或接入实时 noVNC 控制台。
   - 自然人责任人停用（在共用 `offboard(userId)` 中统一覆盖管理台手动停用与通讯录同步 `onDisabled` 两条入口）前若未预先移交名下服务账号，服务端自动暂停关联服务账号与本人名下的全部 `scheduled_jobs`（`enabled = 0`），立即吊销其在途 `TaskRun` 的运行级密钥，将待决 `approval_requests.approver_user_id` 置为 `NULL` 转入 `canManageSystem` 管理员公共待审池，并记录高危安全告警事件。

### 3.2 部门隔离 Runner 池、双层交集权限收窄与网关双分支鉴权

1. **部门级作用域与标签匹配**：
   - `runners` 与 `runner_tokens` 支持可选 `department_id`：`department_id IS NULL` 代表租户级公共执行池；`department_id IS NOT NULL` 代表部门私有执行池（如财务内网服务器），服务端调度 `/v1/runner/poll` 时强制校验待领任务的执行账号 `department_id` 归属该 Runner 所在部门（或其子部门），防止其他部门通过填写相同 `runner_labels` 将代码调度至私有内网主机执行。
2. **双层交集最小权限收窄与网关运行级密钥鉴权**：
   - `scheduled_jobs` 与 `task_runs` 支持声明任务范围收窄字段（`allowed_models_json`、`default_model`、`allowed_mcp_ids_json` 默认 `'[]'`、`allowed_skill_ids_json`、`allowed_kb_space_ids_json` 默认 `'[]'`、`security_profile` 默认 `'strict'`），以执行账号有效场景包权限与全局禁用策略为上限，严格取交集收窄：
     - **执行面无副作用合成（`composeForRun`）**：`/v1/runner/poll` 调用独立于设备缓存的 `composeForRun(...)`，按交集裁剪 `models`、`mcp`（含代理型与 `stdio` MCP）、`skills` 与 `knowledge.spaces`，将任务级 `security_profile` 与账号级 `securityProfile` 按 `strict > standard > relaxed` 单调取最严档位合并，覆盖网关凭据与可选 `DSMATRIX_KB_TOKEN` 并剔除 `PREVIEW_KEY` 占位符与 `DSMATRIX_SKILL_TOKEN`；有效模型交集为空时 fail-closed 拒绝派发并标记 `failed`；有效知识空间交集为空时省略 `state.knowledge` 且不签发知识库令牌；Skill 默认输出 `bundle` 摘要供 Runner 凭运行级密钥按白名单拉取 `/v1/skills/bundles/:sha256` 并复用容器只读 CAS 缓存（`skillBlobs: false` 内联回退上限 `4 MiB`）。
     - **控制面模型与 MCP 网关双分支鉴权**：扩展 `apps/server/src/proxy.ts` 的 `authenticateDeviceKeyDetailed`（同步覆盖 `mcp-proxy.ts`）：
       - 分支一（`k.device_id IS NOT NULL AND k.run_id IS NULL`）：执行既有活跃设备与 `verifyAndTouchDeviceSession` 校验；
       - 分支二（`k.run_id IS NOT NULL`）：关联 `task_runs` 校验运行处于活跃租约期（`status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover') AND lease_expires_at > $now`，若绑定特定 `device_id` 同步校验设备活跃），免除客户端 `sessions` 表空闲检查；在 `GET /llm/v1/models`、`POST /llm/v1/*` 与 `mcp-proxy.ts` `authorize()` 中读取固化在 `proxy_keys` 上的 `allowed_models_json` 与 `allowed_mcp_ids_json` 执行前置硬校验（越界请求直接返回 `400 model_not_allowed` / `403 mcp_not_allowed` 并记入带 `run_id` 的审计与拒绝账本；配额超限命中 `action = 'fallback'` 时，若降级目标模型未包含在 `allowed_models_json` 内，严格按 `429 quota_exceeded` 阻断）；进入 `gateway-dlp.ts` 扫描时对无 `device_id` 的运行使用 `'run:' + runId` 作为滑窗审计去重键并在审计 `detail` 记入 `runId`。LiteLLM 模式下重构 `GatewayAdapter.issue` 支持 `{ deviceId?: string; runId?: string }` 传入裁剪后模型白名单，并将加密后的虚拟密钥原文存入 `task_runs.gateway_key_sealed`。
     - **控制面知识库 `/v1/knowledge/*` 运行级空间围栏**：`authenticateKnowledgeToken` 识别运行级知识库令牌（`kb_run_tokens`，采用 `kb-dsmatrix-run-` 子前缀）时跳过 `devices` 与 `sessions` 检查，联表校验活跃 `task_runs` 租约与令牌有效期，返回 `allowedSpaceIds: ReadonlySet<string>` 贯穿注入全部 `/v1/knowledge/*` 检索（`/v1/knowledge/search`）、空间目录及 CAS Blob 下载（`/v1/knowledge/blobs/:sha256` 的 `canReadBlob`）执行空间交集硬校验，并对运行级令牌默认拒绝投稿、空间订阅修改与删除写接口。
   - **短期凭据吊销与精确归因**：任务结束、取消、租约超时回收或责任人 `offboard` 时，立即删除对应运行级 `proxy_keys` 与 `kb_run_tokens`，若存在 `task_runs.gateway_key_sealed` 则解封调用 `gateway.revoke(...)` 销毁 LiteLLM 虚拟密钥；`gateway_requests` 与 `mcp_requests` 按 `run_id` 实时归集 Token、费用与代理 MCP 调用数，任务收尾排空 `metering.flush()` 后汇总写入 `task_runs`。
3. **带引用保护的独立产物 CAS 池（`artifact_blobs`）与知识库归档**：
   - 运行交付物与审批截图独立存储于 `artifact_blobs` 表及 `DSMATRIX_ARTIFACTS_DIR`（默认 `/data/artifact-blobs`，同步写入 `config.ts`、`apps/server/Dockerfile`、`deploy/docker-compose.yml`、`deploy/offline/compose.yaml`、`deploy/.env.example` 及 `retention.ts` 的 `tempDirs` 列表），与企业知识库 `kb_blobs` 物理隔离，包含非空相对存储键 `storage_key` 与 `last_referenced_at` 时间戳列。重复上传已有 SHA-256 产物时刷新 `last_referenced_at`；`apps/server/src/retention.ts` 按 `DSMATRIX_RUN_RETENTION_DAYS`（默认 `90` 天）分批清理过期 `task_runs`、`task_run_events`、`task_run_artifacts` 及超过 1 小时未被引用的孤儿 `artifact_blobs`，消除并发上传与后台 GC 的竞态误删。
   - 任务配置 `archive_kb_space_id` 与 `archive_kb_prefix` 时，保存阶段校验配置人对目标前缀具备 `maintain` 权限；任务成功准备写入知识空间前，服务端二次复核执行账号（或当前有效责任人）对目标空间及前缀仍具备 `maintain` 权限（权限已收回时跳过归档并记录任务告警事件），通过复核后按 `<archive_kb_prefix>/<YYYY-MM-DD>/<run_id>/<rel_path>` 写入知识空间避免重名覆盖。
4. **副作用重试边界与告警策略**：无头任务默认 `max_attempts = 1`（防止执行非幂等外部操作的任务在节点闪断后静默重跑产生重复副作用；管理员仅对纯只读或幂等任务显式配置 `max_attempts > 1`）。IM 告警默认 `on_failure`，可选 `always`。

### 3.3 Web 工作台演进、容器双层零信任网络与 `/app/:workspaceId/*` 反向代理规范

- **步骤 2.1（Linux 无桌面服务端 CLI）**：提供 Linux 版 `dsmatrix` CLI，支持 `dsmatrix login`（设备码授权 `/v1/auth/device-code`）与 `dsmatrix web`（拉起受 `@dsmatrix/runtime-reconciler`、`src/workbench-plugin` 与 `@dsmatrix/plugin-enterprise-host` 托管的 `dsh --profile web`）。
- **步骤 2.2（中心化按需容器托管网关）**：
  - **编排特权分离、OCI Runtime 与硬资源配额**：`apps/server` 通过内部鉴权接口调用独立最小权限编排服务 `packages/orchestrator`（或 Kubernetes API）管理单用户容器；支持 `DSMATRIX_CONTAINER_RUNTIME`（默认 `runc`，共享宿主机生产环境推荐 `runsc` 即 `gVisor`）；强制施加单容器资源上限（默认 `cpus = 2`、`memory = 2 GiB`、`pids_limit = 256`、持久卷 `disk_quota_bytes = 2–5 GiB`）及宿主机最大活跃容器数并发上限（超限时排队提示）。
  - **双层隔离网络与双向连通拓扑**：
    1. **控制后端私网（`dsmatrix-backend-net`）**：在 Docker Compose 中声明 `internal: true`，仅挂载 `server`、`postgres` 与 `litellm`，从网络拓扑上隔绝任何执行容器接触 `postgres:5432` 与 `litellm:4000`；
    2. **受限执行网络（`dsmatrix-exec-net`）**：所有由 `packages/orchestrator` 拉起的 Web 容器、虚拟桌面容器以及 `dsmatrix-runner` 接入设置 `com.docker.network.bridge.enable_icc: "false"` 的专用网桥（禁止多员工容器间东西向互访，并由宿主机防火墙阻断 `169.254.0.0/16` 云元数据地址与 `orchestrator` 管理端口）。为规避 Linux Docker 同网桥 `enable_icc: "false"` 对容器化 `server` 与执行容器直连的双向阻断：执行容器出站统一经宿主机网关（`host-gateway`）或外部反向代理域名访问 `server` 公开网关端口；单用户 Web / 虚拟桌面容器的入站 `3080`（及按需接管端口）由 `packages/orchestrator` 动态映射至宿主机受控内部网关临时端口，供 `server` 经 `host-gateway:<mapped-port>` 反代回源（Kubernetes 部署下通过 `NetworkPolicy` 默认拒绝 Pod 间东西向互访，仅精确放行 `server` Pod 对工作区 Pod 的入站反代及工作区对 `server` 与企业白名单外网的出站连接）。
  - **静默 Scale-to-Zero 与多源事件唤醒**：实例连续空闲超期且无在途任务时停止容器保留持久卷（状态置为 `sleeping`）。管理服务端在 `db.withLeaderLock` 保护下的统一调度器扫描 `scheduled_jobs` 中关联 `sleeping` 工作区且 `source_kind = 'personal_synced'`、`enabled = 1`、距 `next_run_at` 30–60 秒内的活跃个人定时任务，以及控制面收到的外部企业 IM 投递事件与远程派单，主动调用 `packages/orchestrator` 唤醒容器完成执行。
  - **`/app/:workspaceId/*` 反向代理与 `upgrade` 隧道 8 项硬性规则**（在 `apps/server/src/app.ts` 顶层请求入口按前缀拦截，并在 HTTP `Server` 实例新增 `server.on('upgrade', ...)` 处理 WebSocket 双向 `Duplex` 字节流桥接）：
    1. 转发至容器前剥离 `/app/:workspaceId` 前缀，容器仅接收 `/`、`/api`、`/api/remote.mux`、`/plugins` 等根路径；
    2. 浏览器访问无末尾斜杠的 `/app/:workspaceId` 时返回 `308` 重定向至 `/app/:workspaceId/`，保证前端 `<base href="./">` 文档相对 URL 解析正确；
    3. 原样透传浏览器 `Host` 头并注入短期 HMAC `X-DSMatrix-Ticket` 身份头，容器启动显式携带 `--trusted-host <external-authority>`（严格传入规范化小写 `host` 或 `host:port`）；
    4. 容器启动显式携带 `--no-open` 与 `--public-url <external-origin>/app/<workspaceId>/`，关闭容器内浏览器唤起并修正 `DSH_WEB_URL`；
    5. 在 `server.on('upgrade', ...)` 中对剥离前缀后的 `/api/remote.mux`（以及阶段三 `/v1/computer-nodes/:id/vnc`）校验控制面会话后建立 TCP `Duplex` 升级隧道并登记至活跃连接表；
    6. 将容器响应中 `Set-Cookie` 的 `Path=/` 重写为 `Path=/app/:workspaceId/`（HTTPS 入口同步强制附加 `Secure`），隔离同域多用户 Cookie；
    7. 容器内 `dsh --profile web` 绑定容器网卡具体 IP 字面量（上游 `WebServer` 强制 `isIP(host) !== 0` 且拒绝通配地址 `0.0.0.0` 与 `::`）；
    8. **唤醒过渡页与实时会话吊销联动**：当目标工作区处于 `'sleeping'` 或 `'starting'` 状态时，反向代理触发唤醒并对页面导航请求返回遵循 `--dsw-*` 语义令牌与 `style-src 'self'` CSP 的双语唤醒进度页（就绪后自动刷新进入工作台），消除冷启动期间的 `502` 报错；当用户在控制面登出、会话空闲过期或被停用时，服务端立即销毁该会话关联的反向代理 `upgrade` `Duplex` 流并经控制桥通知容器调用 `peer.dispose()`。

### 3.4 跨端共用数据、轻量会话目录与企业 IM 统一入口

1. **配置与偏好实时同步**：企业下发场景包、安全策略与成员个人偏好（`skill_subscriptions`、`mcp_subscriptions`、`kb_subscriptions` 及新增 `user_preferences`）在桌面客户端与 Web 工作台间实时收敛。
2. **文件层知识空间共享**：跨端输入资料与交付产物通过 `@dsmatrix/plugin-knowledge` 企业知识空间共享分发。
3. **轻量会话目录与跨端远程派单闭环**：
   - 桌面端与托管 Web 容器通过 `src/workbench-plugin` 将本地会话的轻量元数据（会话标题、所属设备/工作区 ID、工作目录名称、最近活跃时间，不含完整对话正文）增量同步至服务端 `session_catalog`。
   - 成员在 Web 工作台或桌面工作台均可浏览名下全端会话概览与在线执行节点（`web_managed`、`computer_node`、开启远程接收的在线 `desktop`），支持通过成员侧 `/v1/runs` 接口向指定节点派发新任务或延续指定节点上的既有会话，并在工作台实时查阅 `task_run_events` 进度、下载 `task_run_artifacts` 交付物。
4. **企业 IM 统一回调路由**：企业飞书、钉钉、企业微信机器人的事件回调统一指向 `apps/server`（`/v1/im/:provider/webhook`），由控制面完成签名核验与消息解密，依据 `im_channel_bindings` 将员工私聊或授权群组指令路由至该成员的托管 Web 工作区、绑定的 `computer_node`（闲置办公电脑数字员工场景）或授权服务账号任务队列；若目标容器处于 `sleeping` 态则自动唤醒，执行过程中的审批卡片与最终结果经控制面企业 IM 凭据异步回推。

### 3.5 自主电脑节点双形态与人工审批接管闭环

1. **云端 Linux 虚拟桌面容器（`deploy/Dockerfile.virtual-desktop`）**：基于 `Dockerfile.runner` 构建，运行 `dsh --profile web`（单实例默认配额 `2 vCPU / 4 GiB RAM`，生产环境推荐 `DSMATRIX_CONTAINER_RUNTIME=runsc`），内置 Ubuntu、Xvfb、轻量窗口管理器、持久化 Chromium Profile、LibreOffice、`poppler-utils`、中文字体、锁定 `Python 3.12` 与 Node 办公环境、多阶段固定源码 Tag 与 SHA-256 校验编译安装的 `/usr/local/bin/cua-driver` 原生二进制（构建期与启动期执行 `cua-driver --version` 校验）、`@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp` 以及仅绑定 `127.0.0.1` 的 X11VNC/websockify。
2. **存量 Windows/macOS 主机接入**：在企业闲置物理机或已有云桌面上安装 DSMatrix 桌面客户端（`profiles/desktop`）并开启「专职执行节点模式」（登记或更新 `device_kind = 'computer_node'`），复用宿主原有内网网络与软件环境调用上游 `cua-windows` / `cua-macos`。若在员工日常办公电脑接收本人跨端远程指令，强制锁定 `cua.mode = 'approval-required'`、开启上游 `cua-animations` 受控窗口高亮边框，并支持本地全局热键一键终止执行。
3. **GUI 串行互斥与限时鉴权 noVNC 接管**：
   - 单个图形桌面节点同一时刻仅执行单个 CUA 任务，同节点后续任务按 FIFO 排队。
   - **协同前置风险审批**：涉及敏感文件/命令/外发（由 `src/workbench-plugin` 安全护栏判定）或 `approval-required` 模式下的 `cua-driver-mcp` 桌面操控与任务级必审业务 MCP（由 `@dsmatrix/plugin-enterprise-host` 补充判定）时，统一在 `tools/pre-execute` 返回 `{ kind: 'ask' }` 汇入双审批瀑布，附带现场截图创建 `approval_requests` 并推送至工作台与企业 IM 审批卡片。
   - **登录与验证码人工接管**：遇到第三方系统登录、扫码、双因素认证或任何图形/滑块/点选验证码时，模型调用 `request_human_takeover` 将任务置为 `awaiting_takeover`。云端 Linux 虚拟桌面按需开启受服务端鉴权保护的 HTML5 noVNC WebSocket 代理（`/v1/computer-nodes/:id/vnc`），仅限任务发起人或授权业务审批人在 `awaiting_takeover` 窗口期内接入（`auditor` 角色禁止接入）；接管开始、结束、操作人与超时断开全程写入 `audit.ts` 哈希链审计，人工确认恢复或超时后立即切断 WebSocket 并关闭容器内 VNC 会话。真实物理电脑节点仅回传只读截图通知机主在本地或企业既有堡垒机处理后点击恢复，客户端与服务端均不提供物理机反向键鼠注入通道。

---

## 4. 数据模型迁移与协议扩展

数据库迁移严格遵循 [ADR-0005](../adr/0005-portable-storage-tenant-id.md)：租户域业务表均含 `tenant_id`，兼容 PostgreSQL 与 SQLite 可移植 SQL 子集（`BIGINT` 毫秒时间戳、`INTEGER` 0/1 布尔值、JSON 文本列），编号顺延在 `v2.2.0` 代码库 `Migration 35` 之后。

### 4.1 Migration 36（阶段一：服务账号、部门作用域执行池、运行级收窄与产物 CAS）

```sql
ALTER TABLE users
  ADD COLUMN account_kind TEXT NOT NULL DEFAULT 'human';

ALTER TABLE users
  ADD COLUMN owner_user_id TEXT;

ALTER TABLE devices
  ADD COLUMN device_kind TEXT NOT NULL DEFAULT 'desktop';

CREATE TABLE IF NOT EXISTS runners (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  department_id TEXT,                          -- NULL 为租户公共池；非空限定归属部门及子部门任务使用
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  labels_json TEXT NOT NULL DEFAULT '[]',
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',       -- 'active' | 'disabled' | 'revoked'
  version TEXT,
  last_seen_at BIGINT,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS runners_tenant_status ON runners (tenant_id, status, last_seen_at);
CREATE INDEX IF NOT EXISTS runners_tenant_dept ON runners (tenant_id, department_id, status);

CREATE TABLE IF NOT EXISTS runner_tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  department_id TEXT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  labels_json TEXT NOT NULL DEFAULT '[]',
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at BIGINT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS runner_tokens_hash ON runner_tokens (token_hash);
CREATE INDEX IF NOT EXISTS runner_tokens_tenant ON runner_tokens (tenant_id, created_at);

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source_kind TEXT NOT NULL,                   -- 'managed' | 'personal_synced'
  owner_user_id TEXT NOT NULL,                 -- 组织级任务绑定 service 账号，个人同步任务绑定成员
  source_device_id TEXT,
  external_schedule_id TEXT,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL,                 -- 'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron' | 'rrule'
  schedule_expr TEXT NOT NULL,                 -- Cron 表达式或规范化规则参数 JSON
  time_zone TEXT NOT NULL,
  target_device_id TEXT,                       -- 可选；指定在某台专属 computer_node / web_managed 执行
  runner_labels_json TEXT NOT NULL DEFAULT '[]',
  allowed_models_json TEXT,                    -- NULL 沿用账号可用模型；非空 JSON 数组取交集
  default_model TEXT,
  allowed_mcp_ids_json TEXT NOT NULL DEFAULT '[]',       -- 默认空集（零 MCP）；与账号 MCP 取交集
  allowed_skill_ids_json TEXT,                 -- NULL 沿用账号可用 Skill；非空 JSON 数组取交集
  allowed_kb_space_ids_json TEXT NOT NULL DEFAULT '[]',  -- 默认空集；与账号知识空间取交集
  kb_preload_files INTEGER NOT NULL DEFAULT 0,           -- 默认 0（启用 onDemandOnly 按需读取；设为 1 时启动前预同步）
  security_profile TEXT NOT NULL DEFAULT 'strict',       -- 'relaxed' | 'standard' | 'strict'
  permission_mode TEXT NOT NULL,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  overlap_policy TEXT NOT NULL DEFAULT 'skip', -- 'skip' | 'queue'
  max_attempts INTEGER NOT NULL DEFAULT 1,     -- 默认 1（禁止非幂等任务超时后静默自动重跑）
  timeout_seconds INTEGER NOT NULL DEFAULT 1800,
  archive_kb_space_id TEXT,
  archive_kb_prefix TEXT,
  notify_policy TEXT NOT NULL DEFAULT 'on_failure', -- 'on_failure' | 'always'
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at BIGINT,                          -- 仅 enabled = 1 的活跃任务保留下次触发毫秒时间戳
  last_run_at BIGINT,
  last_run_status TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS scheduled_jobs_due ON scheduled_jobs (tenant_id, enabled, next_run_at);
CREATE INDEX IF NOT EXISTS scheduled_jobs_owner ON scheduled_jobs (tenant_id, owner_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_jobs_personal_ext
  ON scheduled_jobs (tenant_id, owner_user_id, source_device_id, external_schedule_id);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  job_id TEXT,
  trigger_kind TEXT NOT NULL,                  -- 'schedule' | 'manual' | 'remote' | 'im'
  triggered_by TEXT,                           -- 发起操作的自然人 user_id（定时触发为 NULL）
  user_id TEXT NOT NULL,                       -- 实际执行身份（service 或 human）
  runner_id TEXT,
  device_id TEXT,
  required_labels_json TEXT NOT NULL DEFAULT '[]',
  allowed_models_json TEXT,
  default_model TEXT,
  allowed_mcp_ids_json TEXT,
  allowed_skill_ids_json TEXT,
  allowed_kb_space_ids_json TEXT,
  kb_preload_files INTEGER NOT NULL DEFAULT 0,
  security_profile TEXT NOT NULL DEFAULT 'strict',
  gateway_key_sealed TEXT,                     -- LiteLLM 模式下加密留存运行级虚拟密钥原文，供终态/超时/offboard 主动吊销
  dsh_session_id TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,                        -- 'queued' | 'leased' | 'running' | 'awaiting_approval' | 'awaiting_takeover' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled'
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  lease_token TEXT,
  lease_expires_at BIGINT,
  lease_heartbeat_at BIGINT,
  exit_code INTEGER,
  exit_signal TEXT,
  timed_out INTEGER NOT NULL DEFAULT 0,        -- 正交记录超时、取消、信号与退出码事实
  cancelled INTEGER NOT NULL DEFAULT 0,
  final_reason TEXT,
  error_summary TEXT,
  queued_at BIGINT NOT NULL,
  started_at BIGINT,
  finished_at BIGINT,
  input_tokens BIGINT NOT NULL DEFAULT 0,
  cache_read_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  cost_micros BIGINT NOT NULL DEFAULT 0,
  mcp_calls INTEGER NOT NULL DEFAULT 0,
  denial_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS task_runs_tenant_status ON task_runs (tenant_id, status, queued_at);
CREATE INDEX IF NOT EXISTS task_runs_job_time ON task_runs (tenant_id, job_id, queued_at);
CREATE INDEX IF NOT EXISTS task_runs_user_time ON task_runs (tenant_id, user_id, queued_at);
CREATE INDEX IF NOT EXISTS task_runs_device_status ON task_runs (tenant_id, device_id, status, queued_at);

ALTER TABLE proxy_keys
  ADD COLUMN run_id TEXT;
ALTER TABLE proxy_keys
  ADD COLUMN allowed_models_json TEXT;         -- NULL 表示交互式设备密钥不额外收窄；非空 JSON 数组执行运行级硬拦截
ALTER TABLE proxy_keys
  ADD COLUMN allowed_mcp_ids_json TEXT;        -- NULL 表示不额外收窄；'[]' 表示禁止调用任何代理 MCP
CREATE INDEX IF NOT EXISTS proxy_keys_run ON proxy_keys (tenant_id, run_id);

CREATE TABLE IF NOT EXISTS kb_run_tokens (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  allowed_space_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS kb_run_tokens_hash ON kb_run_tokens (token_hash);
CREATE INDEX IF NOT EXISTS kb_run_tokens_tenant_user ON kb_run_tokens (tenant_id, user_id);

ALTER TABLE gateway_requests
  ADD COLUMN run_id TEXT;
CREATE INDEX IF NOT EXISTS gateway_requests_run ON gateway_requests (tenant_id, run_id);

ALTER TABLE mcp_requests
  ADD COLUMN run_id TEXT;
CREATE INDEX IF NOT EXISTS mcp_requests_run ON mcp_requests (tenant_id, run_id);

CREATE TABLE IF NOT EXISTS task_run_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  dsh_session_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'ledger',      -- 'ledger' | 'ops'
  format_version INTEGER NOT NULL DEFAULT 0,   -- 'ledger' 填 session.header.version；'ops' 固定为 0（禁止 NULL 确保唯一索引幂等）
  seq BIGINT NOT NULL,                         -- 'ledger' 填从 0 起算的上游 event.seq（>= 0）；'ops' 填进程内单调递增正整数（>= 1）
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL,                      -- 'info' | 'warn' | 'error'
  payload_json TEXT NOT NULL,
  occurred_at BIGINT NOT NULL,
  received_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_run_events_idem
  ON task_run_events (tenant_id, dsh_session_id, channel, format_version, seq);
CREATE INDEX IF NOT EXISTS task_run_events_run_time
  ON task_run_events (tenant_id, run_id, occurred_at);

CREATE TABLE IF NOT EXISTS artifact_blobs (
  tenant_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  storage_key TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_referenced_at BIGINT NOT NULL,          -- 配合 1 小时宽限期防止并发上传被后台 GC 误删
  PRIMARY KEY (tenant_id, sha256)
);
CREATE INDEX IF NOT EXISTS artifact_blobs_ref_time ON artifact_blobs (tenant_id, last_referenced_at);

CREATE TABLE IF NOT EXISTS task_run_artifacts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  mime_type TEXT,
  kb_space_id TEXT,
  kb_document_id TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_run_artifacts_run ON task_run_artifacts (tenant_id, run_id);
CREATE INDEX IF NOT EXISTS task_run_artifacts_sha ON task_run_artifacts (tenant_id, sha256);
```

**可移植并发调度与租约控制规范**：

1. 在线桌面设备并发数管控（`max_devices_per_user`）仅统计 `device_kind = 'desktop'`；账号修改密码吊销交互会话时，保留已授权 `computer_node` 与 `web_managed` 节点注册记录（同步吊销旧浏览器登录票据），支持在账号设备列表中单独吊销。
2. 后台定时派生、僵尸租约超时回收与休眠托管容器预唤醒扫描统一包裹在 `db.withLeaderLock(leaderLockId(tenantId, 'automation-scheduler'), ...)` 中执行，确保多副本 PostgreSQL 部署下仅单一实例驱动调度循环。
3. 多 Worker 并发调用 `/v1/runner/poll` 抢占队列时显式使用 `db.transaction(work, { isolation: 'read_committed' })`，先查询最多 `LIMIT 10` 条符合节点部门作用域与标签的候选 `'queued'` 任务逐条循环尝试：对于关联 `job_id` 的候选行，在事务内先对父任务行执行标准 SQL 行级写锁更新（`UPDATE scheduled_jobs SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2`），核验该 `job_id` 当前在途运行数（`status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`）严格小于 `max_concurrency`，随后执行带状态条件（`WHERE tenant_id = $1 AND id = $2 AND status = 'queued'`）的原子 `UPDATE` 写入 `lease_token` 并递增 `attempt`；若当前候选行已被其他 Worker 抢占或父任务并发已满，立即继续尝试下一候选行，消除多 Worker 争抢同一队首行导致的轮询空转——全程不依赖数据库引擎专有锁语法，在 PostgreSQL 与 SQLite 下保持一致行为。
4. 到期 `scheduled_jobs` 派生采用乐观条件更新（`UPDATE scheduled_jobs SET next_run_at = $next, last_run_at = $now, updated_at = $now WHERE tenant_id = $1 AND id = $2 AND enabled = 1 AND next_run_at = $expected`）；若 `overlap_policy = 'skip'` 且活跃运行数已达 `max_concurrency`，仅推进 `next_run_at` 并记录跳过审计日志。`scheduled_jobs` 写入层强制校验：`source_kind === 'personal_synced'` 时 `source_device_id` 与 `external_schedule_id` 均为非空字符串；`source_kind === 'managed'` 时置两列为 `NULL`。
5. 所有 `/v1/runner/runs/:id/*` 事件、产物与完成状态回写接口强制校验当前活跃 `lease_token`，阻断旧租约迟到请求覆写。
6. `TaskRun` 处于 `awaiting_approval` 或 `awaiting_takeover` 期间，执行节点继续定时上报心跳延长 `lease_expires_at`；挂起过期由 `approval_requests.expires_at` 独立裁决，不触发僵尸租约重派。

### 4.2 Migration 37（阶段二：个人偏好同步、托管 Web 工作区与跨端轻量会话目录）

```sql
CREATE TABLE IF NOT EXISTS user_preferences (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  manual_plugins_json TEXT NOT NULL DEFAULT '[]',
  default_model_json TEXT,
  ui_prefs_json TEXT NOT NULL DEFAULT '{}',
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS web_workspaces (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  device_id TEXT,
  status TEXT NOT NULL,                        -- 'starting' | 'running' | 'sleeping' | 'error'
  volume_ref TEXT NOT NULL,
  disk_quota_bytes BIGINT NOT NULL,
  memory_limit_bytes BIGINT NOT NULL,
  internal_endpoint TEXT,
  last_active_at BIGINT,
  started_at BIGINT,
  stopped_at BIGINT,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS web_workspaces_user ON web_workspaces (tenant_id, user_id);

CREATE TABLE IF NOT EXISTS session_catalog (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  dsh_session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  workspace_label TEXT,
  preset TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT,
  PRIMARY KEY (tenant_id, user_id, device_id, dsh_session_id)
);
CREATE INDEX IF NOT EXISTS session_catalog_user_time
  ON session_catalog (tenant_id, user_id, deleted_at, updated_at);
```

### 4.3 Migration 38（阶段三：远程审批、人工接管与企业 IM 渠道绑定）

```sql
CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT,
  user_id TEXT NOT NULL,
  approver_user_id TEXT,                       -- 指定业务审批人；为 NULL（如责任人 offboard 后）时回退由 canManageSystem 管理员池处理
  device_id TEXT,
  runner_id TEXT,
  kind TEXT NOT NULL,                          -- 'tool_approval' | 'user_question' | 'desktop_takeover'
  tool_name TEXT,
  reason TEXT NOT NULL,
  payload_json TEXT NOT NULL,                  -- 经 DLP 脱敏后的工具参数或问题选项摘要
  screenshot_sha256 TEXT,                      -- 指向 artifact_blobs
  status TEXT NOT NULL,                        -- 'pending' | 'approved' | 'denied' | 'answered' | 'expired' | 'cancelled'
  decision_json TEXT,
  decided_by TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  decided_at BIGINT
);
CREATE INDEX IF NOT EXISTS approval_requests_tenant_status
  ON approval_requests (tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS approval_requests_user_status
  ON approval_requests (tenant_id, user_id, status);
CREATE INDEX IF NOT EXISTS approval_requests_approver_status
  ON approval_requests (tenant_id, approver_user_id, status);
CREATE INDEX IF NOT EXISTS approval_requests_screenshot
  ON approval_requests (tenant_id, screenshot_sha256);

CREATE TABLE IF NOT EXISTS im_channel_bindings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  provider TEXT NOT NULL,                      -- 'feishu' | 'dingtalk' | 'wecom'
  external_chat_id TEXT NOT NULL,
  external_user_id TEXT,
  target_kind TEXT NOT NULL,                   -- 'web_workspace' | 'computer_node' | 'service_job'
  target_user_id TEXT NOT NULL,
  target_device_id TEXT,
  target_job_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS im_channel_bindings_route
  ON im_channel_bindings (tenant_id, provider, external_chat_id);
```

### 4.4 协议版本与服务端接口规划

衔接 `v2.2.0` 现网基线 `PROTOCOL_VERSION = 13`（含 [security-guardrails-design.md](security-guardrails-design.md) 统一重构的 `ResolvedComposeCapabilities` 与四平台自定义运行时包门控）：

| 协议版本 | 对应阶段 | `DesiredState` / `ProfileSpec` 扩展 | 新增客户端与节点 API（`/v1/*`） | 新增管理台与网关路由 |
|---|---|---|---|---|
| `PROTOCOL_VERSION = 14` | 阶段一 | `DesiredState.telemetry`（上报端点与批量策略） | `/v1/runner/register`、`/v1/runner/poll`、`/v1/runner/runs/:id/heartbeat`、`/v1/runner/runs/:id/events`、`/v1/runner/runs/:id/artifacts`、`/v1/artifacts/:id`、`/v1/skills/bundles/:sha256`（扩展支持运行级密钥白名单拉取） | `/admin/api/service-accounts/*`、`/admin/api/runners/*`、`/admin/api/schedules/*`、`/admin/api/runs/*` |
| `PROTOCOL_VERSION = 15` | 阶段二 | `DesiredState.preferences`（手动插件、默认模型与 UI 偏好快照） | `/v1/auth/device-code`、`/v1/preferences`、`/v1/sessions/index` | `/app/:workspaceId/*`（顶层前缀拦截认证反代、WebSocket `upgrade` 隧道与唤醒过渡页）、`/admin/api/workspaces/*` |
| `PROTOCOL_VERSION = 16` | 阶段三 | `DesiredState.cua.mode`（`'disabled' \| 'approval-required' \| 'enabled'`）、`ProfileSpec.schedule`（`{ personalEnabled?: boolean }`） | `/v1/computer-nodes`、`/v1/runs`、`/v1/runs/:id`、`/v1/runs/:id/cancel`、`/v1/schedules`、`/v1/approvals/*`、`/v1/approvals/:id/screenshot`、`/v1/computer-nodes/:id/vnc`、`/v1/im/:provider/webhook` | `/admin/api/approvals/*`、`/admin/api/im-bindings/*` |

**向后兼容裁剪与多层单调合并规则（`ResolvedComposeCapabilities` & `mergeProfiles`）**：

- `packages/protocol/src/desired-state.ts` 对顶层与 `cua` 子对象执行 `onlyKeys` 闭世界校验。`apps/server/src/compose.ts` 在 `resolveComposeCapabilities(protocol)` 中：
  - 对 `protocol < 14` 剥离 `telemetry`；
  - 对 `protocol < 15` 剥离 `preferences`；
  - 对 `protocol < 16` 剥离 `cua.mode`，当有效模式为 `'disabled'` 时降级输出 `{ disabled: true }`，其他模式在未命中 `denyCapabilities: ['desktop-automation']` 时省略 `cua.mode`。
- `packages/protocol/src/profile.ts` 的 `mergeProfiles` 对 `ProfileSpec.cua` 将 `{ disabled: true }` 与 `{ mode: 'disabled' }` 归一化，按严格度等级 `disabled (3) > approval-required (2) > enabled (1)` 执行多层取最严值合并（消除旧版 `merged.cua === undefined` 条件跳过高层 `approval-required` 的合并漏洞）；`ProfileSpec.schedule` 在 `validateProfileSpec()` 中单独解构校验，任一上层显式设置 `personalEnabled: false` 即锁定关闭。

---

## 5. 仓库包结构、分阶段交付计划与测试策略

### 5.1 工作区包结构与部署镜像规划

将新增工作区包控制在 4 个高内聚纯 Node 包，复用既有 `src/workbench-plugin` 与 `packages/security-policy`：

| 路径 | 类型 | 所属阶段 | 主要职责 |
|---|---|---|---|
| `packages/runtime-reconciler` | 纯 Node 库 | 阶段零（0.1） | 从 `src/pro/enterprise/` 抽离的多 Profile 期望状态对账、凭据非空过滤与 `0o600` 写入、插件 `- insert:` 注入、PTC `disableNodeApi` 联动与 YAML `!js` 解析 |
| `apps/console`（工程化演进） | 管理控制台前端 | 阶段零（0.2） | 现有 41 个 `.js` 源码迁移为 TypeScript + `esbuild` 编译链路，直接导入 `@dsmatrix/protocol` 与 `@dsmatrix/security-policy/catalog` 共享类型，支撑阶段一至三全部新增管理视图 |
| `packages/runner` | 纯 Node CLI / 守护进程 | 阶段一 | 节点注册、心跳、任务拉取、无密钥环凭据密封、单次运行独立 `dsh-home` + `work` 隔离、父进程本地控制桥与 `dsh` 子进程监护 |
| `packages/enterprise-host-plugin` | 纯 Host Cordis 插件 | 阶段一至三 | 模块化承载 `auth`（阶段二）、`telemetry`（阶段一）、`scheduleSync`（阶段二）、`remoteApproval`（阶段三），零 Client 代码与零 `@deepseek-ai/*` 静态导入 |
| `src/workbench-plugin`（演进） | 双端 Cordis 插件 | 阶段二 / 三 | 在保留端侧安全护栏的基础上，支持纯浏览器 Web 挂载、父进程本地控制桥通信、跨端会话目录、成员远程派单与审批卡片 |
| `packages/orchestrator` | 独立最小权限代理服务 | 阶段二 | 隔离容器运行时特权，按白名单镜像、禁东西向网络（`dsmatrix-exec-net`）、CPU/内存/磁盘配额与可配置 OCI Runtime（`runc` / `runsc`）启停单用户容器 |
| `deploy/Dockerfile.runner` | 容器镜像 | 阶段一 | 采用 Debian/Ubuntu（glibc）基础镜像，基于应用 7 份 `upstream-patches/` 的 `dsh` 产物（含 `build:native-system`）与 `pro-plugin-manager-guard.cjs` 构建；复用 `runtime-packs/agent/` 锁定清单安装 `Python 3.12`（置于 `PATH` 首位）与 Node 办公依赖，保留 `@deepseek-ai/libreoffice-kit-linux-<arch>-glibc`、`koffi`、系统 `libreoffice`、`poppler-utils` 与中文字体 |
| `deploy/Dockerfile.virtual-desktop` | 容器镜像 | 阶段三 | 基于 `Dockerfile.runner` 补充执行上游完整客户端与前端构建（`build:lib:client` + `@deepseek-ai/dsh-web-frontend`）以运行 `profiles/web`，多阶段固定源码 Tag 与 SHA-256 编译安装 `/usr/local/bin/cua-driver`，叠加 Xvfb、轻量窗口管理器、Chromium 与仅绑定 `127.0.0.1` 的 X11VNC/websockify |

### 5.2 分阶段交付清单与验收条件

```mermaid
flowchart LR
  P01["阶段 0.1<br/>抽离 runtime-reconciler<br/>(纯重构 PR)"] --> P02["阶段 0.2<br/>apps/console 迁至 TS + esbuild<br/>(工程化 PR)"]
  P02 --> P1["阶段一<br/>定时调度与隔离无头执行<br/>(Protocol v14 / M36)"]
  P1 --> P21["阶段二 2.1<br/>Web CLI 与跨端协同<br/>(Protocol v15 / M37)"]
  P21 --> P22["阶段二 2.2<br/>中心化托管 Web 平台<br/>(orchestrator + /app 反代)"]
  P22 --> P3["阶段三<br/>自主电脑节点与审批接管<br/>(Protocol v16 / M38)"]
```

| 阶段 | 交付范围 | 验收条件 |
|---|---|---|
| **阶段零（0.1）：抽离跨 Profile 对账包** | 1. 新建纯 Node 工作区包 `packages/runtime-reconciler`，从 `src/pro/enterprise/reconcile.ts`、`plugin-sync.ts`、`plugin-manager-guard.ts` 席位纯函数及 `bundled-market` 的 YAML `!js` `PATCH_SCHEMA` 抽离多 Profile 对账逻辑、分桶台账（`.dsmatrix-managed.<profile>.json`）、内置插件绝对路径 `- insert:` 去重挂载与 `.credentials.yaml` 空字符串过滤；<br>2. 桌面主进程切至调用 `@dsmatrix/runtime-reconciler`（`targetProfile: 'desktop'`，显式传入插件路径与 `clientHome`），纳入 `tsconfig.json` 与 `scripts/check-architecture-boundaries.mjs` 纯 Node 边界校验；<br>3. 本批次无协议版本或数据库迁移变更，桌面客户端与服务端对外行为保持完全等价。 | `pnpm run typecheck`、`pnpm run lint`、`pnpm run check:architecture`、`pnpm run check:enterprise`、`pnpm run check:pro` 与 `pnpm run smoke:upstream-desktop` 全量通过；`packages/runtime-reconciler` 零 `electron` 依赖且无对 `src/pro/` 的反向引用。 |
| **阶段零（0.2）：管理控制台 TypeScript + `esbuild` 工程化** | 1. 新增纯 DOM 环境的 `tsconfig.console.json`（在根 `tsconfig.json` 中显式 `"exclude": ["apps/console/src"]`）与控制台构建脚本 `scripts/build-console.mjs`，将 `apps/console/` 现有 41 个 `.js` 文件迁移为 `.ts`，平铺编译输出至单层托管目录 `apps/console/dist/`（适配 `/console/:file` 静态路由），直接导入 `@dsmatrix/protocol` 与 `@dsmatrix/security-policy/catalog` 类型；<br>2. 将 `apps/server/Dockerfile` 升级为两阶段构建（builder 阶段编译控制台静态资产，runtime 阶段维持 `--prod` 精简依赖）；<br>3. 同步适配全部 8 处耦合门禁与基线：`scripts/check-identity.mjs`、`scripts/check-console-logic.mjs`（兼容 TS 类型注解函数签名正则并分层校验 CSP）、`scripts/check-console-select.mjs`、`scripts/check-scale-guards.mjs`、`scripts/check-preset-catalog.mjs`、清理 `scripts/empty-catch.baseline.json` 中 9 个控制台文件指纹并 `--prune`、将 `apps/console/dist/` 加入 `baseline-inventory.mjs` `EXCLUDED_PREFIXES` / `.oxlintrc.json` / `.gitignore`，并在 `run-ci-checks.mjs` 启动服务端套件前串联 `build-console.mjs`；<br>4. 保持 `style-src 'self'` CSP、令牌一致性（`check:console-tokens`）与全部路由及界面交互零回归。 | `pnpm run typecheck`、`pnpm run lint`、`pnpm run check:architecture`、`pnpm run check:empty-catch`、`pnpm run check:identity`、`pnpm run check:console-tokens`、`pnpm run check:console`、`pnpm run check:console-routes`、`pnpm run check:scale` 与 `pnpm run smoke:server-docker` 全量通过；控制台静态产物与两阶段 Docker 镜像冷启动正常加载全部页面。 |
| **阶段一：定时调度与隔离无头执行** | 1. `Migration 36` 与 `PROTOCOL_VERSION = 14`（含服务账号全路径查询与单用户写接口隔离、`attributes.ts` 显式身份头校验、三员分立 `requireFullRead` 与 `offboard` 级联、部门级 `runners`、`withLeaderLock` 调度循环、`LIMIT 10` 候选行抢占、`composeForRun`、`proxy_keys` 与 `task_runs.gateway_key_sealed` 双模式运行密钥、`/v1/knowledge/*` 21 个端点及 CAS Blob 的 `kb_run_tokens` 空间围栏、`/v1/skills/bundles/:sha256` 运行级密钥拉取、`task_run_events` `seq >= 0` 幂等约束、`artifact_blobs` + `DSMATRIX_ARTIFACTS_DIR` 与 `retention.ts` 运行清理）；<br>2. 基于阶段零控制台 TS 工程新增服务账号、Runner 令牌（含部门作用域）、定时任务与运行详情视图（对齐三员分立与安全中心告警）；<br>3. 扩展 `packages/runtime-reconciler` 支持 `targetProfile: 'headless'`（含 `skill-office` `pythonEnvironment: 'user'` 与知识库 `onDemandOnly: true`），新建 `packages/runner`（单次运行独立 `dsh-home` + `client-home` + `work` 隔离、`lstat` + `unlink` 符号链接清理、`DSH_PRO_CONTROL_BRIDGE_*` 本地控制桥、`DSH_PRO_PLUGIN_MANAGER_GUARD`、`event.sessionId` 解析与正交退出字段上报）与 `packages/enterprise-host-plugin`（`telemetry` 子模块，经 `session/event` 捕获 `deliverables/presented`）；<br>4. glibc 基础镜像 `deploy/Dockerfile.runner`（含 `build:native-system`、`@deepseek-ai/libreoffice-kit-linux-*-glibc`、Python 3.12 + Node 锁定办公包、LibreOffice + Poppler）接入 `dsmatrix-backend-net` / `dsmatrix-exec-net` 双层隔离网络。 | 无桌面端在线时，管理台创建绑定服务账号的定时任务，`dsmatrix-runner` 在独立瞬态目录执行任务并在结束后完整销毁；服务账号 `user_attributes` 不干扰自然人 OIDC 登录；跨部门任务无法被其他部门私有 Runner 领取；运行级密钥、Skill CAS 缓存与知识库按需读取正常生效，越界调用模型（含配额 `fallback` 越界模型）、MCP 或未授权知识空间 Blob 在执行面与服务端网关双双拦截并记入 `run_id` 审计（LiteLLM 模式下运行结束后虚拟密钥被主动销毁）；`tool-document` 与 `present` 正常产出 PDF/Office 文件至 `artifact_blobs`，经知识库 GC 后仍可鉴权下载；`ledger`（`seq >= 0`）与 `ops` 事件重传幂等零重复；`SIGTERM` 超时准确标记 `timed_out`。 |
| **阶段二（2.1）：无桌面服务器 Web CLI** | 1. `Migration 37` 中 `user_preferences`、`session_catalog` 与 `PROTOCOL_VERSION = 15`；<br>2. 设备码登录流（`/v1/auth/device-code`）与 Linux 无密钥环凭据密封；<br>3. 演进 `src/workbench-plugin`（补齐 `@deepseek-ai/dsh-api-gateway` / `@deepseek-ai/dsh-api-remotes` 注入、纯浏览器能力裁剪 + 本地控制桥通信）、将桌面主进程接入与 `packages/runner` 共用的本地控制桥，并启用 `packages/enterprise-host-plugin` 的 `auth` 子模块（首跳 `303` / 双源验签、`principal: { kind: 'owner' }` 单例 `PeerScope` 与 `peer.dispose()` + 半开 Socket 限时强断）；<br>4. 桌面客户端接入 `user_preferences` 与 `session_catalog` 同步。 | 在无 GUI Linux 服务器执行 `dsmatrix login` 与 `dsmatrix web` 后，浏览器首跳无 `401` 经企业身份认证进入 Web UI 与「企业工作台」；`DSH_PRO_PLUGIN_MANAGER_GUARD` 生效且 `plugin_manager` 模型工具默认被拦截；控制桥环境变量对 `tool-bash` 不可见；父子进程并发切换订阅与刷新令牌零 `session.refresh_reused` 报错；同一账号桌面端与 Web 端偏好及轻量会话目录实时同步。 |
| **阶段二（2.2）：中心化按需托管 Web 平台** | 1. `Migration 37` 中 `web_workspaces` 与 `packages/orchestrator`（支持 `runc` / `runsc`、内存/CPU/磁盘配额、`dsmatrix-backend-net` + `dsmatrix-exec-net` 双层隔离与 `host-gateway` 动态端口回源）；<br>2. `app.ts` 顶层前缀拦截 `/app/:workspaceId/*` 反向代理与 `server.on('upgrade')` WebSocket 隧道（满足全部 8 项规则，含 `X-DSMatrix-Ticket` 首跳直通、`--no-open`、`--public-url`、双语唤醒过渡页与登出实时断连），并在 `web_managed` 下双端锁定禁止切个人模式与解绑组织；<br>3. 挂载 `packages/enterprise-host-plugin`（`scheduleSync` 子模块，严格区分 `status === 'active'` 的 `scheduledAt` 并补齐无顶层 `timeZone` 规则的 `'UTC'` / `TZID` 回退）；<br>4. `withLeaderLock` 保护下的休眠容器定时预唤醒与静默回收联动。 | 管理服务端零 `docker.sock` 挂载，员工 SSO 登录后展示唤醒过渡页并进入隔离的 `dsh --profile web` 容器（容器内无法探测 `postgres:5432`、`litellm:4000` 或其他员工容器，且无法解绑组织）；闲置超期自动休眠保留磁盘数据；已暂停或已结束的个人定时任务不会误唤醒休眠容器，活跃定时任务到期前自动唤醒容器完成投递；控制面登出或停用账号后，活跃 WebSocket 隧道与容器内 `PeerScope` 被立即切断。 |
| **阶段三：自主电脑节点、成员派单与审批接管** | 1. `Migration 38`（含 `approval_requests.approver_user_id`）与 `PROTOCOL_VERSION = 16`（含 `ProfileSpec.cua` 最严优先合并、`cua.mode` 兼容裁剪、成员侧 `/v1/runs` / `/v1/computer-nodes` / `/v1/schedules` API 与 `im_channel_bindings`）；<br>2. `deploy/Dockerfile.virtual-desktop`（完整上游 Web 构建 + 固定编译 `/usr/local/bin/cua-driver` + 绝对路径挂载 `cua-driver-mcp`）与限时鉴权 noVNC `upgrade` 代理；<br>3. 桌面客户端「专职执行节点模式」、日常办公机保护策略与工作台「执行与审批」界面；<br>4. `packages/enterprise-host-plugin`（`remoteApproval` 子模块：`cua-driver-mcp` `{ kind: 'ask' }` 单一前置补充 + 4 态 `'approval/request'` + 区分 CUA 授权与 `askTimed` 的 `'user-questions/request'` + `request_human_takeover`）与企业 IM 回调路由。 | 普通成员在 Web 工作台、桌面工作台或企业 IM 向个人云端虚拟桌面或绑定的物理主机派发多步骤任务，关闭网页后持续执行；`cua-driver-mcp` 桌面动作与敏感业务 MCP 调用单次精准挂起（零重复弹窗）并推送带脱敏参数与截图的审批卡片；责任人离职后待审单平滑回退至系统管理员待审池；遇到登录或图形验证码时模型调用 `request_human_takeover` 进入 `awaiting_takeover`，仅发起人或授权审批人可接入限时 noVNC（`auditor` 接入被拒），恢复或超时后立即断开画面流并写入哈希链审计。 |

### 5.3 自动化测试与上游升级门禁

全量测试禁用函数或对象级 Mock，统一启动真实数据库、真实辅助进程、真实上游 Loader 树与 Playwright 浏览器环境：

1. **上游 Cordis 服务契约集成检查（`scripts/check-upstream-cordis-seams.mjs`）**：在 `scripts/prepare-upstream-host.mjs` 中补充 `@deepseek-ai/dsh-client-connection` 等契约验证包的定向 `client` 构建并纳入 `REQUIRED_OUTPUTS` 校验；在真实 `upstream/deepseek-harness` Loader 树（同时覆盖 `headless` 与 `web` 的 `standard` / `ptc` Preset）挂载 `src/workbench-plugin`、`@dsmatrix/plugin-knowledge` 与 `@dsmatrix/plugin-enterprise-host`，实测校验：
   - `ctx.typert.register`、`'connection.authentication'`（同步双源验签与 `{ kind: 'owner' }` 单例 `PeerScope`）、`'webserver/request'`、`ctx.deviceHub.bindLogin` 与 `peer.dispose()` 实时断连；
   - 同步 `'session-telemetry/record'` 脱敏瀑布、`session.header.version`、`event.seq === 0` 起点与 `session/event` 内 `event.type === 'deliverables/presented'` 捕获；
   - `ctx.schedule.catalog()`（核验 `scheduledAt`、`status` 枚举及 7 类规则 `timeZone` 提取/回退）与 `ctx.schedule.edit()` 异常/错误码处理；
   - `tools/pre-execute` 双插件无重复 `{ kind: 'ask' }` 协同、4 态 `'approval/request'`、`'user-questions/request'`（原生 CUA `ASK_TIMED_OUT` 与 `askTimed` `ctx.userQuestions.answer` 迟到注入）、`request_human_takeover` 工具注册、绝对路径挂载 `cua-driver-mcp` 以及 `plugin_manager` / `schedule_*` 真实工具名禁用。
2. **架构边界静态门禁（扩展 `scripts/check-architecture-boundaries.mjs`）**：将 `packages/runtime-reconciler`、`packages/runner`、`packages/enterprise-host-plugin`、`packages/orchestrator` 以及阶段 0.2 的 `tsconfig.console.json` 纳入扫描与 `UNBOUND_METHOD_TSCONFIGS` 检查，强制校验纯 Node 包零 `electron` 引用、浏览器端（`client/` 与 `apps/console/`）零 `node:*` 引用、Host 插件零 `@deepseek-ai/*` 与 `zod` 静态导入，以及 `upstream-patches/patch-manifest.json` 补丁预算零新增。
3. **端到端（E2E）集成验收**：
   - **阶段零**：0.1 与 0.2 各自独立完成 `pnpm run lint && pnpm run check:ci`（含 PostgreSQL 套件）、`pnpm run smoke:server-docker` 与 `pnpm run smoke:upstream-desktop`，确保纯基建重构零行为回归后再合入阶段一业务变更。
   - **阶段一**：基于真实 PostgreSQL 与 SQLite 双引擎运行——验证服务账号全路径隔离（含 `store.userByAttribute` OIDC 登录防污染与 `/admin/api/users/:id*` 防提权）、`attributes.ts` 代理 MCP `identityHeaders` 保存期阻断、三员分立（`sysadmin` / `secadmin` / `auditor`）只读与告警权限、跨部门私有 Runner 防越权领取、`withLeaderLock` 调度与 `LIMIT 10` 候选行 `max_concurrency` 门控、`authenticateDeviceKeyDetailed` 双模式运行级密钥鉴权（含配额 `fallback` 越界模型 `429` 拦截、LiteLLM 虚拟密钥主动吊销与网关硬 DLP `'run:' + runId` 去重）、`/v1/knowledge/*` 21 个端点与 `/v1/knowledge/blobs/:sha256` 的 `kb_run_tokens` 空间围栏、Skill CAS 拉取、瞬态 `dsh-home` 销毁无残留、`task_run_events` 中 `ledger`（`seq >= 0`）与 `ops` 记录重传幂等、`artifact_blobs` 在 `runRetention` 期间的并发上传安全，以及 `@deepseek-ai/libreoffice-kit-linux-*-glibc` + `Poppler` 文档工具产出。
   - **阶段二**：启动真实 `packages/orchestrator` 与 `dsmatrix web` 容器——验证无密钥环凭据密封、`DSH_PRO_PLUGIN_MANAGER_GUARD` 与 `DSH_PRO_CONTROL_BRIDGE_*` 环境变量隔离、控制桥串行刷新 Token、`/app/:workspaceId/*` 8 项反代与 `upgrade` 规则（含 `X-DSMatrix-Ticket` 首跳零 `401`、唤醒过渡页、`308` 跳转、Cookie `Path` 隔离、登出即时断开 WebSocket 隧道）、`dsmatrix-backend-net` + `dsmatrix-exec-net` 阻断跨容器及数据库/LiteLLM 端口直连并经 `host-gateway` 正常回源、`web_managed` 禁止解绑组织、活跃/暂停个人定时任务的精准休眠唤醒区分，以及 `session_catalog` 跨端同步。
   - **阶段三**：启动真实 `Dockerfile.virtual-desktop`（含完整上游 Web 构建、真实 `cua-driver` 二进制与 Xvfb）及 Playwright（使用精确角色与语义选择器）——验证普通成员从工作台与本地 IM 协议桩派发远程任务、GUI 串行队列、`tools/pre-execute` 单次精准拦截 `mcp__cua-driver-mcp__*` 推送截图审批卡片、责任人离职待审单移交、`request_human_takeover` 期间 noVNC 鉴权接入（含 `auditor` `403` 拒绝）及恢复后强制断流与哈希链审计完整性。

---

## 6. 前提条件、安全边界与工程风险

1. **单用户容器隔离、双层网络围栏与主机资源密度前提**：上游 `@deepseek-ai/dsh-web-app` 单进程绑定单一 `$DSH_HOME` 并具备进程级命令执行能力，多员工共用中心化 Web 工作台时必须按用户隔离容器与持久卷，且管理服务端禁止挂载 `/var/run/docker.sock`。`postgres` 与 `litellm` 须置于 `internal: true` 的后端私网 `dsmatrix-backend-net`；执行容器置于开启 `enable_icc: "false"` 的 `dsmatrix-exec-net` 并通过 `host-gateway` 动态端口映射与 `server` 双向通信，避免同网桥 ICC 规则掐断反向代理流量。单个活跃 Web 容器常驻内存约 `350–700 MiB`，私有化宿主机须按并发在线人数规划内存容量并配置 `packages/orchestrator` 的最大活跃容器阈值与静默休眠时间；持久卷容量硬限制依赖底层 XFS `pquota` 或 Kubernetes PVC 配额；多员工共享宿主机生产环境需启用 `DSMATRIX_CONTAINER_RUNTIME=runsc`（`gVisor`）。
2. **共享无头节点瞬态目录与非幂等重试边界**：共享 `dsmatrix-runner` 跨多个服务账号执行代码，每次运行必须使用独立的瞬态 `dsh-home`、`client-home` 与 `work` 目录并在退出后先解除符号链接再完整销毁，禁止多任务共用持久 `$DSH_HOME`；无头知识库默认以 `onDemandOnly: true` 按需检索拉取，避免瞬态目录启动期全量下载大型知识空间。对于包含外部系统写操作、消息发送或业务变更的任务，`max_attempts` 必须保持为 `1`，租约异常中断后转由人工确认补跑，避免自动重跑引发外部副作用重复发生。
3. **Linux glibc 双栈办公环境、完整 Web 构建、`cua-driver` 二进制与无密钥环密封前提**：既有桌面离线运行时包（[ADR-0010](../adr/0010-agent-runtime-pack.md)）仅面向桌面打包，且上游 `@deepseek-ai/dsh-office-kit` 依赖 glibc 原生预编译引擎 `@deepseek-ai/libreoffice-kit-linux-<arch>-glibc`。Linux Runner 镜像必须采用 Debian/Ubuntu（glibc）基础镜像，执行 `build:native-system`，复用 `runtime-packs/agent/` 锁定清单安装 `Python 3.12`、Node 办公依赖、上述 `libreoffice-kit` 原生包、系统 `libreoffice`、`poppler-utils` 与中文字体；运行 `dsh --profile web` 的虚拟桌面与 Web 镜像必须额外执行上游 `build:lib:client` 与 `@deepseek-ai/dsh-web-frontend` 构建，并固定源码版本与校验和构建 `/usr/local/bin/cua-driver` 二进制。无图形密钥环的 Linux 服务器与容器必须通过外部注入 32 字节主密钥或 `systemd-creds` 密封长期节点私钥。
4. **GUI 串行互斥、单点前置审批与验证码合规边界**：单个图形桌面同一时刻仅允许单一 CUA 会话操作焦点窗口；安全护栏 `prompt` 规则由 `src/workbench-plugin` 唯一返回 `{ kind: 'ask' }`，`cua-driver-mcp` 与任务级必审 MCP 由 `@dsmatrix/plugin-enterprise-host` 补充返回 `{ kind: 'ask' }`，统一经上游流水线汇入 `'approval/request'` 远程挂起。模型遇到第三方系统登录、双因素认证或任何类型人机验证码时，必须通过 `request_human_takeover` 挂起交由人工处理；noVNC 通道仅在 `awaiting_takeover` 窗口期内对授权操作人开放并全程审计，物理电脑节点不提供任何反向键鼠远控功能。
5. **双 CAS 存储池隔离与事件容量治理**：运行交付物与审批截图独立存于带 `last_referenced_at` 宽限期保护的 `artifact_blobs`（持久化于 `DSMATRIX_ARTIFACTS_DIR`），与知识库 `kb_blobs` 隔离；遥测采集仅持久化已提交的 `SessionEvent` 与关键 `ops` 事件（过滤流式增量帧），并由服务端 `retention.ts` 按 `DSMATRIX_RUN_RETENTION_DAYS` 定期分批清理历史运行事件与未引用产物，防止数据库与磁盘无界增长。
6. **鸭子类型契约与上游实验包绝对路径挂载风险**：端侧与宿主插件采用运行时鸭子类型访问 Cordis 服务以维持零静态耦合，且 `computer-use-cua-driver-mcp`、`browser-use-*` 等包位于上游 `packages/experimental/` 目录（不在 `apps/cli` 默认模块解析作用域内），统一在 `@dsmatrix/runtime-reconciler` 单一映射层以构建产物绝对路径写入 `- insert:`，并依赖 `scripts/check-upstream-cordis-seams.mjs` 在每次上游子模块更新时执行真实 Loader 挂载门禁校验。
