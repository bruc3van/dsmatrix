# 企业安全护栏与网关防泄漏（阶段一）技术设计

- 日期：2026-12-24（最近同步：2027-01-01）
- 状态：阶段一已落地并演进至 `v2.3.0`（`PROTOCOL_VERSION = 20`）；阶段二（语义审查、传输层连接绑定 SSRF、完整 Shell AST、本地审计检索 UI 与自定义规则编辑器）待实施（归属 [roadmap.md](../roadmap.md) P1）
- `v2.3.0` 阶段一增量演进：将 `.env` 读/写/删保护拆分为独立开关 `protectEnvFiles`（`packages/security-policy/src/catalog.ts`）；个人模式新增防篡改跨重启只读白名单 `security-trusted-allowances.json`（`src/workbench-plugin/host/security/trusted-allowances.ts`），企业模式由服务端强制 `locked: true` 单一事实来源；新初始化租户默认开启云端网关 DLP 仅审计模式（`action: 'audit'`）；命令与 DLP 归一化拆出 `command-inline.ts` 与 `dlp-normalize.ts`（覆盖 `xargs`/`find -exec`/`python -c`/`node -e` 与零宽字符拆分）；服务端路由与控制台分别迁至 `apps/server/src/routes/security.ts` 与 TypeScript `apps/console/src/page-security.ts`。
- 关联文档：[ADR-0002](../adr/0002-desired-state-reconciliation.md)、[ADR-0003](../adr/0003-signatures-and-device-proof.md)、[ADR-0004](../adr/0004-hard-and-soft-controls.md)、[ADR-0005](../adr/0005-portable-storage-tenant-id.md)、[desktop-client-architecture.zh.md](../desktop-client-architecture.zh.md)、[enterprise.zh.md](../enterprise.zh.md)、[security-compliance.zh.md](../security-compliance.zh.md)、[ui-design-guide.md](../ui-design-guide.md)

---

## 1. 背景、威胁模型与架构原则

### 1.1 DSMatrix 现有安全基线与阶段一范围

DSMatrix 已具备组织 Ed25519 签名与公钥固定、设备请求证明、服务端托管上游真实密钥、单设备虚拟密钥、周期配额并发限流与租户级哈希链审计能力（见 [ADR-0003](../adr/0003-signatures-and-device-proof.md) 与 [ADR-0004](../adr/0004-hard-and-soft-controls.md)）。上游 DeepSeek Harness（`dsh`）已默认启用基于操作系统的进程写入沙箱（macOS Seatbelt、Linux bwrap/Landlock、Windows ACL）及 `SandboxedFileSystem` 工作区写入围栏，仍存在以下能力缺口：

1. 内置模型网关与远程 MCP 代理缺少请求及响应内容级敏感信息检测、脱敏与阻断机制。
2. 工具策略停留在扁平工具禁用列表（`tools.deny`），缺少覆盖桌面预置全量工具的能力域基线、分组授权、PTC（`run_code`）宿主 Node API 封锁联动与非托管 MCP 禁用闭环。
3. 上游文件系统沙箱放行全部读取操作，缺少面向敏感凭据目录的读取防护、工具参数级路径校验及目录搜索结果的后置路径过滤。
4. 缺少面向间接提示词注入与高危 Shell 调用的确定性拦截、覆盖全量工具分支的输出敏感清洗及统一安全事件审计。

**阶段一交付范围**：服务端内置网关硬 DLP（敏感信息防泄漏）、分层工具能力域模型（含宿主管理与计划任务能力域）、端侧确定性软护栏（敏感路径读取防护与搜索结果过滤、MITRE ATT&CK 命令词法与风险分类、`web_fetch` 域名与明文 HTTP 检查、工具输入输出保结构 DLP 清洗、PTC `disableNodeApi` 与权限预设锁定联动）、双模式热重载、哈希链审计扩展以及控制台与工作台的收敛界面。

**阶段二演进范围**：基于独立审查模型的语义行为审查与工具返回间接提示词注入检测、传输层连接绑定 SSRF 防护（自定义 `undici` `connect.lookup`）、完整 Shell AST 语法分析、本地历史审计检索界面以及细粒度自定义规则编辑器。

### 1.2 两类威胁模型与管控边界

依据 [ADR-0004](../adr/0004-hard-and-soft-controls.md)，本设计显式区分两类威胁模型与信任边界：

| 威胁模型 | 防护对象 | 强制执行位置 | 失效策略 |
|---|---|---|---|
| **威胁模型 A**：对抗不可信终端或本地恶意用户 | 防止真实上游密钥泄漏、阻止越权模型与代理 MCP 调用、限制出站敏感数据流转、确保审计记录防篡改 | 服务端内置网关（`/llm/v1`、`/mcp/:id`，`DSMATRIX_GATEWAY=direct` 模式）与租户数据库 | **按模式分级**：`redact` / `block` 强制模式在引擎不可恢复故障或审计落库失败时 Fail-closed 返回 `503`；`audit` 观察模式下扫描超时降级放行并写入 `gateway.dlp.scan_timeout` 告警 |
| **威胁模型 B**：对抗间接提示词注入、不可信外部内容与 Agent 误操作 | 降低 Agent 误读本机凭据目录、执行破坏性命令、向非预期域名明文发包、将凭据回显至上下文或会话日志的概率 | 客户端 Cordis 工具流水线与上游 `dsh-sandbox-local`、`dsh-fs-sandbox`、`dsh-ptc-runtime-node` 协同 | 禁止策略直接 `deny`；需确认项依据当前会话审批策略显式决议 |

客户端软护栏运行在用户拥有本地控制权的终端进程中，文档、控制台界面与用户提示均须明确标注管控来源（“服务端网关硬管控”或“本机软护栏”），禁止将客户端护栏表述为防本地管理员绕过的安全边界。服务端网关硬 DLP 仅在 `DSMATRIX_GATEWAY=direct` 内置直连网关模式下生效；外部 LiteLLM 代理模式下网关转发不经过 `apps/server/src/proxy.ts`。

### 1.3 公开行业标准映射

| 安全能力域 | 对应公开标准与规范 | 对应 DSMatrix 既有架构与文件 |
|---|---|---|
| 网关硬 DLP 与响应脱敏 | OWASP Top 10 for LLM Applications (2025) `LLM02: Sensitive Information Disclosure`；NIST SP 800-53 `SI-12` / `SC-28` | [ADR-0004](../adr/0004-hard-and-soft-controls.md)；`apps/server/src/proxy.ts`；`apps/server/src/mcp-proxy.ts`；`src/pro/diagnostics/redactor.ts` |
| 工具能力域与最小权限 | OWASP LLM `LLM06: Excessive Agency`；OWASP Agentic Security Initiative；NIST SP 800-53 `AC-6` | [ADR-0002](../adr/0002-desired-state-reconciliation.md)；`src/pro/enterprise/policy-plugin.ts`；`src/pro/enterprise/reconcile.ts` |
| 命令风险分类与提示注入缓解 | OWASP LLM `LLM01: Prompt Injection`；MITRE ATT&CK（`T1059`、`T1218`、`T1053`、`T1112`、`T1548`、`T1552`） | [ADR-0004](../adr/0004-hard-and-soft-controls.md)；上游 `dsh-tools` 拦截流水线与 `dsh-ptc-runtime-node` |
| 文件边界与符号链接防穿越 | CWE-22（Path Traversal）；CWE-59（Improper Link Resolution）；POSIX `lstat` / `realpath` 语义 | `src/workbench-plugin/host/skill-scanner.ts`；上游 `dsh-fs-sandbox` |
| 出站网络策略与 SSRF 模型 | IETF `RFC 1918`、`RFC 3927`、`RFC 4193`、`RFC 4291`、`RFC 6598`、`RFC 6890`、`RFC 9110`；OWASP SSRF Prevention Cheat Sheet；CWE-918 | `src/pro/diagnostics/redactor.ts`；上游 `dsh-web-fetch-http` |
| 凭据格式与加密脱敏 | RFC 7468（PEM）；RFC 7519（JWT）；RFC 3986（URI Userinfo）；AWS / GCP / GitHub / Slack / OpenAI / Anthropic / 阿里云 / 腾讯云公开密钥前缀规范 | `src/pro/diagnostics/redactor.ts`；`apps/server/src/compose.ts`（`MCP_SECRET_VALUE`） |
| 审计防篡改与三员分立 | NIST SP 800-53 `AU-2`、`AU-3`、`AU-9`、`AU-10` | [ADR-0005](../adr/0005-portable-storage-tenant-id.md)；`apps/server/src/audit.ts`；`apps/server/src/app.ts`（`canManageSecurity`） |

### 1.4 核心工程约束

