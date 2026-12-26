# 统一执行节点、Web 工作台与自主任务调度技术设计

- 日期：2026-12-24
- 状态：修订定稿（已对齐 `v2.2.0` 协议 v13 / Migration 35 代码基线、安全护栏方案与上游源码契约）
- 基线版本：代码库 `v2.2.0` 基线 `PROTOCOL_VERSION = 13`、`Migration 35`（含安全护栏 `Migration 32`、知识库空间类型与显式目录 `Migration 33`、多实例设备证明防重放 `Migration 34`、知识库增量修订与全文索引 `Migration 35`），本设计依次演进 `PROTOCOL_VERSION = 14–16` 与 `Migration 36–38`
- 关联文档：[ADR-0002](adr/0002-desired-state-reconciliation.md)、[ADR-0003](adr/0003-signatures-and-device-proof.md)、[ADR-0004](adr/0004-hard-and-soft-controls.md)、[ADR-0005](adr/0005-portable-storage-tenant-id.md)、[ADR-0010](adr/0010-agent-runtime-pack.md)、[enterprise-knowledge-base-design.md](enterprise-knowledge-base-design.md)、[security-guardrails-design.md](security-guardrails-design.md)、[user-requirements-2026-12-18.md](user-requirements-2026-12-18.md)

---

## 1. 背景、需求范围与架构原则

### 1.1 目标场景与范围边界

本设计统一覆盖三类企业落地场景：

1. **服务端定时调度与无头批处理**：由管理服务端按计划触发隔离节点上的 `dsh --profile headless` 执行无人值守任务，归档交付文件，并在管理控制台提供步骤事件流、耗时、模型与 MCP 消耗、DLP 与工具拦截审计记录。
2. **Web 工作台登录、跨端配置共用与会话协同**：支持无图形桌面 Linux 服务器及普通浏览器用户登录使用企业工作台；同一成员在桌面客户端与 Web 工作台共用场景包、个人偏好与轻量会话目录，支持从 Web 端向本人在线桌面端或自主电脑节点发起远程任务。
3. **持久化虚拟电脑与真实电脑自主执行**：在云端持久化 Linux 虚拟桌面容器或企业授权物理主机上持续运行多步骤任务、例行任务与企业 IM 触发任务，支持浏览器自动化、桌面 GUI 操作、高危工具主动拦截审批以及第三方系统登录或验证码挑战的限时人工接管。

**范围边界说明**：

1. [user-requirements-2026-12-18.md](user-requirements-2026-12-18.md) 第 1 节涉及的商业多租户 SaaS 运营能力（租户级套餐、租户席位授权上限、租户独立管理后台、按部门自定义品牌视觉、额外数据库方言适配）归属独立的多租户治理方案；本设计所有新增数据表均携带 `tenant_id`，并为执行节点预留部门级作用域（`department_id`）以满足集团多科室隔离要求。
2. 面向业务部门结构化表单派单的「专家应用中心」能力（人设目录、`input_schema_json` 表单渲染、输出契约与跨角色委托 RBAC）归属上层应用中心设计；本设计在 `task_runs` 预留 `job_id`、`triggered_by`、单任务并发上限、安全档位与运行级权限交集快照供上层直接调用。

### 1.2 架构原则

1. **零新增上游源码补丁**：保持 `upstream/deepseek-harness` 只读子模块策略（`upstream-patches/` 新增补丁数为 0）。桌面客户端通过 `desktop-host --patch-file` 运行 `profiles/desktop`；无头批处理运行 `dsh --profile headless --patch <locked-overlay.yml>`；Web 工作台与云端 Linux 虚拟桌面容器统一运行 `dsh --profile web --patch <locked-overlay.yml>`；Windows/macOS 专职物理执行节点运行桌面客户端 `profiles/desktop`。
2. **三插件高内聚矩阵与零静态耦合**：对齐 [security-guardrails-design.md](security-guardrails-design.md) 的单一工作台入口与 `scripts/check-architecture-boundaries.mjs` 静态门禁，端侧与宿主扩展收敛为 3 个 Cordis 插件——既有双端知识库插件 `@dsmatrix/plugin-knowledge`、既有双端工作台与工具护栏插件 `src/workbench-plugin`（`dsmatrix-workbench`），以及新建纯 Host 运行时管控插件 `@dsmatrix/plugin-enterprise-host`（按配置开关按需激活 Web 认证、运行遥测、定时任务同步与远程审批子模块，零 Client 代码、零 `@deepseek-ai/*` 与 `zod` 静态导入）。
3. **控制面、编排面与执行面物理及网络双隔离**：管理服务端（`apps/server`）负责认证鉴权、期望状态合成、模型与 MCP 代理网关（含硬 DLP）、任务队列调度、审批流转与哈希链审计；容器生命周期由独立最小权限编排代理（`packages/orchestrator`）或 Kubernetes API 管理，管理服务端禁止挂载 `/var/run/docker.sock`；所有执行容器置于禁止东西向互访的受限网络，通过节点引导进程（`@dsmatrix/runner`）以单向出站拉取（Pull-based）模式领取任务。
4. **用户配置、专属终端与共享执行池三元分离及运行级目录隔离**：
   - 配置按账号（`user_id`，区分 `'human' | 'service'`）合成场景包、安全基线与个人偏好。
   - 归属单一用户的客户端与持久个人容器登记于 `devices` 表（`device_kind` 取值 `'desktop' | 'web_cli' | 'web_managed' | 'computer_node'`，仅 `'desktop'` 计入 `max_devices_per_user` 桌面并发配额）。
   - 跨账号复用的无头 Worker 登记于 `runners` 表（支持绑定 `department_id` 限定部门级私有执行池），按单次 `TaskRun` 动态签发绑定 `(run_id, user_id)` 的短期凭据，并为每次运行分配独立的瞬态 `<runnerRunRoot>/<runId>/dsh-home` 与 `<runnerRunRoot>/<runId>/work`，运行结束后整体销毁，消除跨账号会话日志、知识文件与办公转换缓存残留。
5. **三阶段同构演进与安全护栏默认内建**：阶段一沉淀的多 Profile 协调器（`@dsmatrix/runtime-reconciler`）、引导宿主（`@dsmatrix/runner`）与宿主管控插件（`@dsmatrix/plugin-enterprise-host`）直接构成阶段二 Web 容器基础镜像；阶段二持久容器叠加固定构建的 Linux `cua-driver`、浏览器环境与按需鉴权 noVNC 层演进为阶段三云端虚拟桌面节点；无头运行与虚拟桌面默认启用 `packages/security-policy` 护栏与 PTC `disableNodeApi: true`。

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
| 主动前置审批与验证码接管 | `tools/pre-execute`、`@deepseek-ai/dsh-user-approval`、`@deepseek-ai/dsh-user-questions` | `@dsmatrix/plugin-enterprise-host` (`remoteApproval` 子模块) | 在 `tools/pre-execute` 主动对高危工具及 `cua-driver-mcp` 发起审批，接管双瀑布并提供 `request_human_takeover` |
| 虚拟/物理桌面与浏览器操作 | `packages/computer-use/*`、`experimental/computer-use-cua-driver-mcp`、`experimental/browser-use-*` | `@dsmatrix/runtime-reconciler` + `Dockerfile.virtual-desktop` | 物理机复用 `cua-windows` / `cua-macos`；Linux 虚拟桌面固定构建 `cua-driver` 原生二进制并独立挂载服务行 |
| 企业 IM 连接与外部事件入口 | `@deepseek-ai/dsh-feishu`、`@deepseek-ai/dsh-wecom`、`@deepseek-ai/dsh-dingtalk` | `apps/server` IM 回调网关 + 按需装配连接器 | 控制面统一验签接收企业 IM 回调事件，按绑定表唤醒工作区容器或派发 `TaskRun` 并异步回推卡片 |