1. **零新增上游补丁**：保持 `upstream/deepseek-harness` 只读子模块策略，阶段一不新增任何 `upstream-patches/` 补丁。
2. **单一统一端侧插件**：复用现有工作台插件 `src/workbench-plugin/index.ts`（`dsmatrix-workbench`），遵循 `scripts/check-architecture-boundaries.mjs` 约束，不构建独立 `policy-plugin.mjs`。
3. **纯 Node 共享包与多端面隔离**：新建 `packages/security-policy` 为纯 Node / TypeScript 工作区包，禁止引入 `electron` 与 `@deepseek-ai/*` 静态依赖；浏览器端引用工具目录或类型时统一走零 `node:*` 导入的独立纯子入口 `@dsmatrix/security-policy/catalog`；`scripts/build-workbench-plugin.mjs` 在打包期将该共享包自包含内联进 Host 与 Client 产物。
4. **Node 24 可擦除 TypeScript 语法**：`packages/security-policy` 使用本地 `.ts` 相对导入后缀，禁止使用 `enum`、`namespace` 与构造器参数属性，直接通过 `package.json` `exports` 导出 `.ts` 源码入口（与 `packages/protocol` 一致），并纳入根 `tsconfig.json` `include` 接受 `check:architecture` 未绑定方法检查。
5. **无商业签名与驱动依赖**：不引入依赖 Apple Developer ID 商业签名或官方公证的系统扩展（如 NetworkExtension、FileProvider）及内核驱动。

---

## 2. 总体架构与多端拦截流水线

### 2.1 系统分层架构

```mermaid
flowchart TB
  subgraph Shared["共享策略引擎 packages/security-policy"]
    Catalog["catalog.ts 能力域、基线目录与 MCP 命名派生 (浏览器纯子入口)"]
    DLP["dlp.ts 凭据检测与端云隔离加盐 HMAC 脱敏"]
    FileEngine["file-rules.ts 与 path-fence.ts 路径围栏与读保护"]
    CmdEngine["command-rules.ts 轻量 Shell 分词与 MITRE 风险分类"]
    NetEngine["network-rules.ts 域名与 HTTP 策略及 RFC 6890 分类"]
  end

  subgraph Server["服务端硬管控 apps/server (DSMATRIX_GATEWAY=direct)"]
    Console["控制台 apps/console #/security 与场景包页签"]
    DB["PostgreSQL / SQLite (Migration 32 tenant_security_policies)"]
    Compose["compose.ts 协议 v11 统一能力合成与旧版安全裁剪"]
    Proxy["proxy.ts 模型网关硬 DLP (全端点结构提取与历史自动脱敏)"]
    McpProxy["mcp-proxy.ts MCP 代理硬 DLP (Batch 整批逐项回包)"]
    Stats["/admin/api/security/dlp-stats 脱敏聚合统计接口"]
    Audit["audit.ts 哈希链审计、观察态窗口去重与三员分立"]
    Console --> DB
    Console --> Stats
    DB --> Compose
    DB --> Proxy
    DB --> McpProxy
    Audit --> Stats
    Proxy --> Audit
    McpProxy --> Audit
  end

  subgraph Client["端侧统一插件 src/workbench-plugin 与 reconcile.ts"]
    Reconcile["reconcile.ts 锁定 ptc-runtime disableNodeApi、permission 与 cua"]
    PolicyStore["host/security/policy-store.ts 受控 clientHome 热重载与多层合并"]
    PolicyPlugin["src/pro/enterprise/policy-plugin.ts 企业锁与非托管 MCP 拦截"]
    GuardHost["host/security/guard-plugin.ts dsh-tools 流水线挂载"]
    LocalAudit["host/security/audit-log.ts 本地 JSONL 轮转与溢出汇总上报"]
    ClientUI["client/ 概览只读摘要与个人开关设置"]
    Reconcile --> GuardHost
    PolicyStore --> GuardHost
    PolicyPlugin --> GuardHost
    GuardHost --> LocalAudit
  end

  Shared --> Server
  Shared --> Client
  Compose -- "签名 DesiredState (v11)" --> PolicyStore
  LocalAudit -- "拦截/脱敏/高危确认事件 /v1/audit" --> Audit
```

### 2.2 四层策略叠加与单调收紧不变量

延续 [ADR-0002](../adr/0002-desired-state-reconciliation.md) 的非对称合并原则，安全策略自上而下按四层叠加，限制只增不减：

1. **租户安全基线（`tenant_security_policies`）**：由租户 `admin` / `secadmin` 统一维护，涵盖服务端网关硬 DLP 与租户默认端侧护栏基线，支持按部门或成员配置分级覆盖（`overrides_json`，例如研发部门网关 DLP 保留 `audit`、其他部门启用 `block`），并定义供场景包引用的 `relaxed` / `standard` / `strict` 安全档位。
2. **组织 / 部门 / 个人场景包（`profiles.spec_json`）**：按优先级从低到高执行**纯并集单调合并**：
   - `tools.denyCapabilities`（能力域整组禁用）取并集。
   - `tools.deny`（单工具禁用）取并集。
   - `mcpPolicy.allowUserDefined` 任一层为 `false` 即为 `false`。
   - `securityProfile`（可选引用租户预定义安全档位 `relaxed` / `standard` / `strict`）在多包叠加时取最严档位。
3. **企业托管锁定层**：通过签名 `DesiredState.security` 下发至客户端；当 `locked` 为 `true` 时，终端设置置为只读并展示策略来源标识。
4. **个人本地设置层（`<clientHome>/security-guardrails.json`）**：由 `src/pro/extension.ts` 在启动宿主时通过插件配置显式注入受控 `clientHome` 路径（默认 `~/.dsmatrix`，支持便携目录与集成测试隔离环境）；个人模式下独立生效，企业未锁定时仅允许在企业基线之上进一步收紧（增加禁用项、将 `prompt` 升级为 `deny`、将 DLP `audit` 升级为 `redact` 或 `block`）。

### 2.3 上游 `dsh-tools` 与 PTC 运行时精确接入契约

端侧守卫通过 Cordis 标准接口与配置补丁接入上游运行时，严格对齐上游源码契约：

1. **可见性裁剪（`agent.ctx.tools.restrict`）与作用域边界**：
   - **禁止使用 `tools.getAll(agent)` 预筛 `deny` 列表**：上游 `ToolsService.getAll(scope)` 在 PTC 根注册表（`preset-ptc`）下仅返回 `['run_code']`，且异步连接的 MCP 工具晚于 `agent/created` 注册；而 `ToolsService.restrict({ deny })` 原生接受尚未注册的任意工具名（仅禁止包含 `'run_code'` 且要求过滤条件非空）。因此插件在 `agent/created` 监听器内直接将 `denyCapabilities` 展开后与 `deny` 求并集，剔除 `'run_code'` 后（集合非空时）直接调用 `agent.ctx.tools.restrict({ deny })`，同时修正现有 `src/pro/enterprise/policy-plugin.ts` 中 `tools.get(item, agent) !== undefined` 的同类预筛逻辑。
   - **MCP 确定性命名派生与按需加载器封锁**：上游 `ToolDefinition` 不携带 `(serverName, rawName)` 元数据属性。按 `(serverName, rawName)` 配置的单工具禁用在策略编译期复用上游 `@deepseek-ai/dsh-mcp-client` 同款 `publicToolName(serverName, rawName)` 算法正向计算出 64 字符规范名称（`mcp__${serverName}__${rawName}` 非 `[A-Za-z0-9_-]` 字符替换为 `_`；若发生字符替换或长度超过 64，则取前 51 字符拼接 `_${sha256(serverName + '\0' + rawName).slice(0, 12)}`）。禁用整个 MCP 服务或 `mcp` 能力域时，同步将该服务的按需加载入口 `publicToolName(serverName, 'load_tools')` 加入 `restrict({ deny })`（一旦 `load_tools` 执行，其动态加载的工具将注册进 `agent` 自身 `own` 层并豁免 `restrict`）。
   - **CUA `own` 作用域联动禁用**：上游 CUA 将 `cua` 与 `cua_run_code` 注册在 `agent` 自身作用域（`own` 层），`agent.ctx.tools.restrict` 不隐藏 `own` 层工具。当 `denyCapabilities` 包含 `'desktop-automation'`（或 `deny` 同时包含 `cua` 与 `cua_run_code`）时，`src/pro/enterprise/reconcile.ts` 同步联动 `cua.disabled = true`，禁用 `ui-cua` 与 `cua-runtime` 插件行以彻底移除工具与系统提示词。
2. **PTC（`run_code`）宿主 Node API 封锁与权限预设锁定**：
   - 上游 `@deepseek-ai/dsh-ptc-runtime-node`（配置行 `id: ptc-runtime`）默认 `disableNodeApi: false`，允许模型在 `run_code` 内直接 `import('node:fs')`、调用全局 `fetch()` 或 `import('node:child_process')` 从而绕过 `ToolExecutionPipeline`。当启用端侧文件读取防护、网络策略或任意子工具禁用且 `run_code` 未被整体禁用时，通过补丁配置为 `id: ptc-runtime` 设置 `config: { disableNodeApi: true }`，在 VM/REPL 模式下剥离 Node 全局对象并禁止模块 `import`，强制 `run_code` 仅能通过 `await tools.<name>(args)` 调用受流水线监管的宿主工具。
   - 当企业策略设置 `disallowDangerFullAccess: true` 时，`reconcile.ts` 在 `enterprise-locked.patch.yml`（将 `ptc-runtime`、`permission`、`approval`、`sandbox-policy` 纳入 `LOCKED_PATCH_IDS`）中覆写 `id: permission` 的 `presets`（仅保留 `read-only` 与 `workspace-write`，设置 `defaultPreset: 'workspace-write'`）、`id: approval`（`policy: 'ask'`）及 `id: sandbox-policy`（`mode: 'workspace-write'`）。
3. **前置预检（`tools/pre-execute` waterfall）与公开审批契约**：
   - 依次评估：工具禁用状态（含 `mcp__<server>__*` 前缀匹配）→ 文件路径读/写/删与搜索边界规则 → 轻量分词与 MITRE 命令风险分类 → `web_fetch` 域名与明文 HTTP 策略 → 工具参数 DLP 扫描。
   - **使用公开审批接口消除 `approval: 'never'` 语义反转**：上游 `ApprovalService.effectivePolicy` 为 `private` 私有方法，且在会话策略为 `'never'`（`danger-full-access` 预设与无头批处理）时会将全部 `{ kind: 'ask' }` 确定性转为 `APPROVAL_REJECTED`。因此插件统一通过公开接口读取有效审批策略：
     ```ts
     const approval = ctx.get('approval')
     const effectiveApproval = approval?.overrideOf(session) ?? approval?.config.policy ?? 'ask'
     ```
     - 企业强制禁止规则与高危 `deny` 规则直接返回 `{ kind: 'deny', reason, info }`。
     - 触发 `effect: 'prompt'` 时：若 `effectiveApproval === 'ask'`，返回 `{ kind: 'ask', reason, displayReason: { zh, en } }` 交由上游审批通道；若 `effectiveApproval === 'never'`，按规则声明的 `onNonInteractive: 'deny' | 'allow'` 决议（企业高危规则与无头批处理敏感规则默认 `'deny'`；个人模式显式处于完全访问预设时的普通提示项允许按用户配置转为 `'allow'` 并记录本地审计）。
4. **最终单调守卫（`ctx.tools.guard`）**：
   - 对全量调用（涵盖无法从列表隐藏的 `run_code`、配置热更新前已创建的旧会话、`own` 层工具以及动态注册的 `mcp__*` 工具）执行不可被后续插件撤销的单调拒绝。
5. **后置输出清洗与搜索结果二次过滤（`tools/post-execute` waterfall）**：
   - 上游 `PostToolDecision` 约束：同时传递 `content` 与 `value` 抛出 `TypeError`；对 `result.isError === true` 替换 `value` 抛出 `TypeError`；替换 `value` 后强制执行 `validateJsonSchemaValue(tool.output.schema, ...)` 并重新调用 `tool.output.render(args, value)` 生成 `content`（会覆盖 `projectContent` 预先注入的图片块）；同时 PTC `run_code` 嵌套子调用直接消费 `result.value`。
   - **按结果状态、图片投影与工具 Schema 分路处理**：
     - 当 `result.isError === true` 时：仅清洗替换 `decision.content` 文本块或返回 `{ kind: 'block', feedback, info }`，禁止设置 `value`。
     - 当 `result.isError === false` 时：
       - `grep` 与 `glob` **先执行敏感路径后置过滤**：逐项检查 `grep` 的 `value.matches[].path` 与 `glob` 的返回路径，剥离命中 `deny` 或未获当前会话授权 `prompt` 规则的敏感文件路径（如工作区 `.env`、`.env.local` 或家目录凭据文件），堵住缺省 `path` 目录级递归搜索导致的文件读保护绕过；随后清洗 `grep` 保留项的 `matches[].line` 与 `incomplete`。
       - `bash` / `pwsh`：`kind === 'foreground'` 分支清洗 `stdout.text`、`stderr.text`；`kind === 'promoted'`（超时转后台）分支清洗 `output`。
       - 后台任务与持久终端：`job_output` 清洗 `text`；`terminal_send`（`foreground` 分支）清洗 `viewport`；`terminal_read` 清洗 `text`；`terminal_open` 清洗 `motd`；`user_terminal_read` 清洗文本字段。
       - `read`：清洗 `lines[].text`。
       - `web_fetch`：清洗 `body.content`。
       - `run_code`：当 `result.content` 包含 `type: 'image'` 块时（`inspect()` 图文混合输出已由 `projectContent` 完成投影），仅替换 `decision.content` 中的 `text` 块以保留图片；无 `image` 块时清洗 `value.logs[]`。
       - `mcp__*`：无 `image` 块时递归清洗 `value.content` 内文本块与 `value.structuredContent` 内字符串值（确保 PTC 嵌套调用拿到的 `result.value` 同步完成脱敏）；含 `image` 块时，顶层调用替换 `decision.content` 内 `text` 块以保留图片，PTC 嵌套子调用（`exec.parent !== undefined`）命中脱敏/阻断规则时清洗 `value` 或返回 `block`。
       - 其他未知自定义工具：阻断策略返回 `block`；脱敏策略在顶层调用下替换 `decision.content`，在 PTC 嵌套子调用下若无法验证 `output.schema` 则返回 `block` 或记录 `result_value_opaque` 告警。
   - **防模型重试死循环与防占位符回写**：当 `post-execute` 执行脱敏或路径剥离后，通过上游原生 `PostToolDecision.additionalContexts` 注入明确指令，告知模型 `[REDACTED:...]` 占位符由安全策略生成，禁止换用其他工具重试读取原始值，且禁止将该占位符写回本地文件。
6. **不劫持 `tools/execute` 实现回收站**：
   - `tools/execute` 仅能接收原始参数，在宿主进程旁路移动文件会破坏 `dsh-sandbox` 权限边界并在远程 `exec.host` 下误操作本机文件；阶段一统一在 `tools/pre-execute` 对破坏性删除（含越界 `rm -rf` 与 `apply_patch` 的 `*** Delete File:`）执行拦截或确认。

---

## 3. 共享策略引擎包设计（`packages/security-policy`）

### 3.1 包结构、依赖与构建适配

新建 `packages/security-policy`，同步更新 `apps/server/Dockerfile`（补充 `COPY packages/security-policy packages/security-policy`）、根 `package.json` 与 `apps/server/package.json`（添加 `"@dsmatrix/security-policy": "workspace:*"`）、根 `tsconfig.json` `include`（覆盖 `packages/security-policy/src/**/*.ts`），以及 `scripts/check-architecture-boundaries.mjs` 边界规则。

| 导出入口 | 运行端面 | 约束 | 职责 |
|---|---|---|---|
| `@dsmatrix/security-policy/catalog` | 浏览器 + Node | 零 `node:*` 导入 | 工具能力域、内置基线、默认标签、MCP `publicToolName` 纯同步规范化（纯 JS SHA-256 或仅导出前缀/元组类型供浏览器展示）与纯 TypeScript 类型 |
| `@dsmatrix/security-policy` | 纯 Node | 零 `electron` / `@deepseek-ai/*` | DLP 扫描与加盐 HMAC 脱敏、路径围栏与文件规则、轻量 Shell 分词与命令风险分类、网络域名与 HTTP 策略、MCP 64 字符 SHA-256 名称派生 |

### 3.2 工具能力域模型（`catalog.ts`）

能力域与工具清单完整对齐 `upstream/deepseek-harness` 桌面各预设（`standard`、`ptc`、`cordis` 及可选扩展包）实际 `defineTool` 注册名称：