### 2.2 核心模块与插件详细契约

#### 1. `@dsmatrix/runtime-reconciler`（`packages/runtime-reconciler`）

自 `src/pro/enterprise/reconcile.ts`、`src/pro/enterprise/plugin-sync.ts` 与 YAML `!js` `PATCH_SCHEMA` 抽离，保持零 `electron` 依赖且无对 `src/pro/` 的反向导入，供桌面主进程与 `@dsmatrix/runner` 共用：

- **多 Profile 参数化与分桶台账**：显式接收 `targetProfile: 'desktop' | 'headless' | 'web'`；受管台账按 `<dshHome>/.dsmatrix-managed.<profile>.json` 分桶记录，避免同一 `$DSH_HOME` 下多 Profile 切换时互删台账。
- **凭据安全落盘**：写入 `<dshHome>/.credentials.yaml` 前过滤空字符串引用值（适配上游 `@deepseek-ai/dsh-credentials-local` 的 `parseRefs` 非空校验），并以 `0o600` 权限原子替换（满足 POSIX `assertOwnerOnly` 组/其他用户零权限位要求）。
- **内置插件统一注入**：统一解析 `dsmatrix-workbench`、`@dsmatrix/plugin-knowledge` 与 `@dsmatrix/plugin-enterprise-host` 构建产物路径并写入锁定覆盖层，同时联动 [security-guardrails-design.md](security-guardrails-design.md) 为 `id: ptc-runtime` 写入 `config: { disableNodeApi: true }`。
- **`targetProfile === 'headless'` 锁定覆盖策略**：
  - 输出 `[{ id: 'credentials', disabled: false }, { id: 'authorization', disabled: false }, { id: 'session-telemetry-otel', disabled: true }]`，启用托管凭据读取并关闭内置 OTel 会话上报。
  - 通过 `- insert:` 显式挂载上游无头模式默认未激活的宿主与办公能力：`@deepseek-ai/dsh-mcp-manager`（`inject: ['credentials']`）、`@deepseek-ai/dsh-tool-present`、`@deepseek-ai/dsh-deliverable-file-references`、`@deepseek-ai/dsh-office-kit`（显式配置 `outputDirectory` 为 `<dshHome>/office-kit/outputs`）、`@deepseek-ai/dsh-tool-document`、`@deepseek-ai/dsh-skill-office`（依赖容器 `PATH` 首位的锁定 Python 3.12 环境）。无头模式不挂载面向浏览器卡片的 `@deepseek-ai/dsh-file-reference-local`。
  - 阶段一无人值守模式下，默认将 `'ask_user_question'`、`'plugin_manager'`、`'plugin_market'` 纳入 `tools.deny`。
- **`targetProfile === 'web'` 锁定覆盖策略**：
  - 禁用 `session-telemetry-otel`、`desktop-product-telemetry` 与默认 `authentication-token`；中心化托管模式下同步禁用 `remote-connection` 二维码/配对码入口。
  - 默认将上游 `standard` / `ptc` Preset 暴露的模型工具真实名称 `'plugin_manager'` 与 `'plugin_market'` 加入 `tools.deny`。
  - 当场景包未开启个人定时任务（`schedule.personalEnabled !== true`）时，在 Host 层设置 `schedule` 与 `ui-schedule` 为 `disabled: true`，并同步将 Preset 内 `tool-schedule` 注册的 4 个模型工具 `'schedule_create'`、`'schedule_list'`、`'schedule_view'`、`'schedule_edit'` 加入 `tools.deny`。
  - 云端 Linux 虚拟桌面容器启用 CUA 时，独立 `- insert:` 一条无 `cuaEnabled` 注入依赖的 `@deepseek-ai/dsh-computer-use` 服务行，以及指向容器内预编译 `/usr/local/bin/cua-driver` 的 `@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp`（规避上游 `cua.patch.yml` 在 Linux 下禁用 `ui-cua` 导致 `cuaEnabled` 缺失）。
- **插件管理器 HMAC 策略同步**：成对生成并向子进程导出 `DSH_DESKTOP_PLUGIN_POLICY` 与 `DSH_DESKTOP_PLUGIN_POLICY_KEY`，使补丁 `02-plugin-manager-and-recovery-enterprise-guard.patch` 在 `desktop`、`headless`、`web` 三种 Profile 下均执行验签锁定。

#### 2. `@dsmatrix/runner`（`packages/runner`）

薄引导宿主承担四项职责：

1. **节点注册、轮询与无密钥环凭据密封**：
   - 共享无头 Worker 凭 `runner_tokens` 一次性令牌调用 `/v1/runner/register` 登记节点 Ed25519 公钥并获取 `runner_id`；通过携带 Ed25519 请求证明的 `/v1/runner/poll` 维持心跳并按节点并发槽位（`DSMATRIX_RUNNER_CONCURRENCY`，默认 `1`）领取 `TaskRun`。轮询响应直接返回已按任务范围交集裁剪且内联托管 Skill 文件（`skillBlobs: false`）的签名 `DesiredState`、短期运行级 `sk-dsmatrix-*` 网关密钥与可选 `kb_run_tokens`。
   - 单用户 `web` 与虚拟桌面节点登记于 `devices` 表（`device_kind = 'web_cli' | 'web_managed' | 'computer_node'`）。
   - 无图形密钥环 Linux 环境遵循 [ADR-0003](adr/0003-signatures-and-device-proof.md) fail-closed 原则：容器从挂载 Secret 或环境变量读取 32 字节主密钥，以 AES-256-GCM 密封持久化长期节点私钥；运行级短期凭据仅写入单次运行的 `0o700` 瞬态目录并在运行结束后擦除；Linux 自托管 CLI 支持 `systemd-creds`、`libsecret` 或显式环境变量主密钥。
2. **父进程本地控制桥（Local Control Bridge）**：
   - `@dsmatrix/runner` 与 Electron 主进程共用同一本地控制桥协议，仅监听 `127.0.0.1` 随机端口或权限 `0o600` 的 Unix Domain Socket，通过环境变量向 `dsh` 子进程注入进程级随机 Bearer Secret。
   - 集中代理 `dsmatrix-workbench` 与 `@dsmatrix/plugin-enterprise-host` 的全部控制面请求，统一执行 Ed25519 设备证明签名、串行 OAuth `refresh_token` 轮换（消除父子进程并发刷新触发 `session.refresh_reused` 熔断）、订阅变更即时对账，以及向 `dsh web` 子进程下推会话实时吊销通知。