| 能力域（`ToolCapability`） | 涵盖真实工具名 | 风险等级 |
|---|---|---|
| `filesystem` | `read`、`read_image`、`glob`、`grep`、`write`、`edit`、`str_replace_editor`、`apply_patch`、`document_render`、`document_convert`、`document_recalculate`、`enter_worktree`、`exit_worktree` | 中（写/删高风险） |
| `terminal` | `bash`、`pwsh`、`run_code`、`terminal_open`、`terminal_send`、`terminal_read`、`terminal_signal`、`terminal_close`、`terminal_list`、`user_terminal_list`、`user_terminal_read`、`job_output`、`job_list`、`job_kill` | 高 |
| `network` | `web_fetch`、`web_search` | 中 |
| `desktop-automation` | `cua`、`cua_run_code`（联动 `cua.disabled` 停用 `ui-cua` 与 `cua-runtime`） | 高 |
| `agent` | `subagent`、`subagent_fork`、`list_subagent_models`、`workflow`、`send_message`、`list_agents`、`wait_agent`、`interrupt_agent`、`team_task_create`、`team_task_list`、`team_task_get`、`team_task_update` | 中 |
| `host-control` | `plugin_manager`、`plugin_market`、`cordis_inspect`、`load_workspace_dependencies`、`schedule_create`、`schedule_list`、`schedule_view`、`schedule_edit`、`change_host`、`list_host` | 高（插件安装、定时持久化与执行宿主切换） |
| `mcp` | `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`、动态 `mcp__<server>__<tool>` 及按需加载器 `mcp__<server>__load_tools` | 依服务端配置 |

- **只读交互与会话辅助内置工具（默认保持可用，支持在 `tools.deny` 按名单独禁用）**：`ask_user_question`、`todo_write`、`exit_plan_mode`、`present`、`skill`、`get_goal`、`create_goal`、`update_goal`、`lsp`。
- **核心必要工具标注**：`read`、`glob`、`grep`、`write`、`edit`、`apply_patch`、`bash`、`pwsh`（控制台关闭时展示常规任务影响提示）。
- **纯单调禁用策略结构**：
  ```ts
  export type ToolCapability =
    | 'filesystem'
    | 'terminal'
    | 'network'
    | 'desktop-automation'
    | 'agent'
    | 'host-control'
    | 'mcp'

  export interface McpToolRef {
    server: string
    tool?: string
  }

  export interface ToolPolicySpec {
    denyCapabilities?: ToolCapability[]
    deny?: string[]
    denyMcp?: McpToolRef[]
    message?: string
  }
  ```
- **合并与裁决规则**：多场景包合并采用**纯并集**（`denyCapabilities`、`deny`、`denyMcp` 分别取并集）。运行时 `effectiveDeny` 由 `expandCapabilities(denyCapabilities)`、`deny` 以及 `denyMcp` 正向派生的 `publicToolName`（当 `tool` 省略时匹配整个 `mcp__<server>__*` 前缀及 `load_tools`）合并组成。
- **前端快捷模板（仅作交互填充，不入协议）**：控制台提供 5 项一键填充模板——
  1. `不限制`：不预设禁用项。
  2. `只读问答`：禁用 `terminal`、`network`、`desktop-automation`、`host-control` 及 `filesystem` 中的全部写/改工具（`write`、`edit`、`str_replace_editor`、`apply_patch`、`enter_worktree`、`exit_worktree`）。
  3. `纯文字办公`：禁用 `terminal`、`desktop-automation`、`host-control`。
  4. `文档分析与办公`：禁用 `desktop-automation` 及 `host-control` 中的 `plugin_manager`、`plugin_market`、`cordis_inspect`、`change_host`，保留受沙箱与 `disableNodeApi` 约束的命令/代码执行以支持离线 Python 文档与表格技能。
  5. `研发编程`：禁用 `desktop-automation` 与 `plugin_manager`（防止提示注入自动安装未授权插件包）。
  选中禁用 `terminal` 的模板时，界面显式提示“禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本”。

### 3.3 敏感信息防泄漏（DLP）引擎（`dlp.ts`）

将仓库现有的 `src/pro/diagnostics/redactor.ts` 与 `apps/server/src/compose.ts`（`MCP_SECRET_VALUE`）统一收敛至 `packages/security-policy/src/dlp.ts`。

- **规则数据结构**：
  ```ts
  export type DlpConfidence = 'high' | 'medium' | 'low'
  export type DlpAction = 'audit' | 'redact' | 'block'

  export interface DlpRule {
    id: string
    name: string
    source: 'builtin' | 'enterprise' | 'custom'
    enabled: boolean
    confidence: DlpConfidence
    allowedActions: DlpAction[]
    action: DlpAction
    keywords?: string[]
    pattern: string
    secretGroup?: number
    minLength?: number
    minEntropy?: number
    ignorePatterns?: string[]
  }
  ```
- **内置高置信规则基线（`confidence: 'high'`，`allowedActions: ['audit', 'redact', 'block']`）**：
  - 标准格式：RFC 7468 PEM 私钥块（含截断头尾匹配）、RFC 7519 JWT、RFC 3986 URI Userinfo 与数据库连接串、HTTP `Authorization: Bearer/Basic` 与 `Cookie` / `Set-Cookie` 头部。
  - 平台与云厂商公开前缀：`sk-dsmatrix-*`、AWS Access Key（`AKIA*`）、GCP 服务账号私钥字段、GitHub Token（`ghp_` / `gho_` / `github_pat_`）、Slack Token（`xox[abprs]-`）、OpenAI / Anthropic / DeepSeek（`sk-*`）、阿里云（`LTAI*`）、腾讯云（`AKID*`）。
  - **公开示例与测试凭据排除表**：默认排除厂商文档公开示例值与常见测试占位符（如 `AKIAIOSFODNN7EXAMPLE`、`jwt.io` 官方示例 Token、`sk-test-*`、`sk-example-*`），降低粘贴公开文档与单元测试样本时的误报率。
- **低置信启发式规则（`confidence: 'low'`，默认 `allowedActions: ['audit']`，需管理员显式授权方可设为阻断）**：
  - 面向中英文口令键值对赋值，执行四步降噪检查：
    1. 排除模板插值与环境变量引用语法（`${...}`、`{{...}}`、`<...>`、全大写常量引用）。
    2. 最小长度 `>= 8` 且字符集覆盖至少 2 类字符（大写/小写/数字/符号）或香农熵达到阈值。
    3. 排除单字符重复与简单递增序列。
    4. 匹配租户或本地配置的 `ignorePatterns`。
- **端云密钥隔离的稳定加盐 HMAC 脱敏占位格式**：
  - 统一输出 `[REDACTED:<ruleId>:<hmac8>]`，其中 `hmac8` 为 `HMAC-SHA256(key, match)` 的前 8 位十六进制字符。
  - **服务端与客户端密钥严格隔离**：
    - 服务端网关与审计入库使用存储在 `tenant_security_policies.dlp_hmac_key_sealed`（经服务端 `sealer` 加密保存的 32 字节随机密钥）的租户级稳定密钥；密钥仅在管理员显式执行轮换操作时更新，确保多实例无状态一致且多轮对话中的同一凭据保持相同占位符，避免击穿上游模型 Prefix Prompt Cache。
    - **禁止将服务端租户级 HMAC 密钥通过 `DesiredState` 下发至客户端**，防止本地提取密钥后对企业审计日志中的 `hmacFingerprint` 执行跨员工离线字典猜测；客户端本地 `post-execute` 使用独立生成并保存在 `<clientHome>/.security-hmac-salt`（权限 `0o600`）的设备级随机密钥。
- **ReDoS 与误配防护**：
  - 自定义正则保存前强制校验长度上限、拒绝嵌套量词与指数级回溯结构，并对内置常规中英文对话与代码样本集执行冒烟检查（误命中率超阈值时禁止保存为 `redact` / `block`）；新建自定义规则默认初始动作为 `audit`。
  - 扫描执行采用有界重叠分片并限制单规则耗时预算；显式跳过 base64 图片数据（`data:image/...`、`image_url`）。

### 3.4 文件访问与路径围栏引擎（`file-rules.ts` + `path-fence.ts`）

- **与上游 `dsh-fs-sandbox` 分工**：工作区文件写入与删除的底层隔离由上游 `dsh-sandbox-local` 与 `dsh-fs-sandbox` 执行；本引擎补齐敏感目录**读取保护**、搜索工具边界校验与细粒度自定义路径规则。
- **边界与规则模型**：
  ```ts
  export type RuleEffect = 'allow' | 'prompt' | 'deny'
  export type FileAction = 'read' | 'write' | 'delete'

  export interface FilesystemBoundary {
    mode: 'workspace' | 'allowlisted-roots' | 'host'
    roots?: string[]
  }

  export interface FileAccessRule {
    id: string
    pathPattern: string
    actions: FileAction[]
    effect: RuleEffect
    source: 'builtin' | 'enterprise' | 'user'
    onNonInteractive?: 'deny' | 'allow'
  }
  ```