3. **共享 Runner 单次运行全目录物理隔离**：
   - 每次无头 `TaskRun` 创建独立运行根目录 `<runnerRunRoot>/<runId>/`（权限 `0o700`），内部划分为 `<runnerRunRoot>/<runId>/dsh-home`（设为子进程 `DSH_HOME`）与同级 `<runnerRunRoot>/<runId>/work`（设为子进程 `cwd`，位于 `DSH_HOME` 之外以满足知识库与交付物路径围栏）。
   - 预置基础插件通过容器内只读缓存层符号链接初始化至瞬态 `dsh-home/profiles/headless/node_modules`，经 `@dsmatrix/runtime-reconciler` 写入本次运行的签名 `DesiredState` 与短期凭据；任务结束且遥测队列排空后，递归删除整个 `<runnerRunRoot>/<runId>/`。
4. **`dsh` 子进程监护、标准输入协议与退出码判定**：
   - 统一向子进程注入 `DSH_TELEMETRY_DISABLED=1`（确保上游启动器顶层遥测开关关闭）。
   - 无头模式启动命令：`dsh --profile headless --patch <locked-overlay.yml> --json --permission-mode <mode> --approval-policy <never|ask> -`（首次运行省略 `--session-id`；阶段一固定 `--approval-policy never`，阶段三启用远程审批的任务传 `--approval-policy ask`）；子进程启动后向 `stdin` 写入 UTF-8 Prompt 并立即调用 `stdin.end()` 发送 EOF，从 `stdout` 首行 JSON 事件提取 `dsh_session_id`。
   - 托管 Web 模式启动命令：`dsh --profile web --patch <locked-overlay.yml> --host <container-ip> --port 3080 --no-open --trusted-host <external-host> --public-url <external-origin>/app/<workspaceId>/`。
   - 上游 `dsh` 捕获 `SIGTERM` 后会在 `PROCESS_SHUTDOWN_TIMEOUT_MS`（5 秒）内优雅排空 Fiber 并以退出码 `0` 退出；`@dsmatrix/runner` 维护显式超时与取消标志位，当因超时发送 `SIGTERM`（5 秒未退出升级 `SIGKILL`）时，忽略退出码 `0` 强制上报状态 `'timed_out'`。

#### 3. `src/workbench-plugin`（`dsmatrix-workbench`，双端工作台与端侧安全护栏）

保持现有 `src/workbench-plugin` 位置与单一双端入口结构，与 [security-guardrails-design.md](security-guardrails-design.md) 共用同一打包链路（`scripts/build-workbench-plugin.mjs`）：

- **Host 侧**：通过 `ctx.typert.register` 注册 `dsmatrixWorkbench` 远程服务；所有面向企业服务端的查询、资源订阅切换、Skill 投稿、个人偏好读写、轻量会话目录同步、个人远程任务派发与待办审批提交统一经父进程本地控制桥转发；同时挂载 `policy-plugin` 配置编辑器守卫与 `host/security/` 软护栏流水线。
- **Client 侧**：移除非 Electron 环境提前退出的限制，通过 `ctx.remote.$mount` 在桌面客户端与 `dsh --profile web` 浏览器端渲染一致的「企业工作台」（在既有导航结构上扩展「执行与审批」视图，支持成员查看名下执行节点、发起远程任务、处理带截图的审批/接管卡片及查看安全护栏拦截摘要）；系统托盘、钥匙串探测与桌面安装包更新通过特性检测按需调用可选的 `window.desktop`。

#### 4. `@dsmatrix/plugin-enterprise-host`（`packages/enterprise-host-plugin`，统一纯 Host 运行时管控插件）

零 Client 产物、零 `@deepseek-ai/*` 与 `zod` 静态导入，按配置项 `config.{ auth, telemetry, scheduleSync, remoteApproval }` 模块化装配：

1. **`auth` 子模块（Web 认证与实时吊销）**：
   - 在 `'webserver/request'` 瀑布中处理 CLI 设备码/OAuth 回调或校验管理服务端反向代理注入的短期 HMAC 身份票据（核验 `tenant_id`、`user_id`、`workspace_id`、`session_id` 与有效期），签发 `HttpOnly`、`SameSite=Lax`（HTTPS 下含 `Secure`）会话 Cookie，不抢占上游精确路由 `'/'`。
   - 在 `ctx.connection.authentication.register` 的同步 `authenticate(request)` 中执行纯内存 HMAC Cookie 验签与吊销表核对，返回绑定 `session_id` 的 `PeerScope`，并以稳定 `login.id` 幂等调用 `ctx.deviceHub.bindLogin(peer, login)`。
   - 监听本地控制桥下推的会话吊销事件（用户登出、密码重置、空闲超时或账号停用），立即将该 `session_id` 记入内存吊销集并调用对应 `peer.dispose()` 强制断开活跃的 `/api/remote.mux` WebSocket 连接。
2. **`telemetry` 子模块（运行事件采集与交付物上传）**：
   - 仅订阅已提交的会话与错误事件（`session/created`、`session/event`、`session/flush`、`session/disposed`、`agent/error`），不订阅 `agent/assistant-stream` 流式 Token 增量帧，控制事件吞吐与存储体积。
   - 同步调用上游 `'session-telemetry/record'` 瀑布并叠加 `@dsmatrix/security-policy` DLP 规则对事件载荷脱敏（瀑布异常时 fail-closed 丢弃单条记录，不阻塞 Agent 主循环）。
   - 为 `channel = 'ledger'` 记录填入上游会话 `format_version` 与 `event.seq`；为 `channel = 'ops'` 记录（`agent/error`、`ctx.tools.guard` 拒绝计数、本地 `stdio` MCP 调用计数）固定 `format_version = 0` 并在进程内分配单调递增正整数 `seq`，确保全部上报记录具备非空幂等键。
   - 采用 `<dshHome>/.dsmatrix-telemetry-spool/` 本地追加文件队列缓存批次，在 `session/flush` 与 Fiber `dispose` 阶段执行有界排空与退避重传，凭当前 `lease_token` 上报 `/v1/runner/runs/:id/events`。
   - 捕获 `'deliverables/presented'` 事件中的宿主机文件绝对路径，经 `realpathSync` 围栏（限定在本次工作目录内且排除敏感凭据文件）校验后流式上传至服务端 `artifact_blobs`。
3. **`scheduleSync` 子模块（个人定时任务同步）**：
   - 监听 `'schedule/changed'` 事件，调用无分页的 `ctx.schedule.catalog()` 采集全部 7 类规则（`'after' | 'at' | 'every' | 'daily' | 'weekly' | 'cron' | 'rrule'`）及 `lastDelivery` 回执。
   - 严格映射上游 `ScheduleCatalogEntry` 字段：提取 `entry.status`（`'active' | 'paused' | 'ended'`）与 RFC 3339 时间字符串 `entry.scheduledAt`；仅当 `entry.status === 'active'` 时设置 `enabled = 1` 并将 `Date.parse(entry.scheduledAt)` 写入 `next_run_at`，当 `entry.status !== 'active'` 时设置 `enabled = 0` 与 `next_run_at = NULL`（防止管理服务端对已暂停或已结束任务重复唤醒休眠容器）；各规则异构定时参数统一序列化存入 `schedule_expr` JSON 文本列。
   - 响应管理台紧急停用指令时，调用 `ctx.schedule.edit({ id, action: 'update', patch: { active: false } })`，同时使用 `try / catch` 捕获 `ScheduleInputError` / `SourceError` 异常并检查返回对象是否包含 `code` 字段（`schedule_not_found` / `schedule_conflict`），将真实结果回写审计。
4. **`remoteApproval` 子模块（主动前置审批、双瀑布接管与验证码人工接管）**：
   - **主动前置拦截（`tools/pre-execute` 瀑布）**：填补上游 `cua-driver-mcp`（暴露为 `mcp__cua-driver-mcp__*` 普通 MCP 工具）与常规业务 MCP / 工作区文件删除不自动触发 `'approval/request'` 的空白。当节点处于 `cua.mode === 'approval-required'` 或工具调用命中 `security-guardrails` 的 `effect: 'prompt'` 策略（如敏感业务 MCP 写操作、破坏性命令、受控桌面点击/输入）时，在 `tools/pre-execute` 中主动构造审批上下文并调用 `ctx.approval.request(...)` 或直接进入远程审批挂起流程。
   - **双瀑布远程挂起（`'approval/request'` 与 `'user-questions/request'`）**：结合 `session/event` 缓存的同 `callId` 脱敏参数与当前桌面窗口截图（上传至 `artifact_blobs`），创建 `approval_requests` 记录并长轮询等待决策。`'approval/request'` 批准返回 `'allowed-once'`，拒绝返回 `'rejected'`，超时或失联 fail-closed 返回 `'unavailable'`；`'user-questions/request'` 统一接管模型提问与 Windows/macOS 原生 CUA 权限确认（`question.intent?.kind === 'approval'`），超时或失联时抛出非 `NO_PROVIDER` / `ASK_TIMED_OUT` 拒绝异常阻断轮次。
   - **登录与验证码强制接管（`request_human_takeover`）**：注册显式工具 `request_human_takeover`，并通过 `ctx.systemPrompt.context` 注入高优先级操作与合规指令（同时覆盖 Windows/macOS 原生 `computer-use.md` 的验证码默认描述，并为无内置提示词的 Linux `cua-driver-mcp` 提供完整 GUI 操作与接管规范）：遇到账号登录、扫码、双因素认证或任何图形/滑块/点选验证码时，必须调用 `request_human_takeover` 挂起任务至 `awaiting_takeover`，禁止模型尝试自行识别或点击验证码。

---

## 3. 核心业务治理与运行机制

### 3.1 服务账号全链路隔离、身份头适配与三员分立权限

1. **账号模型约束**：`users` 表新增 `account_kind`（`'human' | 'service'`）与 `owner_user_id`。创建 `account_kind = 'service'` 账号时强制约束：`email = NULL`、`password_hash = NULL`、`source = NULL`、`external_id = NULL`、`role = 'member'`，禁止交互式登录与管理台提权；必须绑定活跃自然人责任人（`owner_user_id`），支持关联归属 `department_id` 与自定义 `user_attributes`（如系统编码、成本中心）。
2. **既有全表查询隔离清单**：以下路径显式追加 `account_kind = 'human'` 过滤：
   - OIDC、IM SSO 与账号密码登录（`resolvePerson`、`OIDC_MATCH_ATTRIBUTE` 属性匹配、`passwordLogin`）；
   - 通讯录目录同步的本地账号接管与最后一名管理员保护；
   - 管理员应急恢复 CLI（`recover-admin`）；
   - 管理台普通成员列表、CSV 导入导出、改密与角色变更接口（`/admin/api/users/*`）；
   - 概览侧栏在职成员数（`counts.members`）与知识空间触达人数（`reachCount`）；
   - 默认员工配额规则回退（`scope_type = 'member_default'`，服务账号由专属 `scope_type = 'user'` 或部门/租户配额独立管控）；
   - 全员可见市场资源继承（`market.forPerson` 与 `mcp-proxy.ts` 的 `personCanUseMcp` 对服务账号不自动授予 `distribution = 'everyone'` 的 MCP 与 Skill；服务账号仍经 `store.profilesFor` 继承组织级 `target_type = 'tenant'` 场景包中的 `tools.deny`、`plugins.blocked` 与租户安全基线，业务所需模型/MCP/Skill 均通过显式绑定的场景包授予）。
3. **代理 MCP 身份头（`identityHeaders`）兼容规则**：在 `apps/server/src/mcp-proxy.ts` 渲染上游身份头模板时，新增 `{{ user.account_kind }}` 与 `{{ user.owner_id }}` 变量支持；当管理台将包含 `required: true` 且引用 `{{ user.email }}` 的代理 MCP 绑定至服务账号场景包时，若该服务账号未在 `user_attributes` 配置对应替代头属性，保存校验阶段直接提示管理员补齐属性或改用非个人邮箱身份头，避免运行期 `400` 拒绝。
4. **三员分立（`three_admin_mode`）权限映射与责任人离职级联**：
   - 对齐 `apps/server/src/app.ts` 的 `AdminCapabilities`：
     - **系统管理员（`canManageSystem`）**：管理服务账号创建/移交、Runner 节点与注册令牌、组织级 `scheduled_jobs` 配置、托管 Web 工作区运维与常规运行调度；
     - **安全管理员（`canManageSecurity`）**：配置任务安全档位基线、高危工具审批策略、紧急吊销异常 Runner 节点与强制中止违规 `TaskRun`；
     - **审计员（`canViewAudit`）**：只读查阅 `task_runs`、`task_run_events`、`approval_requests` 与 noVNC 接管哈希链审计记录，禁止创建/触发任务、提交审批决策或接入实时 noVNC 控制台。
   - 自然人责任人执行 `offboard` 停用前若未预先移交名下服务账号，服务端自动暂停关联的全部 `scheduled_jobs`（`enabled = 0`），将待决业务审批单转交当前活跃系统管理员（三员分立下为 `sysadmin`，常规模式下为 `admin`）并向 `secadmin` 记录高危审计事件。

### 3.2 部门隔离 Runner 池、双层交集权限收窄与网关双分支鉴权

1. **部门级作用域与标签匹配**：
   - `runners` 与 `runner_tokens` 支持可选 `department_id`：`department_id IS NULL` 代表租户级公共执行池；`department_id IS NOT NULL` 代表部门私有执行池（如财务内网服务器），服务端调度 `/v1/runner/poll` 时强制校验待领任务的执行账号 `department_id` 归属该 Runner 所在部门（或其子部门），防止其他部门通过填写相同 `runner_labels` 将代码调度至私有内网主机执行。