- **裁决语义**：**显式拒绝优先（Explicit Deny Overrides）**；无拒绝命中时，在匹配的 `prompt` / `allow` 规则中按规范化路径前缀长度取最具体规则，同级规则 `prompt` 优先于 `allow`。
- **参数提取、缺省目录补全与防穿越校验**：
  - 覆盖 `read`、`read_image`、`glob`、`grep`、`write`、`edit`、`str_replace_editor`、`document_render`、`document_convert`、`document_recalculate` 及 `apply_patch`（解析补丁文本中的 `*** Add File:`、`*** Update File:`、`*** Delete File:` 与 `*** Move to:` 目标路径）。
  - **目录级搜索闭环**：当 `glob` 或 `grep` 省略 `path` 参数时，自动取当前会话工作区根目录（`ctx.workingDirectory`）作为目标路径校验边界，同时检查 `glob.pattern` 与 `grep.include` 是否指向受保护文件名模式（如 `.env*`），并配合第 2.3.5 节的 `post-execute` 结果路径二次过滤阻断目录递归泄漏。
  - **防穿越与不存在路径规范化**：复用 `src/workbench-plugin/host/skill-scanner.ts` 的 `realpathSync` + `lstatSync` 围栏逻辑，拦截 `..` 目录穿越、符号链接越界与内嵌盘符路径（CWE-22 / CWE-59）；对尚未创建的目标文件，逐级回溯至最近存在的祖先目录执行 `realpathSync.native` 后再拼接剩余相对路径段；路径比对按操作系统语义归一化（Windows 与默认 macOS 大小写不敏感、Linux 大小写敏感，并归一 macOS `/private/var` 与 `/private/tmp` 前缀）。
- **内置保护目录基线**：
  - **DSMatrix 受管状态**：`<clientHome>/enterprise/`、`<clientHome>/security-guardrails.json`、`<clientHome>/.security-hmac-salt`、`<clientHome>/security-audit/`（`write` / `delete` 默认 `deny`，`.security-hmac-salt` 与 `enterprise/` 下的凭据缓存 `read` 默认 `deny`）。
  - **工作区环境凭据文件**：`.env`、`.env.local`、`.env.*.local` 读取默认 `prompt`；显式放行示例模板 `.env.example`、`.env.sample`、`.env.template`、`.env.schema`。
  - **OpenSSH 与 GPG**：`~/.ssh/` 与 `~/.gnupg/` 私钥默认读/写/删 `prompt` 或 `deny`；`~/.ssh/*.pub`、`~/.ssh/known_hosts`、`~/.ssh/config` 允许只读（写/删保护）。
  - **云 CLI、容器与包管理凭据**：`~/.aws/`、`~/.gcp/`、`~/.config/gcloud/`、`~/.azure/`、`~/.kube/config`、`~/.docker/config.json`、`~/.npmrc`、`~/.pypirc`、`~/.netrc`、`~/.git-credentials`、`~/.terraform.d/credentials.tfrc.json` 及 macOS `~/Library/Keychains/` / Windows `~/AppData/Roaming/Microsoft/Crypto/`。

### 3.5 命令风险分类引擎（`command-rules.ts`）

- **轻量 Shell 词法分词与递归解包（严禁盲目剥离引号内容）**：
  - 单/双引号在 Shell 中既承载说明文本，也承载 `bash -c "..."`、`pwsh -Command "..."` 的实际执行脚本以及双引号内的 `"$(...)"` / `` "`...`" `` 命令替换，还可用于 `c"at"` 命令名拼接。因此预处理必须执行轻量词法扫描：
    1. 将同一词法单元内相邻的未引号段与引号段拼接还原真实命令名与路径字面量（如 `c"at"` 还原为 `cat`，`"/etc/passwd"` 还原为 `/etc/passwd`）。
    2. 对双引号字符串提取内部的 `$(...)` 与反引号 `` `...` `` 子命令表达式，递归送入分类器。
    3. 识别解释器与代理执行入口（`sh`、`bash`、`zsh`、`dash`、`pwsh`、`powershell`、`cmd`、`eval`、`xargs`、`python -c`、`node -e`），将其携带的脚本参数字符串递归解包并送入分类器。
    4. 仅对确认不包含命令替换且位于非执行型子命令的参数位（如 `git commit -m '...'`、`echo '...'`、`rg`/`grep` 的搜索正则参数位）豁免命令风险关键词匹配。
- **基于 MITRE ATT&CK 的命令风险分类表**：

| 风险类别 ID | 参考标准 | 典型触发特征与豁免边界 | 默认建议 |
|---|---|---|---|
| `destructive-fs` | 数据销毁防护 | 针对根/家/系统/工作区根目录本身的强制递归删除（`rm -rf /`、`rm -rf ~`）、磁盘格式化命令、无界 `git clean -fdx`；显式放行工作区内常见构建输出目录清理（`./dist`、`./build`、`./node_modules`、`./.turbo`） | `deny`（越界） / `prompt` |
| `remote-pipe-exec` | `T1059` | 网络下载直接通过管道或进程替换送入解释器执行（`curl/wget ... \| sh/bash/pwsh/python`、`bash <(curl ...)`） | `deny` |
| `credential-path-access` | `T1552` | 命令参数（含基础 `cd` 目录追踪）显式触及第 3.4 节受保护凭据路径；对 `git`、`docker`、`kubectl`、`npm` **仅在命令行参数未显式携带受保护凭据路径时放行常规认证子命令**（阻止 `git diff --no-index ~/.ssh/id_rsa`、`docker -v ~/.ssh:/mnt`、`kubectl --from-file=~/.ssh/id_rsa` 等参数读取；`ssh -i <key>` / `scp -i <key>` 单独按密钥使用策略裁决） | `prompt` / `deny` |
| `script-proxy-encoded` | `T1059` / `T1218` | 编码混淆或系统代理执行宿主（`powershell -EncodedCommand`、`mshta`、`cscript`、`wscript`、`rundll32`、`certutil`、`base64 -d \| sh`）；`osascript` 列为可选强化项 | `prompt` |
| `persistence-schedule` | `T1053` | 计划任务与启动持久化修改（`crontab`、`launchctl`、`schtasks`、写入 `~/.bashrc` / `~/.zshrc` / `$PROFILE`）；`.git/hooks/` 仅拦截直接写入或重定向覆写，放行常规 `npm`/`pnpm` 包安装生命周期 | `prompt` |
| `privilege-system-config` | `T1112` / `T1548` | 提权与注册表/系统服务变更（`sudo`、`su`、`reg`、`sc`、`wmic`）；`wsl` 列为可选强化项 | `prompt` |

- 支持按风险类别独立配置 `deny` / `prompt` / `allow` 与 `onNonInteractive`，支持租户与本地自定义命令规则及按需开启 `optionalHardening`（`wsl`、`osascript`）。

### 3.6 出站网络策略（`network-rules.ts`）

- **阶段一端侧执行范围（针对 `web_fetch`）**：
  - 域名黑白名单（支持精确主机名与 `*.domain` 通配，显式拒绝优先）。
  - 明文 HTTP 分级策略：本地回环（`localhost`、`*.localhost`、`127.0.0.0/8`、`::1`）默认 `allow`；提供「允许内网明文 HTTP（RFC 1918 网段与租户配置的内部域名后缀）」开关以适配企业内网系统；企业模式远程公网 `http://` 可设 `prompt` 或 `deny`，个人模式默认关闭强阻断、按需开启，并支持当前会话内临时信任指定主机。
- **标准 CIDR 策略模型（供服务端代理与阶段二连接层复用）**：
  - 依据 **IETF RFC 6890** 特殊用途地址注册表定义标准地址类别：`loopback`、`private`（RFC 1918 / RFC 4193）、`link-local`（RFC 3927，含 `169.254.169.254` 云元数据地址）、`cgnat`（RFC 6598）、`benchmarking`（`198.18.0.0/15`）、`multicast`、`reserved`。
  - 预留标准网络白名单字段 `network.egress.allowedCidrs: string[]` 与 `hostnameAllowlist: string[]`。
- **与上游 `HttpFetchProvider` 的协同及技术边界**：上游 `@deepseek-ai/dsh-web-fetch-http` 默认允许访问公网、内网与本机地址，采用 `redirect: 'manual'` 且仅跟随同源重定向（跨源重定向直接抛出 `WEB_REDIRECT_BLOCKED`，迫使模型发起新一次 `web_fetch` 调用并重新接受 `tools/pre-execute` 域名与协议校验）。因上游直接使用全局 `undici.fetch`，同源短 TTL DNS Rebinding（TOCTOU）防护以及 `bash`/`curl`/非托管本地 MCP 进程的出网控制不在端侧 `web_fetch` 钩子覆盖范围内，连接层 IP 固定（自定义 `undici` `connect.lookup`）规划在服务端出站代理与阶段二实施。

---

## 4. 协议演进、数据库迁移与服务端硬管控

### 4.1 协议版本、类型扩展与向下兼容安全裁剪