2. **双层交集最小权限收窄与网关运行级密钥鉴权**：
   - `scheduled_jobs` 与 `task_runs` 支持声明任务范围收窄字段（`allowed_models_json`、`default_model`、`allowed_mcp_ids_json` 默认 `'[]'`、`allowed_skill_ids_json`、`allowed_kb_space_ids_json` 默认 `'[]'`、`security_profile` 默认 `'strict'`），以执行账号有效场景包权限与全局禁用策略为上限，严格取交集收窄：
     - **执行面合成裁剪**：`/v1/runner/poll` 合成单次运行级 `DesiredState` 时，按交集裁剪 `models`、`mcp`（含代理型与 `stdio` MCP）、`skills`（以 `skillBlobs: false` 内联输出裁剪后文件，免除 `device_id` 绑定的 `skill_device_tokens` 依赖）及 `knowledge.spaces`；有效模型交集为空时 fail-closed 拒绝派发并标记 `failed`；有效知识空间交集为空时省略 `state.knowledge` 且不签发知识库令牌。
     - **控制面双分支鉴权与硬拦截**：扩展 `apps/server/src/proxy.ts` 的 `authenticateDeviceKeyDetailed`（同步覆盖 `mcp-proxy.ts`）：
       - 分支一（`k.device_id IS NOT NULL AND k.run_id IS NULL`）：执行既有活跃设备与 `verifyAndTouchDeviceSession` 校验；
       - 分支二（`k.run_id IS NOT NULL`）：关联 `task_runs` 校验运行处于活跃租约期（`status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover') AND lease_expires_at > $now`），免除客户端 `sessions` 表空闲检查，同时读取固化在 `proxy_keys` 上的 `allowed_models_json` 与 `allowed_mcp_ids_json` 执行前置硬校验（越界请求直接返回 `400 model_not_allowed` / `403 mcp_not_allowed` 并记入带 `run_id` 的审计与拒绝账本），随后进入网关硬 DLP 扫描与计量记账。LiteLLM 模式下同步向 `gateway.issue` 传入裁剪后的模型白名单。运行级知识库凭据独立存于 `kb_run_tokens` 并按 `allowed_space_ids_json` 二次校验空间权限。
   - **短期凭据吊销与精确归因**：任务结束、取消或租约超时回收时立即删除对应运行级 `proxy_keys` 与 `kb_run_tokens`；`gateway_requests` 与 `mcp_requests` 按 `run_id` 实时归集 Token、费用与代理 MCP 调用数，任务收尾排空计量队列后汇总写入 `task_runs`。
3. **带引用保护的独立产物 CAS 池（`artifact_blobs`）与知识库归档**：
   - 运行交付物与审批截图独立存储于 `artifact_blobs` 表及 `DSMATRIX_ARTIFACTS_DIR`（`/data/artifact-blobs`）目录，与企业知识库 `kb_blobs` 物理隔离，包含 `last_referenced_at` 时间戳列。重复上传已有 SHA-256 产物时刷新 `last_referenced_at`；`apps/server/src/retention.ts` 按 `DSMATRIX_RUN_RETENTION_DAYS`（默认 `90` 天）分批清理过期 `task_runs`、`task_run_events`、`task_run_artifacts` 及超过 1 小时未被引用的孤儿 `artifact_blobs`，消除并发上传与后台 GC 的竞态误删。
   - 任务配置 `archive_kb_space_id` 与 `archive_kb_prefix` 时，保存阶段校验配置人对目标前缀具备 `maintain` 权限；任务成功后将交付文件按 `<archive_kb_prefix>/<YYYY-MM-DD>/<run_id>/<rel_path>` 写入知识空间避免重名覆盖。
4. **副作用重试边界与告警策略**：无头任务默认 `max_attempts = 1`（防止执行非幂等外部操作的任务在节点闪断后静默重跑产生重复副作用；管理员仅对纯只读或幂等任务显式配置 `max_attempts > 1`）。IM 告警默认 `on_failure`，可选 `always`。

### 3.3 Web 工作台演进、容器零信任网络与 `/app/:workspaceId/*` 反向代理规范

- **步骤 2.1（Linux 无桌面服务端 CLI）**：提供 Linux 版 `dsmatrix` CLI，支持 `dsmatrix login`（设备码授权 `/v1/auth/device-code`）与 `dsmatrix web`（拉起受 `@dsmatrix/runtime-reconciler`、`src/workbench-plugin` 与 `@dsmatrix/plugin-enterprise-host` 托管的 `dsh --profile web`）。
- **步骤 2.2（中心化按需容器托管网关）**：
  - **编排特权分离、OCI Runtime 与硬资源配额**：`apps/server` 通过内部鉴权接口调用独立最小权限编排服务 `packages/orchestrator`（或 Kubernetes API）管理单用户容器；支持 `DSMATRIX_CONTAINER_RUNTIME`（默认 `runc`，共享宿主机生产环境推荐 `runsc` 即 `gVisor`）；强制施加单容器资源上限（默认 `cpus = 2`、`memory = 2 GiB`、`pids_limit = 256`、持久卷 `disk_quota_bytes = 2–5 GiB`）及宿主机最大活跃容器数并发上限（超限时排队提示）。
  - **零信任执行网络隔离**：所有由 `packages/orchestrator` 拉起的 Web 容器、虚拟桌面容器以及 Compose 中的 `dsmatrix-runner` 必须接入专用隔离网络 `dsmatrix-exec-net`，禁用容器间东西向通信（Docker `com.docker.network.bridge.enable_icc: "false"` / Kubernetes `NetworkPolicy` 拒绝 Pod 间互访），阻断访问 `postgres:5432`、`litellm:4000`、`orchestrator` 管理端口与 `169.254.0.0/16` 云元数据地址，仅允许连接 `apps/server` 公开网关端口及企业白名单外部网络。
  - **静默 Scale-to-Zero 与多源事件唤醒**：实例连续空闲超期且无在途任务时停止容器保留持久卷（状态置为 `sleeping`）。管理服务端统一调度器扫描 `scheduled_jobs` 中关联 `sleeping` 工作区且 `source_kind = 'personal_synced'`、`enabled = 1`、距 `next_run_at` 30–60 秒内的活跃个人定时任务，以及控制面收到的外部企业 IM 投递事件与远程派单，主动调用 `packages/orchestrator` 唤醒容器完成执行。
  - **`/app/:workspaceId/*` 反向代理 8 项硬性规则**：
    1. 转发至容器前剥离 `/app/:workspaceId` 前缀，容器仅接收 `/`、`/api`、`/api/remote.mux`、`/plugins` 等根路径；
    2. 浏览器访问无末尾斜杠的 `/app/:workspaceId` 时返回 `308` 重定向至 `/app/:workspaceId/`，保证前端 `<base href="./">` 相对资源解析正确；
    3. 原样透传浏览器 `Host` 头，容器启动显式携带 `--trusted-host <external-host>`；
    4. 容器启动显式携带 `--no-open` 与 `--public-url <external-origin>/app/<workspaceId>/`，关闭容器内浏览器唤起并修正 `DSH_WEB_URL`；
    5. 对剥离前缀后的 `/api/remote.mux` 透传 `Upgrade` 与 `Connection` 头支持 WebSocket；
    6. 将容器响应中 `Set-Cookie` 的 `Path=/` 重写为 `Path=/app/:workspaceId/`（HTTPS 入口同步强制附加 `Secure`），隔离同域多用户 Cookie；
    7. 容器内 `dsh --profile web` 绑定容器网卡具体 IP 字面量（上游 `WebServer` 拒绝通配地址 `0.0.0.0` 与 `::`）；
    8. **唤醒过渡页与实时会话吊销联动**：当目标工作区处于 `'sleeping'` 或 `'starting'` 状态时，反向代理触发唤醒并对页面导航请求返回遵循 `--dsw-*` 语义令牌与 `style-src 'self'` CSP 的双语唤醒进度页（就绪后自动刷新进入工作台），消除冷启动期间的 `502` 报错；当用户在控制面登出、会话空闲过期或被停用时，服务端立即主动关闭该会话关联的反向代理 WebSocket 流并经控制桥通知容器销毁对应 `PeerScope`。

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
   - **主动前置风险审批**：涉及敏感业务 MCP 调用、外发动作、文件删除或 `approval-required` 模式下的桌面操控时，由 `@dsmatrix/plugin-enterprise-host` 在 `tools/pre-execute` 与双审批瀑布拦截并附带现场截图创建 `approval_requests`，推送至工作台与企业 IM 审批卡片。
   - **登录与验证码人工接管**：遇到第三方系统登录、扫码、双因素认证或任何图形/滑块/点选验证码时，模型调用 `request_human_takeover` 将任务置为 `awaiting_takeover`。云端 Linux 虚拟桌面按需开启受服务端鉴权保护的 HTML5 noVNC WebSocket 代理（`/v1/computer-nodes/:id/vnc`），仅限任务发起人或授权业务审批人在 `awaiting_takeover` 窗口期内接入（`auditor` 角色禁止接入）；接管开始、结束、操作人与超时断开全程写入 `audit.ts` 哈希链审计，人工确认恢复或超时后立即切断 WebSocket 并关闭容器内 VNC 会话。真实物理电脑节点仅回传只读截图通知机主在本地或企业既有堡垒机处理后点击恢复，客户端与服务端均不提供物理机反向键鼠注入通道。

---

## 4. 数据模型迁移与协议扩展

数据库迁移严格遵循 [ADR-0005](adr/0005-portable-storage-tenant-id.md)：租户域业务表均含 `tenant_id`，兼容 PostgreSQL 与 SQLite 可移植 SQL 子集（`BIGINT` 毫秒时间戳、`INTEGER` 0/1 布尔值、JSON 文本列），编号顺延在 `v2.2.0` 代码库 `Migration 35` 之后。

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
  security_profile TEXT NOT NULL DEFAULT 'strict',
  dsh_session_id TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,                        -- 'queued' | 'leased' | 'running' | 'awaiting_approval' | 'awaiting_takeover' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled'
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  lease_token TEXT,
  lease_expires_at BIGINT,
  lease_heartbeat_at BIGINT,
  exit_code INTEGER,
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
  format_version INTEGER NOT NULL DEFAULT 0,   -- 'ledger' 填上游版本号；'ops' 固定为 0（禁止 NULL 确保唯一索引幂等）
  seq BIGINT NOT NULL,                         -- 'ledger' 填上游 event.seq；'ops' 填进程内单调递增正整数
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
2. 多 Worker 并发调用 `/v1/runner/poll` 抢占队列时显式使用 `db.transaction(work, { isolation: 'read_committed' })`。对于关联 `job_id` 的任务，在事务内先对父任务行执行标准 SQL 行级写锁更新（`UPDATE scheduled_jobs SET updated_at = updated_at WHERE tenant_id = $1 AND id = $2`），再查询该 `job_id` 当前在途运行数（`status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')`）严格小于 `max_concurrency`，随后执行带状态条件（`WHERE tenant_id = $1 AND id = $2 AND status = 'queued'`）的原子 `UPDATE` 写入 `lease_token` 并递增 `attempt`——全程不依赖数据库引擎专有锁函数，在 PostgreSQL 与 SQLite 下保持一致行为。
3. 到期 `scheduled_jobs` 派生采用乐观条件更新（`UPDATE scheduled_jobs SET next_run_at = $next, last_run_at = $now, updated_at = $now WHERE tenant_id = $1 AND id = $2 AND enabled = 1 AND next_run_at = $expected`）；若 `overlap_policy = 'skip'` 且活跃运行数已达 `max_concurrency`，仅推进 `next_run_at` 并记录跳过审计日志。
4. 所有 `/v1/runner/runs/:id/*` 事件、产物与完成状态回写接口强制校验当前活跃 `lease_token`，阻断旧租约迟到请求覆写。
5. `TaskRun` 处于 `awaiting_approval` 或 `awaiting_takeover` 期间，执行节点继续定时上报心跳延长 `lease_expires_at`；挂起过期由 `approval_requests.expires_at` 独立裁决，不触发僵尸租约重派。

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
| `PROTOCOL_VERSION = 14` | 阶段一 | `DesiredState.telemetry`（上报端点与批量策略） | `/v1/runner/register`、`/v1/runner/poll`、`/v1/runner/runs/:id/heartbeat`、`/v1/runner/runs/:id/events`、`/v1/runner/runs/:id/artifacts`、`/v1/artifacts/:id` | `/admin/api/service-accounts/*`、`/admin/api/runners/*`、`/admin/api/schedules/*`、`/admin/api/runs/*` |
| `PROTOCOL_VERSION = 15` | 阶段二 | `DesiredState.preferences`（手动插件、默认模型与 UI 偏好快照） | `/v1/auth/device-code`、`/v1/preferences`、`/v1/sessions/index` | `/app/:workspaceId/*`（托管 Web 实例认证反向代理与唤醒过渡页）、`/admin/api/workspaces/*` |
| `PROTOCOL_VERSION = 16` | 阶段三 | `DesiredState.cua.mode`（`'disabled' \| 'approval-required' \| 'enabled'`）、`ProfileSpec.schedule`（`{ personalEnabled?: boolean }`） | `/v1/computer-nodes`、`/v1/runs`、`/v1/runs/:id`、`/v1/runs/:id/cancel`、`/v1/schedules`、`/v1/approvals/*`、`/v1/approvals/:id/screenshot`、`/v1/computer-nodes/:id/vnc`、`/v1/im/:provider/webhook` | `/admin/api/approvals/*`、`/admin/api/im-bindings/*` |

**向后兼容裁剪规则（`ResolvedComposeCapabilities`）**：

- `packages/protocol/src/desired-state.ts` 对顶层与 `cua` 子对象执行 `onlyKeys` 闭世界校验。`apps/server/src/compose.ts` 在 `resolveComposeCapabilities(protocol)` 中：
  - 对 `protocol < 14` 剥离 `telemetry`；
  - 对 `protocol < 15` 剥离 `preferences`；
  - 对 `protocol < 16` 剥离 `cua.mode`，当 `cua.mode === 'disabled'` 时降级输出 `{ disabled: true }`，其他模式在未命中 `denyCapabilities: ['desktop-automation']` 时省略 `cua.mode`。
- `ProfileSpec.schedule` 在 `packages/protocol/src/profile.ts` 的 `validateProfileSpec()` 中单独解构校验，`mergeProfiles` 采用非对称限制合并（任一上层显式设置 `personalEnabled: false` 即锁定关闭）。

---

## 5. 仓库包结构、分阶段交付计划与测试策略

### 5.1 工作区包结构与部署镜像规划

将新增工作区包控制在 4 个高内聚纯 Node 包，复用既有 `src/workbench-plugin` 与 `packages/security-policy`：