1. 将 `packages/protocol/src/api.ts` 中的 `PROTOCOL_VERSION` 由 `10` 升级至 **`11`**。
2. 在 `packages/protocol/src/desired-state.ts` 中：
   - 新增 `security?: DesiredSecurityPolicy`、`mcpPolicy?: { allowUserDefined?: boolean }`，并在 `tools` 中扩展 `denyCapabilities?: ToolCapability[]` 与 `denyMcp?: McpToolRef[]`。
   - 将 `TOOL_NAME` 校验正则由 `/^[a-z][a-z0-9_]{0,127}$/` 扩展为 **`/^[A-Za-z0-9_-]{1,128}$/`**，使其兼容上游合法包含大写字母与连字符的 `mcp__<server>__<tool>` 公开工具名。
3. 在 `packages/protocol/src/profile.ts` 中扩展 `ProfileSpec` 支持 `tools.denyCapabilities`、`tools.denyMcp`、`mcpPolicy` 与 `securityProfile?: 'relaxed' | 'standard' | 'strict'`，`mergeProfiles` 执行纯单调并集与最严档位合并。
4. **重构 `apps/server/src/compose.ts` 能力传递与指纹一致性**：
   - 将 `content()` 现有的 8 个布尔位置参数重构为统一的 `ResolvedComposeCapabilities` 对象（新增 `securityPolicy: boolean`，`protocol >= 11` 时为 `true`），在 `buildState()`、`expected()` 与 `skillBundleFor()` 三处统一通过 `resolveComposeCapabilities(protocol)` 构造并生成 `cacheKey`，杜绝多调用点位置参数漏传引发的缓存污染或 `/v1/desired-state/watch` 指纹振荡。
   - `content()` 直接读取当前租户 `tenant_security_policies` 并结合 `person.id` 与 `person.department_id` 解析 `overrides_json`，使成员跨部门调动后合成文档与设备指纹自动更新。
5. **旧客户端（`protocol < 11`）双层安全裁剪**：
   - 旧客户端对 `DesiredState` 执行 `onlyKeys` 闭世界校验且本地固化了旧版 `TOOL_NAME` 正则（`/^[a-z][a-z0-9_]{0,127}$/`）。
   - 对 `securityPolicy !== true` 的旧客户端：移除 `security`、`mcpPolicy`、`tools.denyCapabilities` 与 `tools.denyMcp`；将 `denyCapabilities` 展开为内置工具名集合与 `tools.deny` 合并后，**按旧版 `/^[a-z][a-z0-9_]{0,127}$/` 过滤**再写入扁平 `tools.deny` 下发，确保旧客户端既获得内置工具禁用能力，又不会因含大写字母或 `-` 的 MCP 工具名触发整份配置拒收。

### 4.2 数据库迁移（`Migration 32`）

遵循 [ADR-0005](../adr/0005-portable-storage-tenant-id.md)，在 `apps/server/src/migrations.ts` 追加 `id: 32`，采用 PostgreSQL 与 SQLite 可移植子集：

```sql
CREATE TABLE IF NOT EXISTS tenant_security_policies (
  tenant_id TEXT PRIMARY KEY,
  gateway_dlp_enabled INTEGER NOT NULL DEFAULT 0,
  gateway_dlp_action TEXT NOT NULL DEFAULT 'audit',
  gateway_dlp_config_json TEXT NOT NULL DEFAULT '{}',
  client_guardrails_json TEXT NOT NULL DEFAULT '{}',
  overrides_json TEXT NOT NULL DEFAULT '{}',
  dlp_hmac_key_sealed TEXT,
  updated_at BIGINT NOT NULL,
  updated_by TEXT
);

CREATE INDEX IF NOT EXISTS audit_events_action_at
  ON audit_events (tenant_id, action, at);
```

- `dlp_hmac_key_sealed` 保存经服务端 `sealer.seal()` 加密的 32 字节租户级 DLP HMAC 密钥；首次启用或管理员点击“轮换脱敏指纹密钥”时生成并调用 `store.bumpRevision()`，无需变更全局 `DSMATRIX_SERVER_SECRET`。
- `audit_events_action_at` 复合索引支撑近 7 天按 `action` 集合与 `at >= since` 时间范围的数据库侧聚合统计。
- 租户安全策略更新后，同步推进 `store.bumpRevision()` 并依托 `store.cacheVersion()` 失效网关内存中的策略快照与预编译 `RegExp` 缓存。

### 4.3 模型网关与远程 MCP 代理硬 DLP

1. **作用端点（仅 `DSMATRIX_GATEWAY=direct`）**：
   - 模型网关 `apps/server/src/proxy.ts`：覆盖 `chat/completions`、`completions`、`responses`、`embeddings` 全部 4 个转发路径。
   - 远程 MCP 代理 `apps/server/src/mcp-proxy.ts`：覆盖单条与最多 64 条 JSON-RPC Batch 中的 `tools/call`、`prompts/get` 与 `resources/read` 请求。
2. **全量结构化文本提取与大负载保护**：
   - `chat/completions`：抽取 `messages[].content`（字符串及多模态块数组中的 `text` / `input_text` 段与文本类 `file.file_data`）、`messages[].tool_calls[].function.arguments`、旧版 `messages[].function_call.arguments` 及 `reasoning_content`。
   - `responses`：抽取 `instructions`、`input`（字符串或嵌套 Item 数组中的文本块、`function_call.arguments`、**`function_call_output.output`**、`custom_tool_call` / `custom_tool_call_output`、`mcp_call` 参数与输出）。
   - `completions` 与 `embeddings`：抽取字符串或字符串数组形式的 `prompt` / `input`。
   - `mcp-proxy`：抽取 `tools/call` 与 `prompts/get` 的 `params.arguments`，以及 `resources/read` 的 `params.uri`。
   - **显式跳过 base64 图像负载**（`data:image/...`、`image_url`、`input_image`）并限制单规则匹配耗时预算与单请求最大检视字节，防止 32 MB 大请求阻塞 Node 事件循环。
3. **聚焦入站扫描与可选响应流观察**：
   - 阶段一网关硬 DLP 聚焦**请求入站扫描**；SSE 响应流默认不执行流式正文改写，避免破坏流式工具调用 JSON 参数与生成代码语法。
   - 管理员显式开启响应观察时，响应流采用有界滑动重叠窗口（常规凭据 `512 B`、PEM 私钥块 `4 KiB`）仅执行异步 `audit` 记录。
4. **多轮历史会话自动脱敏与并行工具调用边界**：
   - 精确划分「本轮新增输入」与「既有历史上下文」：将请求消息序列中**最后一条 `assistant` 消息（或 Responses `input` 中最后一个模型输出项）之后的全部尾部消息/工具输出项**统一界定为本轮新增输入（完整覆盖单步并行调用多个工具产生的多条尾部 `role: 'tool'` 或 `function_call_output` 记录），该边界之前的消息界定为历史上下文。
   - 默认 `blockHistoricalMessages: false`：当网关处于 `block` 模式时，本轮新增输入命中高置信 `block` 规则直接拒绝整次请求；历史上下文中的既有命中项自动使用租户级稳定 HMAC 占位符就地 `redact` 后转发并记录审计。因此即使上一轮请求在网关收到 `400 dlp_policy_blocked` 前已被上游 `dsh` 固化至本地 Session 日志，用户下一轮在同一会话继续发送合规消息时也会由服务端自动对历史项就地脱敏放行，无需修改上游 `dsh` 会话持久化代码。
   - **请求体改写后的序列化与计量同步**：在 `proxy.ts` 中，一旦请求体发生任何 `redact` 改写（含历史消息自动脱敏），`buildOutgoingBody()` 禁止走复用原始 `text` 字符串的快路径，必须对改写后的对象重新执行 `JSON.stringify` 并同步更新 `requestByteLength`，保证流中断回退 Token 估算与实际发送字节一致。
5. **处置行为、Batch 语义与应急旁路开关**：
   - `audit`：放行转发，写入 `gateway.dlp.detected` 审计记录；扫描超时或单规则异常时降级放行并记录 `gateway.dlp.scan_timeout`，不返回 `503` 中断业务。
   - `redact`：对允许脱敏的命中项执行租户级稳定 HMAC 占位替换后转发，写入 `gateway.dlp.redacted`。
   - `block`：
     - 模型网关返回 HTTP `400` OpenAI 兼容错误（`type: 'dlp_policy_blocked'`，包含统一 4 要素提示且零敏感明文回显），不消耗上游配额，写入 `gateway.dlp.blocked`。
     - MCP 代理对齐 `sendToolQuotaRefusal` 的 JSON-RPC 2.0 规范：单条或 Batch `tools/call` 命中 `block` 时整批不转发上游，返回 HTTP `200` 与响应头 `x-dsmatrix-mcp-refused: dlp_policy_blocked`，按 Batch 内每条请求的 `id` 逐一返回 `result: { isError: true, content: [{ type: 'text', text }] }`（命中项附 4 要素拦截原因与 `eventId`，同批未命中项说明因同批安全策略拦截取消执行）；非 `tools/call` 方法命中时返回标准 JSON-RPC 错误对象。
   - **强制模式 Fail-closed 与应急旁路开关**：`redact` / `block` 强制模式在引擎不可恢复故障或审计落库失败时停止转发并返回 `503`。服务端提供运维环境变量 `DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS=1`，启用后网关硬 DLP 临时降级为仅记录审计不阻断，并在启动与生效期间写入高危审计事件 `gateway.dlp.emergency_bypass`。