| 路径 | 类型 | 所属阶段 | 主要职责 |
|---|---|---|---|
| `packages/runtime-reconciler` | 纯 Node 库 | 阶段一 | 多 Profile 期望状态对账、凭据非空过滤与 `0o600` 写入、插件 `- insert:` 注入、PTC `disableNodeApi` 联动与 YAML `!js` 解析 |
| `packages/runner` | 纯 Node CLI / 守护进程 | 阶段一 | 节点注册、心跳、任务拉取、无密钥环凭据密封、单次运行独立 `dsh-home` + `work` 隔离、父进程本地控制桥与 `dsh` 子进程监护 |
| `packages/enterprise-host-plugin` | 纯 Host Cordis 插件 | 阶段一至三 | 模块化承载 `auth`（阶段二）、`telemetry`（阶段一）、`scheduleSync`（阶段二）、`remoteApproval`（阶段三），零 Client 代码与零 `@deepseek-ai/*` 静态导入 |
| `src/workbench-plugin`（演进） | 双端 Cordis 插件 | 阶段二 / 三 | 在保留端侧安全护栏的基础上，支持纯浏览器 Web 挂载、父进程本地控制桥通信、跨端会话目录、成员远程派单与审批卡片 |
| `packages/orchestrator` | 独立最小权限代理服务 | 阶段二 | 隔离容器运行时特权，按白名单镜像、禁东西向网络（`dsmatrix-exec-net`）、CPU/内存/磁盘配额与可配置 OCI Runtime（`runc` / `runsc`）启停单用户容器 |
| `deploy/Dockerfile.runner` | 容器镜像 | 阶段一 | 基于应用 7 份 `upstream-patches/` 的 `dsh` 构建产物打包，锁定安装 `Python 3.12`（置于 `PATH` 首位）、Node 办公依赖（配置 `NODE_PATH`）、LibreOffice headless、`poppler-utils` 与中文字体 |
| `deploy/Dockerfile.virtual-desktop` | 容器镜像 | 阶段三 | 基于 `Dockerfile.runner` 运行 `profiles/web`，多阶段固定源码 Tag 与 SHA-256 编译安装 `/usr/local/bin/cua-driver`，叠加 Xvfb、轻量窗口管理器、Chromium 与仅绑定 `127.0.0.1` 的 X11VNC/websockify |

### 5.2 分阶段交付清单与验收条件

| 阶段 | 交付范围 | 验收条件 |
|---|---|---|
| **阶段一：定时调度与隔离无头执行** | 1. `Migration 36` 与 `PROTOCOL_VERSION = 14`（含部门级 `runners`、`artifact_blobs.last_referenced_at`、`kb_run_tokens`、`proxy_keys` 运行级收窄列、`authenticateDeviceKeyDetailed` 双分支鉴权、`task_run_events` 非空序号唯一约束与 `retention.ts` 运行清理）；<br>2. 管理台服务账号、Runner 令牌（含部门作用域）、定时任务与运行详情视图（遵循三员分立权限）；<br>3. `packages/runtime-reconciler`、`packages/runner`（单次运行独立 `dsh-home` + `work` 隔离、`DSH_TELEMETRY_DISABLED=1`、`--approval-policy never`）、`packages/enterprise-host-plugin`（`telemetry` 子模块）；<br>4. `deploy/Dockerfile.runner`（含 Python 3.12 + Node + LibreOffice + Poppler）接入 `deploy/docker-compose.yml` 受限执行网络。 | 无桌面端在线时，管理台创建绑定服务账号的定时任务，`dsmatrix-runner` 在独立瞬态 `dsh-home` 与 `work` 目录执行任务并在结束后完整销毁目录（后序其他部门任务无法读取前序会话或知识文件）；跨部门任务无法被其他部门私有 Runner 领取；运行级密钥与内联 Skill Bundle 正常生效，越界调用模型/MCP/知识空间在执行面与网关层双双拦截并记入 `run_id` 审计；`tool-document` 与 `present` 正常产出 PDF/Office 文件至 `artifact_blobs`，经知识库 GC 后仍可鉴权下载；`ops` 事件重传幂等零重复；`SIGTERM` 超时准确标记 `timed_out`。 |
| **阶段二（2.1）：无桌面服务器 Web CLI** | 1. `Migration 37` 中 `user_preferences`、`session_catalog` 与 `PROTOCOL_VERSION = 15`；<br>2. 设备码登录流（`/v1/auth/device-code`）与 Linux 无密钥环凭据密封；<br>3. 演进 `src/workbench-plugin`（纯浏览器兼容 + 本地控制桥通信）与 `packages/enterprise-host-plugin`（`auth` 子模块）；<br>4. 桌面客户端接入 `user_preferences` 与 `session_catalog` 同步。 | 在无 GUI Linux 服务器执行 `dsmatrix login` 与 `dsmatrix web` 后，浏览器经企业身份认证进入 Web UI 与「企业工作台」；`plugin_manager` 模型工具默认被拦截；父子进程并发切换订阅与刷新令牌零 `session.refresh_reused` 报错；同一账号桌面端与 Web 端偏好及轻量会话目录实时同步。 |
| **阶段二（2.2）：中心化按需托管 Web 平台** | 1. `Migration 37` 中 `web_workspaces` 与 `packages/orchestrator`（支持 `runc` / `runsc`、内存/CPU/磁盘配额与 `dsmatrix-exec-net` 东西向隔离）；<br>2. `/app/:workspaceId/*` 反向代理（满足全部 8 项规则，含 `--no-open`、`--public-url`、双语唤醒过渡页与登出实时断连）；<br>3. 挂载 `packages/enterprise-host-plugin`（`scheduleSync` 子模块，严格区分 `status === 'active'` 的 `scheduledAt`）；<br>4. 休眠容器定时唤醒与静默回收联动。 | 管理服务端零 `docker.sock` 挂载，员工 SSO 登录后展示唤醒过渡页并自动进入隔离的 `dsh --profile web` 容器（容器内无法探测 `postgres:5432` 或其他员工容器）；闲置超期自动休眠保留磁盘数据；已暂停或已结束的个人定时任务不会误唤醒休眠容器，活跃定时任务到期前自动唤醒容器完成投递；控制面登出或停用账号后，已打开的浏览器 WebSocket 连接被立即强制切断。 |
| **阶段三：自主电脑节点、成员派单与审批接管** | 1. `Migration 38` 与 `PROTOCOL_VERSION = 16`（含 `cua.mode` 兼容裁剪、成员侧 `/v1/runs` / `/v1/computer-nodes` / `/v1/schedules` API 与 `im_channel_bindings`）；<br>2. `deploy/Dockerfile.virtual-desktop`（固定编译 `/usr/local/bin/cua-driver` + `cua-driver-mcp`）与限时鉴权 noVNC 代理；<br>3. 桌面客户端「专职执行节点模式」、日常办公机保护策略与工作台「执行与审批」界面；<br>4. `packages/enterprise-host-plugin`（`remoteApproval` 子模块：`tools/pre-execute` 主动拦截 + 双瀑布 + `request_human_takeover`）与企业 IM 回调路由。 | 普通成员在 Web 工作台、桌面工作台或企业 IM 向个人云端虚拟桌面或绑定的物理主机派发多步骤任务，关闭网页后持续执行；`cua-driver-mcp` 桌面动作与敏感业务 MCP 调用在 `tools/pre-execute` 被主动挂起并推送带脱敏参数与截图的审批卡片；遇到登录或图形验证码时模型调用 `request_human_takeover` 进入 `awaiting_takeover`，仅发起人或授权审批人可接入限时 noVNC（`auditor` 接入被拒），恢复或超时后立即断开画面流并写入哈希链审计。 |

### 5.3 自动化测试与上游升级门禁

全量测试禁用函数或对象级 Mock，统一启动真实数据库、真实辅助进程、真实上游 Loader 树与 Playwright 浏览器环境：