### 4.4 哈希链审计、观察态去重与三员分立权限闭环

1. **新增审计动作与高危归类**：新增 `gateway.dlp.detected`、`gateway.dlp.redacted`、`gateway.dlp.blocked`、`gateway.dlp.scan_timeout`、`gateway.dlp.emergency_bypass`、`security.policy.updated`、`security.hmac_key.rotated` 以及端侧上报的 `client.security.blocked`、`client.security.redacted`、`client.security.prompted`、`client.security.queue_dropped`，全部纳入 `apps/server/src/audit.ts` 的 `HIGH_RISK_ACTIONS`。
2. **统一 4 要素拦截提示结构**：所有网关与端侧拦截或询问提示固定包含四项信息——**管控来源（服务端网关硬管控 / 企业下发本机软护栏 / 个人本机软护栏）+ 规则可读名称（零敏感原文回显）+ 处置建议 + 事件追踪 ID（`eventId`）**。
3. **零明文红线与数据库侧可聚合结构**：
   - `audit_events.detail` 列严禁写入原始敏感内容或完整工具参数，仅记录 `eventId`、`ruleId`、`category`、`confidence`、`action`、`endpoint`、`targetType`、`matchCount`、`hmacFingerprint`。
   - 服务端网关 DLP 事件将 `audit_events.target` 列固定写入命中的主 `ruleId`，使近 7 天规则命中排行可直接通过可移植 SQL（`SELECT target, COUNT(*) AS hits, COUNT(DISTINCT actor_id) AS users FROM audit_events WHERE tenant_id = $1 AND action IN (...) AND at >= $2 GROUP BY target`）结合 `audit_events_action_at` 索引在数据库内聚合完成，无需在 Node 进程全量拉取解析 JSON 文本列。
4. **观察态短窗口去重与 `/v1/audit` 入参严格校验**：
   - 为避免灰度期多轮对话反复重放未阻断历史片段导致 `gateway.dlp.detected` 放大数十倍并争抢 PostgreSQL `pg_advisory_xact_lock` 串行哈希链锁，服务端对观察态 `gateway.dlp.detected` 按 `(deviceId, ruleId, hmacFingerprint)` 执行 60 秒内存滑动窗口合并去重（强制态 `blocked` 与 `redacted` 逐次完整记审计）。
   - 在 `apps/server/src/app.ts` 的 `/v1/audit` 入口加固 `event.detail` 校验：必须为非 `null`、非数组的纯对象，键数量 `<= 16`，值类型仅允许 `string | number | boolean` 标量，且 `JSON.stringify(detail)` UTF-8 字节长度 `<= 2048`。
5. **三员分立（`three_admin_mode`）接口权限矩阵**：
   - `PUT /admin/api/security/policy` 与 `POST /admin/api/security/rotate-hmac-key`：绑定 `requireSecurityWrite`（仅 `canManageSecurity === true` 可写，即三员分立下的 `secadmin` 或非三员分立下的 `admin`，`sysadmin` 与 `auditor` 拒绝写入）。
   - `GET /admin/api/security/policy`：绑定 `requireFullRead`（`secadmin` 可读写、`auditor` 只读审计、`sysadmin` 在编辑场景包时可读取预定义安全档位枚举；返回数据永不包含 `dlp_hmac_key_sealed`）。
   - `GET /admin/api/security/dlp-stats`（专用于 `#/security` 页签的近 7 天规则级脱敏聚合统计，仅返回 `ruleId`、`hitCount`、`affectedUserCount`，不含个人流水明细）：允许 `caps.canManageSecurity || caps.canViewAudit` 访问，解决三员分立模式下 `secadmin` 无 `/admin/api/audit` 明细读取权限时的灰度调优闭环。

---

## 5. 端侧集成、双模式热重载与本地审计

### 5.1 受控 `clientHome` 注入、热重载与故障降级

1. **显式注入 `clientHome`**：在 `src/pro/extension.ts` 生成 `desktop-plugins-overlay.patch.yml` 时，无论个人模式或企业模式，均向 `dsmatrix-workbench` 配置传入当前受控 `clientHome` 路径，插件统一在 `<clientHome>` 下定位 `security-guardrails.json`、`.security-hmac-salt` 与 `security-audit/`，禁止在插件内硬编码 `os.homedir()`，确保自定义数据目录与多实例集成测试互不干扰。
2. **原子写入与父目录监听热重载**：个人模式配置采用同目录临时文件 + `rename` 原子落盘（权限 `0o600`）；因原子替换会改变目标文件 inode，Host 守卫服务**监听父目录 `<clientHome>` 并按目标文件名过滤事件**（辅以低频 `mtimeMs` 轮询兜底），热重载后立即更新内存规则集并对新旧 Agent 会话同步刷新守卫状态。
3. **损坏与异常降级**：个人配置文件解析失败时回退内置安全默认基线并记录本地告警；企业托管策略文件验签或解析失败时执行 Fail-closed，保留最后一份合法已验签策略缓存并触发后台重新同步。
4. **企业登出与 `wipe` 清理**：企业登出或收到设备 `wipe` 指令时，同步清除企业安全策略缓存与待上报企业安全事件队列。

### 5.2 `mcpPolicy.allowUserDefined: false` 完整闭环

落实禁止非托管自定义 MCP 需在两处同步拦截：

1. `src/pro/enterprise/reconcile.ts`：当 `state.mcpPolicy?.allowUserDefined === false` 时，`managedPatchEntries` 忽略个人 `inheritedMcpServers`，并且即使组织下发的 `state.mcp` 为空也显式写入 `{ id: 'mcp-manager', disabled: false, config: { servers: {} } }` 覆盖本地非托管条目。
2. `src/pro/enterprise/policy-plugin.ts`：扩展 `installConfigEditorGuard`，当 `allowUserDefined === false` 时拒绝在 `mcp-manager` 配置中新增、启用或修改任何不在 `managedMcps` 集合内的服务器条目。

### 5.3 本地轮转审计与离线宽限期队列保护

1. 本地审计写入 `<clientHome>/security-audit/YYYY-MM-DD.jsonl`（单文件体积上限与保留天数自动滚动清理，纳入诊断包脱敏采集范围）。
2. 扩展 `src/pro/enterprise/controller.ts` 的 `uploadDenials()` 兼容旧版 `{ at, tool }` 记录与新版结构化安全事件（`security.blocked`、`security.redacted`、`security.prompted`），仅异步批量上报拦截、脱敏与高危确认事件至 `/v1/audit`，不上报常规放行调用。
3. **离线宽限期与溢出汇总标记**：在 `offline.graceDays` 宽限期内持续执行最后一份有效已验签策略；待上报队列达到本地磁盘体积或条数上限发生尾部滚动裁剪时，自动生成一条 `security.queue_dropped` 汇总事件（记录累计淘汰条数 `droppedCount` 与起止时间戳），恢复联网后随批次上报至服务端哈希链。
4. 用户在客户端清理本地日志仅删除 `<clientHome>/security-audit/` 下的本地文件，界面明确提示企业服务端已落库的哈希链审计记录不受影响。

---

## 6. 控制台与工作台界面设计

全量界面遵循 [docs/ui-design-guide.md](../ui-design-guide.md)：颜色仅用 `--dsw-alias-*`、圆角仅用 `--dsw-radius-*`（全圆与胶囊加 `corner-shape: round`）、中性描边 `0.5px`、浮层 `border: 0` 配 `--dsw-elevation-*`、`:hover` 置于 `@media (hover: hover)` 内、功能字重 `<= 500`、遵守 `style-src 'self'` CSP（零 HTML 内联 `style` 属性），二态立即生效设置使用 `Switch`，2–4 项互斥模式使用 `SegmentedControl`，全量文案提供 `zh` / `en` 双语。

### 6.1 管理控制台（`apps/console/`）

1. **新增 `#/security`（`page-security.js`）**：集中承载租户级安全基线与灰度运营：
   - **近 7 天 DLP 命中统计卡片**：调用 `GET /admin/api/security/dlp-stats` 展示 Top 命中规则、命中次数与受影响成员数，支持一键转入规则调整或追加忽略模式，支撑从 `audit` 观察期平滑切换至 `redact` / `block`。
   - **服务端网关硬 DLP 分区**：总开关（`Switch`）、处置模式（`SegmentedControl`：`audit` / `redact` / `block`）、历史消息阻断开关（默认关闭，说明历史命中自动就地脱敏）、部门/成员分级覆盖配置、内置规则开关（含公开示例凭据排除开关）、企业自定义正则（新建默认 `audit` 并强制通过误报冒烟检查）、脱敏指纹密钥轮换按钮及实时样本模拟测试器。
   - **租户默认端侧护栏基线分区**：敏感目录与 `.env` 读取防护、MITRE 命令风险分类动作（`wsl` / `osascript` 列入可选强化折叠区）、`web_fetch` 域名规则与内网明文 `http://` 放行开关、`mcpPolicy.allowUserDefined` 开关、`disallowDangerFullAccess` 开关及 PTC `disableNodeApi` 联动状态说明。
   - **成员生效策略排查器**：复用 `createProfileResolver` 并结合 `overrides_json` 展示指定成员的最终合成安全策略及每项限制的来源层级。
   - 权限呈现：`canManageSecurity` 可编辑；`auditor`（及三员分立下的 `sysadmin`）以只读态浏览策略。
2. **演进 `page-profiles.js`**：新增 `host-control`、`desktop-automation`、`mcp` 等完整能力域勾选与 5 项快捷模板填充（选择禁用命令行/代码执行时展示离线 Python 办公技能影响提示），并提供租户预定义安全档位（`relaxed` / `standard` / `strict`）选择器。
3. **演进 `page-audit.js`**：新增 `gateway.dlp.*`、`security.*` 与 `client.security.*` 动作筛选及中英文语义化标签。

### 6.2 桌面工作台（`src/workbench-plugin/client/`）

1. **企业模式**（保持现有顶部 7 个 Tab 结构）：在「概览」与「客户端设置」中渲染只读**「安全护栏摘要与近期拦截」**卡片，用独立 `Tag` 明确标注“服务端网关硬管控”与“本机软护栏（企业下发）”，展示近期统一 4 要素拦截记录与可复制 `eventId`。
2. **个人模式**（`DesktopSettingsTab.tsx`）：新增**「安全护栏」**分区，提供敏感文件防读取、高危命令拦截、凭据防外泄（3 项默认开启）与远程明文 HTTP 提示（默认关闭）共 4 个 `Switch`；对普通 `prompt` 事件（不含高危破坏命令与核心私钥目录）提供当前会话内存级「本次会话记住该路径/主机」快捷豁免。

---

## 7. 分阶段实施里程碑、升级兼容性与测试门禁

### 7.1 实施里程碑

| 里程碑 | 交付内容 | 核心验收门禁 |
|---|---|---|
| **M1：共享策略引擎** | 新建 `packages/security-policy`（含 `/catalog` 纯浏览器子入口与 MCP 64 字符 `publicToolName` 派生）；收敛 `redactor.ts` 与 `compose.ts` 正则；适配 `apps/server/Dockerfile`、workspace 依赖、根 `tsconfig.json` 与 `check-architecture-boundaries.mjs` | 新增 `scripts/check-security-policy.mjs`（验证端云隔离 HMAC 脱敏、公开示例凭据白名单、低置信四步降噪、ReDoS 与冒烟检查、不存在路径回溯 `realpathSync.native`、OS 大小写与 `/private/` 归一化、`.env` 保护与模板放行、`apply_patch` 解析、轻量 Shell 分词还原 `c"at"` / 递归解包 `bash -c` 与双引号 `"$(...)"` / 拦截 `git diff --no-index ~/.ssh/id_rsa`、RFC 6890 CIDR 归类、MCP 64 字符哈希名派生）；`pnpm run check:architecture` |
| **M2：协议与服务端硬管控** | `PROTOCOL_VERSION = 11`、`TOOL_NAME` 放宽与 `v10` 安全过滤裁剪、`compose.ts` 统一 `ResolvedComposeCapabilities` 与指纹隔离；`Migration 32`（含 `dlp_hmac_key_sealed` 与 `audit_events_action_at` 索引）；`proxy.ts` 与 `mcp-proxy.ts` 硬 DLP（含 Responses `function_call_output` 提取、并行 `tool` 尾部消息界定、历史自动脱敏并刷新 `requestByteLength`、`audit` 超时不 `503`、Batch 整批逐项回包、应急旁路开关）；观察态 60s 窗口去重、`/v1/audit` 严格校验与 `/admin/api/security/dlp-stats` 三员分立权限闭环 | 扩展 `scripts/check-protocol.mjs` 与 `scripts/check-security-controls.mjs`：真实 HTTP 模型/MCP 桩验证 `audit`/`redact`/`block`、Responses `function_call_output` 拦截、并行多 `tool` 消息拦截与历史污染自动脱敏、HMAC 密钥独立轮换、Batch 部分命中整批逐项回包、逃生旁路降级、`v10` 客户端接收含 MCP 禁用策略时不报错拒收、三员分立下 `secadmin` 访问 `dlp-stats` 成功且 `sysadmin` 改安全策略返回 `403`、审计表零明文；SQLite + PostgreSQL 双库验证 `Migration 32` |
| **M3：端侧统一守卫与运行时锁定** | `extension.ts` 注入受控 `clientHome`；`src/workbench-plugin/host/security/` 挂载；无预筛 `agent.ctx.tools.restrict({ deny })`（兼容 PTC 根与异步 MCP，含 `load_tools` 封锁）；`reconcile.ts` 联动 `ptc-runtime` `disableNodeApi: true`、`cua.disabled` 与 `permission` `danger-full-access` 锁定；`tools/pre-execute` 基于公开 `approval.overrideOf` 决议；`tools/post-execute` 覆盖全量工具分支（含 `bash` `promoted`、`job_output`、`terminal_*`、`grep`/`glob` 后置路径过滤、`run_code` 图文保结构、`mcp__*` `result.value` 清洗）并注入 `additionalContexts`；`mcpPolicy.allowUserDefined: false` 双重闭环；父目录 `fs.watch` 热重载与离线上报队列 `queue_dropped` 汇总 | 新增 `scripts/check-workbench-security.mjs`：加载真实上游 `dsh` Loader 树（同时覆盖 `standard` Native 根与 `ptc` 根）验证工具列表与 PTC 绑定裁剪、`disableNodeApi: true` 阻断 `run_code` 内 `import('node:fs')` / `fetch`、`grep` 缺省 `path` 不泄漏 `.env`、`approval: 'never'` 下 `onNonInteractive` 决议、图文混合与 PTC 嵌套 MCP 下 `post-execute` 清洗不丢图且不抛 Schema 错误、`allowUserDefined: false` 清空非托管 MCP、原子 `rename` 热重载生效 |
| **M4：控制台与工作台 UI 及全量门禁** | 控制台 `page-security.js`（近 7 天命中统计、部门/成员分级覆盖、成员生效策略排查、样本模拟测试器、密钥轮换）、演进 `page-profiles.js`（7 大能力域与 5 项快捷模板）与 `page-audit.js`；工作台企业只读摘要卡片与个人 4 开关分区；更新根目录 `CHANGELOG.md` 与 `apps/console/CHANGELOG.md` 的 `[Unreleased]` | 扩展 `scripts/check-console-logic.mjs`、`scripts/check-workbench-plugin.mjs` 与 Playwright E2E（精确语义选择器验证 `secadmin`/`auditor`/`sysadmin` 三员分立界面与操作闭环、DLP 模拟测试器、硬/软管控来源标识）；执行 `pnpm run lint && pnpm run check:console && pnpm run check:ci` |

### 7.2 升级兼容性与发布顺序

1. **推荐升级顺序**：先升级管理控制台与服务端（`console-v*`），再升级桌面客户端（`v*`）。
2. **默认零回归**：`Migration 32` 应用后 `gateway_dlp_enabled` 默认为 `0`、`gateway_dlp_action` 默认为 `'audit'`、`blockHistoricalMessages` 默认为 `false`；在管理员显式启用前，服务端网关转发与现有客户端行为保持一致。
3. **跨版本平滑兼容**：服务端通过 `ResolvedComposeCapabilities.securityPolicy` 隔离 `protocol >= 11` 与 `protocol < 11` 设备的缓存及指纹；`protocol < 11` 旧客户端收到经过旧版 `TOOL_NAME` 正则安全过滤的扁平 `tools.deny` 数组，保持稳定运行。

### 7.3 测试策略要求

全量测试禁用函数或对象级 Mock，统一基于真实进程、真实 SQLite 与 PostgreSQL（`DSMATRIX_CHECK_DATABASE_URL`）、真实上游 `dsh` Loader 树（同时覆盖 Native 与 PTC 模式）、本地真实 HTTP 协议桩及 Playwright 浏览器环境执行，Playwright 选择器必须精确限定控件角色与语义名称。