1. **上游 Cordis 服务契约集成检查（`scripts/check-upstream-cordis-seams.mjs`）**：在真实 `upstream/deepseek-harness` Loader 树（同时覆盖 `headless` 与 `web` 的 `standard` / `ptc` Preset）挂载 `src/workbench-plugin`、`@dsmatrix/plugin-knowledge` 与 `@dsmatrix/plugin-enterprise-host`，实测校验：
   - `ctx.typert.register`、`'connection.authentication'`、`'webserver/request'`、`ctx.deviceHub.bindLogin` 与 `peer.dispose()` 实时断连；
   - `'session-telemetry/record'` 脱敏瀑布与 `'deliverables/presented'` 捕获；
   - `ctx.schedule.catalog()`（核验 `scheduledAt` 与 `status` 枚举）及 `ctx.schedule.edit()` 异常/错误码处理；
   - `tools/pre-execute` 主动触发审批、`'approval/request'`、`'user-questions/request'`、`request_human_takeover` 工具注册与 `plugin_manager` / `schedule_*` 真实工具名禁用。
2. **架构边界静态门禁（扩展 `scripts/check-architecture-boundaries.mjs`）**：将 `packages/runtime-reconciler`、`packages/runner`、`packages/enterprise-host-plugin`、`packages/orchestrator` 纳入扫描与 `UNBOUND_METHOD_TSCONFIGS` 检查，强制校验纯 Node 包零 `electron` 引用、Client 代码零 `node:*` 引用、Host 插件零 `@deepseek-ai/*` 与 `zod` 静态导入，以及 `upstream-patches/patch-manifest.json` 补丁预算零新增。
3. **端到端（E2E）集成验收**：
   - **阶段一**：基于真实 PostgreSQL 与 SQLite 双引擎运行——验证服务账号全路径隔离、MCP `identityHeaders` 校验、三员分立（`sysadmin` / `secadmin` / `auditor`）接口权限、跨部门私有 Runner 防越权领取、可移植行锁 `max_concurrency` 门控、`authenticateDeviceKeyDetailed` 运行级密钥鉴权与网关硬 DLP 联动、瞬态 `dsh-home` 销毁无残留、`task_run_events` 中 `ops` 记录重传幂等、`artifact_blobs` 在 `runRetention` 期间的并发上传安全，以及 `LibreOffice` + `Poppler` 文档工具产出。
   - **阶段二**：启动真实 `packages/orchestrator` 与 `dsmatrix web` 容器——验证无密钥环凭据密封、控制桥串行刷新 Token、`/app/:workspaceId/*` 8 项反代规则（含唤醒过渡页、`308` 跳转、Cookie `Path` 隔离、登出即时断开 WebSocket）、`dsmatrix-exec-net` 阻断跨容器与数据库端口直连、活跃/暂停个人定时任务的精准休眠唤醒区分，以及 `session_catalog` 跨端同步。
   - **阶段三**：启动真实 `Dockerfile.virtual-desktop`（含真实 `cua-driver` 二进制与 Xvfb）及 Playwright（使用精确角色与语义选择器）——验证普通成员从工作台与本地 IM 协议桩派发远程任务、GUI 串行队列、`tools/pre-execute` 主动拦截 `mcp__cua-driver-mcp__*` 推送截图审批卡片、`request_human_takeover` 期间 noVNC 鉴权接入（含 `auditor` `403` 拒绝）及恢复后强制断流与哈希链审计完整性。

---

## 6. 前提条件、安全边界与工程风险

1. **单用户容器隔离、网络围栏与主机资源密度前提**：上游 `@deepseek-ai/dsh-web-app` 单进程绑定单一 `$DSH_HOME` 并具备进程级命令执行能力，多员工共用中心化 Web 工作台时必须按用户隔离容器与持久卷，且管理服务端禁止挂载 `/var/run/docker.sock`。单个活跃 Web 容器常驻内存约 `350–700 MiB`，私有化宿主机须按并发在线人数规划内存容量并配置 `packages/orchestrator` 的最大活跃容器阈值与静默休眠时间；持久卷容量硬限制依赖底层 XFS `pquota` 或 Kubernetes PVC 配额；多员工共享宿主机生产环境需启用 `DSMATRIX_CONTAINER_RUNTIME=runsc`（`gVisor`）并配置 `dsmatrix-exec-net` 禁东西向网络策略。
2. **共享无头节点瞬态目录与非幂等重试边界**：共享 `dsmatrix-runner` 跨多个服务账号执行代码，每次运行必须使用独立的瞬态 `dsh-home` 与 `work` 目录并在退出后完整销毁，禁止多任务共用持久 `$DSH_HOME`。对于包含外部系统写操作、消息发送或业务变更的任务，`max_attempts` 必须保持为 `1`，租约异常中断后转由人工确认补跑，避免自动重跑引发外部副作用重复发生。
3. **Linux 双栈办公环境、`cua-driver` 二进制与无密钥环密封前提**：既有桌面离线运行时包（[ADR-0010](adr/0010-agent-runtime-pack.md)）仅面向 `win-x64` 与 `mac-arm64`。Linux Runner 镜像必须在构建期锁定安装 `Python 3.12`、Node 办公依赖、LibreOffice headless、`poppler-utils` 与中文字体；虚拟桌面镜像必须额外固定源码版本与校验和构建 `/usr/local/bin/cua-driver` 二进制。无图形密钥环的 Linux 服务器与容器必须通过外部注入 32 字节主密钥或 `systemd-creds` 密封长期节点私钥。
4. **GUI 串行互斥、主动前置审批与验证码合规边界**：单个图形桌面同一时刻仅允许单一 CUA 会话操作焦点窗口；由于 `cua-driver-mcp` 与常规业务 MCP 工具不会自行触发上游 `'approval/request'`，所有受控动作必须在 `tools/pre-execute` 瀑布主动拦截并发起远程审批。模型遇到第三方系统登录、双因素认证或任何类型人机验证码时，必须通过 `request_human_takeover` 挂起交由人工处理；noVNC 通道仅在 `awaiting_takeover` 窗口期内对授权操作人开放并全程审计，物理电脑节点不提供任何反向键鼠远控功能。
5. **双 CAS 存储池隔离与事件容量治理**：运行交付物与审批截图独立存于带 `last_referenced_at` 宽限期保护的 `artifact_blobs`，与知识库 `kb_blobs` 隔离；遥测采集仅持久化已提交的 `SessionEvent` 与关键 `ops` 事件（过滤流式增量帧），并由服务端 `retention.ts` 按 `DSMATRIX_RUN_RETENTION_DAYS` 定期分批清理历史运行事件与未引用产物，防止数据库与磁盘无界增长。
6. **鸭子类型契约与上游实验包演进风险**：端侧与宿主插件采用运行时鸭子类型访问 Cordis 服务以维持零静态耦合，且 `computer-use-cua-driver-mcp`、`browser-use-*`、`liveshare` 等包位于上游 `packages/experimental/` 目录；所有实验包配置键收敛于 `@dsmatrix/runtime-reconciler` 单一映射层，并依赖 `scripts/check-upstream-cordis-seams.mjs` 在每次上游子模块更新时执行真实 Loader 挂载门禁校验。
