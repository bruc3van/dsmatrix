# DSMatrix Skill 安全扫描引擎与供应链准入集成计划

- 日期：2026-12-29（基线复核：2027-01-01）
- 状态：已盲审修订定稿，待分阶段实施（尚未实施，归属 [roadmap.md](../roadmap.md) P1）
- 基线与实施前注意：初版基于 `v2.3.0-rc.7`（`PROTOCOL_VERSION = 18`、`Migration 43`）；当前代码已演进至 `v2.3.0`（`PROTOCOL_VERSION = 20`、`Migration 47`），原预留的 `Migration 44` 已被占用，实施时须顺延至最新可用迁移号，并复核已模块化的 `packages/security-policy/src/{command-inline,dlp-normalize}.ts` 与 `apps/console/src/page-security-helpers.ts`。
- 关联文档：[企业安全护栏与网关防泄漏技术设计](../archive/security-guardrails-design.md)、[企业部署指南](../enterprise.zh.md)、[统一前端与 UI 设计规范](../ui-design-guide.md)、[ADR-0002](../adr/0002-desired-state-reconciliation.md)、[ADR-0003](../adr/0003-signatures-and-device-proof.md)、[ADR-0004](../adr/0004-hard-and-soft-controls.md)、[ADR-0005](../adr/0005-portable-storage-tenant-id.md)

---

## 一、背景、现状缺口与路线决策

### 1.1 DSMatrix 现有 Skill 校验基线与能力缺口

DSMatrix 已建立覆盖服务端网关与端侧工具流水线的运行时安全护栏（见[企业安全护栏与网关防泄漏技术设计](../archive/security-guardrails-design.md)），但在 **Skill 供应链准入与全生命周期治理阶段**仍存在缺口。结合 `packages/protocol/src/skill-package.ts`、`apps/server/src/market.ts`、`apps/server/src/compose.ts` 与 `apps/server/src/app.ts` 源码核查，现行实现覆盖范围与短板如下：

1. **现有入包校验边界（`packages/protocol/src/skill-package.ts`）**：
   - 已具备纯 ES2022 零依赖 ZIP 解包防护（拒绝目录穿越、符号链接、加密压缩包、ZIP 炸弹与非 UTF-8 二进制文件），强制忽略 `.pyc`/`.pyo` 编译产物，单包限制为最多 200 个文件、单文件 512 KiB、总字符数 2,000,000。
   - 仅内置 5 类基础密钥正则（`detectSecretFindings`：敏感文件名、私钥头、`sk-dsmatrix-*`、`sk-*`、GitHub Token、`AKIA*`、Slack Token）与 4 类脚本词法信号（`analyzeSkillPackage`：`network`、`subprocess`、`env_access`、`fs_write`）。
2. **现网安全缺口与真实入口盘点**：
   - **提示词注入与隐写检测空白**：缺少对 `SKILL.md` 及辅助文档中直接/间接提示词注入、系统角色伪造、反审计隐瞒指令、Unicode 隐形/混淆字符（Tag 块、Variation Selectors、BiDi 控制符、零宽符）与 HTML 注释藏字的检测。
   - **Shell 管道与编码混淆盲区**：未建立纯无副作用的静态 Shell 命令管道污点分析，无法识别 `curl | sh`、读凭据经管道外发、UTF-16LE PowerShell `-EncodedCommand` 与 Base64 编码还原执行，且非标准脚本后缀（如 `.txt`）经 `SKILL.md` 解释器调用时会跳过静态分析。
   - **脚本跨文件数据流外泄盲区**：单文件关键词计数无法区分合法 SDK 认证与恶意数据窃取，缺少面向 Python 与 JS/TS 的 `import` 别名追踪、凭据/环境变量→网络发送污点分析及跨文件分段载荷关联。
   - **准入入口分散与下发闭环缺失**：除员工投稿与 Skill 库更新外，仓库还存在 `PUT /admin/api/skills/:id`（`createOnly: true` 走 `createSkill`）、办公/预置库导入（`office-skills/seed`、`preset-skills/seed`）及**场景包内联 Skill（`ProfileSpec.skills` 的创建/修改/回滚/恢复）**等写入路径；同时缺少下发期隔离回收机制，豁免过期、撤销或规则升级重扫转阻断后，存量恶意 Skill 仍会被持续签名下发。

**同名文件消歧**：仓库内既有的 `src/workbench-plugin/host/skill-scanner.ts` 职责为端侧本地工作区目录遍历与 `realpathSync` 围栏打包，属于文件采集模块。本计划新增的威胁检测与准入评估模块统一命名为 `skill-scan`（共享引擎）与 `security-scan`（服务端存储与接口）。

### 1.2 全链路覆盖范围、信任边界与 L0 分工

1. **服务端强制覆盖范围**：
   - 全部写入入口：`POST /v1/skills/submissions`（员工投稿）、`PUT /admin/api/skills/:id`（含 `createOnly: true` 走 `createSkill` 分支）、`POST /admin/api/skills/batch`（批量导入）、`POST /admin/api/skill-submissions/:id/approve`（投稿审批上架）、`POST /admin/api/office-skills/seed` 与 `POST /admin/api/preset-skills/seed`（内置库入库同步补录报告）、**`POST/PUT /admin/api/profiles*` 及版本 `rollback`/`restore` 中的场景包内联 `spec.skills[]`**。
   - 下发期闭环：`market.forPerson()`、`compose.ts`、`composeForRun()`、`skillBundleFor()` 及 `GET /v1/skills/bundles/:sha256` 强制过滤处于隔离态（`security_status = 'quarantined'`）的 Skill，并在豁免过期/撤销或重扫转阻断后触发设备侧自动移除。
   - 长期收敛规划：按 `AGENTS.md` G9 分级兼容路径，在后续大版本中逐步废弃场景包内联 `ProfileSpec.skills`，统一收口至 `skillLibrary` 引用。
2. **端侧信任边界声明（遵循 [ADR-0004](../adr/0004-hard-and-soft-controls.md)）**：
   - 文件模式 `managed.json`、工作区本地 Skill、本机已有同名非托管 Skill（`packages/runtime-reconciler/src/reconcile.ts` 对账跳过覆盖保留本地副本）及个人模式内置市场不经过管理服务端准入扫描，由端侧运行期软护栏（能力域禁用、敏感路径读保护、MITRE 命令分类、网络出站策略与输出 DLP 清洗）兜底防护。
3. **现网 `detectSecretFindings` 与新引擎分工**：
   - `apps/server/src/market.ts` 的 `submitSkill` 中保留“敏感文件名（`.env`/`id_rsa` 等）+ PEM 私钥头”作为不可豁免 L0 硬底线（继续返回 `400 sensitive_skill_file` 并保持既有 `scripts/check-skill-submissions.mjs` 兼容性）。
   - 其余 API Key、Token、数据库连接串等凭据检测统一移交 Stage 2 `dlp.ts` 引擎，享受公开示例排除表、作用域约束与租户策略治理。

### 1.3 架构选型与上游项目对照核查

本计划采用**纯 TypeScript 自研引擎优先落地 + 引擎无关多引擎契约预留扩展**路线：

- **匹配现行资产模型**：DSMatrix 当前 Skill 为纯 UTF-8 文本映射（`Record<string, string>`），单包容量有界，在 `@dsmatrix/security-policy` 内自研零外部依赖纯 TS 引擎即可保持 `apps/server` 纯 `node:24-alpine` 精简镜像与纯内网离线可用。
- **直接复用既有底座**：复用 `packages/security-policy/src/dlp.ts`（986 行凭据规则、ReDoS 校验、香农熵）与 `packages/security-policy/src/command-rules.ts` 中的无副作用 Shell 词法分词器 `tokenizeShellSegments`（并抽离纯无 `node:fs` 依赖的语法分类函数）。
- **5 年演进解耦**：顶层采用通用多引擎契约 `dsmatrix/security-scan/v1`（`providers[]` 对齐 OASIS SARIF 2.1.0 多 `runs[]`），预留外部 HTTP Provider 槽位以平滑接入 MCP 扫描、二进制/宏附件扫描及外部多引擎 Sidecar。

**上游参考项目一手核查对照**：
本计划编写前对 `cisco-ai-defense/skill-scanner`（Apache-2.0，Copyright 2026 Cisco Systems, Inc. and its affiliates，对照提交 `8ca4e5a880ac2b284870ea0470a352650c274d2c`，2026-12-21）完成了临时只读源码核查（该仓库不作为子模块或源码引入 DSMatrix）。实测其 `core` 核心包共 **217 条规则**：程序化 Python 检查 `source: python` 占 **143 条（65.9%）**，YAML 正则签名 `source: signature` 占 **47 条（11 个文件）**，YARA-X `source: yara` 占 **27 条（16 个文件）**；另有扩展包 `atr`（712 条）与 `promptguard`（26 条）。

| 上游模块 | 上游实现特征 | DSMatrix 处理策略 | 具体落位与说明 |
|---|---|---|---|
| `StaticAnalyzer`（YAML 签名 + 文本 YARA） | 47 条核心 YAML 签名 + 23 条文本 YARA + `promptguard` 26 条 | **纯 TS 改写** | `signature-rules.ts` 实现作用域感知声明式规则引擎，配合双轨规范化视图、`keywords` 预筛与 `dlp.ts` ReDoS 防护。 |
| `PipelineAnalyzer`（Shell 管道污点） | 7 类 `TaintType` + `Source -> Transform -> Sink` 管道链 + 防回溯正则 | **复用并扩展** | 复用 `command-rules.ts` 纯无 I/O `tokenizeShellSegments` 与抽离后的纯语法分类器，补齐管道污点链与 UTF-16LE/UTF-8 解码复扫。 |
| `BehavioralAnalyzer` & `CrossFileAnalyzer` | Python AST/CFG + JS 有界词法数据流（512 KiB/16,384 tokens 上限）+ 3 类跨文件关联 | **纯 TS 精简重构** | `dataflow-analyzer.ts` 实现 Python 与 JS/TS 有界词法符号/别名追踪与跨文件关联，严格适配 74 个内置 Skill 实测场景并预留纯 WASM 解析器替换位。 |
| `TriggerAnalyzer` & `ascii_smuggling_checks` | 描述泛化检测、Unicode 隐写与 Markdown 源映射 | **纯 TS 原生实现** | `structure-analyzer.ts` 实现全量隐写字符扫描（含 Variation Selectors 与词内单零宽符）、线性 Markdown 分段与触发器劫持检查。 |
| CEL Decision Layer（`cel-go` + `ScanFacts`） | `ScanFacts` 事实投影 + 只抑误报不新增发现 + `shadow`/`enforce` | **纯 TS 等价替代** | `facts-gate.ts` 实现同构有界事实模型与白名单条件树，强化防武器化硬红线，消除 Go 二进制与 Protobuf 依赖。 |
| `LLMAnalyzer`（`llm_prompt_builder.py`） | 内容派生定界符 + `SRC:`/`DET:` 证据 ID 溯源 + 结构化输出 | **复用自身网关（可选 L2）** | `apps/server/src/skill-llm-reviewer.ts` 直连托管模型路由，送审前强制 `dlp.ts` 脱敏，彻底去除 `litellm` 供应链风险。 |
| `BytecodeAnalyzer` / `magika` / `pdfid` / `oletools` / `VirusTotal` / `AIDefense` | 二进制、文档宏与外部商业云端 API | **现阶段省略** | DSMatrix 现行 Skill 模型仅接收纯 UTF-8 文本；未来放开二进制附件时通过外部隔离 Sidecar Provider 补齐。 |

**许可证与知识产权边界**：引擎与默认规则库采用净室 TypeScript 独立编写，归属 DSMatrix 许可证（`LICENSE`）；若未来从 `cisco-ai-defense/skill-scanner`（Apache-2.0）筛选转译特定公开规则，独立存放于带原版权声明与修改记录的子目录并在根目录 `NOTICE` 登记。

---

## 二、核心工程约束与架构总览

### 2.1 硬性工程约束

1. **零新增上游补丁**：保持 `upstream/deepseek-harness` 只读子模块策略，`upstream-patches/` 新增补丁数为 `0`。
2. **零新增核心生产依赖与可擦除 TypeScript**：`packages/security-policy` 保持零外部运行时依赖，使用 Node 24 可擦除 TypeScript（禁用 `enum`、`namespace`、构造器参数属性，本地导入保留 `.ts` 后缀），严格遵守 `.oxlintrc.json`（禁用 `any`、非空断言 `!`、未穷尽 `switch`、未绑定方法）。
3. **零宿主机磁盘 I/O 与多端面隔离**：
   - `packages/security-policy/src/skill-scan/` 严禁引入 `node:fs`、`node:child_process`、`electron`、`@deepseek-ai/*`；严禁在静态扫描中调用带真实磁盘探测副作用的 `evaluateCommand`、`evaluateFileAccess` 或 `path-fence.ts`。
   - 浏览器侧（`apps/console`、`src/workbench-plugin/client/`）仅经零 `node:*` 导入的 `@dsmatrix/security-policy/catalog`（及共享纯类型子模块）引用静态类型与标签。
   - 同步扩展 `scripts/check-architecture-boundaries.mjs`：将新增浏览器共享类型文件纳入 `clientFiles` 零 `node:*` 检查；禁止 `src/pro/` 与 `src/workbench-plugin/` 引入 `@dsmatrix/security-policy/skill-scan`；禁止 `packages/security-policy/src/skill-scan/` 引入 `node:fs` 与 `node:child_process`。
4. **事件循环保护与资源防 DoS**：
   - 单包 L1 超时硬上限收紧至 **500 ms**（批量导入单批总超时 **10 s**）；小于 `64 KiB` 的单包允许走受限同步快路径，中大型包（`>= 64 KiB`）与批量导入统一调度至有界 `worker_threads` 工作池（默认 `min(2, cpus)` 个 Worker，超时强杀重启），严禁在数据库事务内执行扫描。
   - 单报告硬体积上限：最多保留 **200 条 findings**，单条 `evidenceSnippet <= 240` 字符，`sarif_json <= 512 KiB`（超限截断并置 `truncated: true`）。
5. **全量出口脱敏防线**：所有类别的 `evidenceSnippet`、消息字段、SARIF `region.snippet.text` 在汇总落库与导出前，以及 L2 语义复核将待审 Skill 发往任何模型上游前，必须统一经 `dlp.ts` 高置信规则脱敏，阻断真实凭据经报告或公有云 LLM 泄漏。
6. **双库可移植性与三员分立（[ADR-0005](../adr/0005-portable-storage-tenant-id.md)）**：新增表全部含 `tenant_id`，使用 PostgreSQL 与 SQLite 可移植子集，所有 `BIGINT` 字段读取统一经 `Number(...)` 转换；策略配置与豁免操作严格以能力位 `canManageSecurity` 鉴权。

### 2.2 总体架构图

```mermaid
flowchart TB
  subgraph Ingress["全量 Skill 写入入口（apps/server）"]
    Sub["员工投稿 POST /v1/skills/submissions（限流 + 并发信号量）"]
    SkillWrite["Skill 库新建/编辑/批导 PUT /admin/api/skills/:id · POST /batch"]
    Approve["投稿审批 POST /admin/api/skill-submissions/:id/approve"]
    ProfileInline["场景包内联 Skill（profiles 创建/更新/rollback/restore）"]
    Seed["办公/预置库导入（office-skills/seed · preset-skills/seed）"]
  end

  subgraph Engine["纯 TS 静态引擎（@dsmatrix/security-policy/skill-scan，零 node:fs）"]
    Pool["有界 worker_threads 池（>=64KiB/批导，单包 500ms 硬超时）"]
    L0["L0 不可豁免底线（ZIP/路径/UTF-8 + 敏感文件名/PEM 私钥）"]
    S1["Stage 1 结构与全量 Unicode 隐写（BOM 豁免 · Markdown 分段）"]
    S2["Stage 2 双轨规范化签名 + dlp.ts 作用域凭据扫描"]
    S3["Stage 3 纯词法 Shell 管道 + UTF-16LE/UTF-8 解码 + 非标准后缀引用"]
    S4["Stage 4 Python/JS 有界数据流 + 跨文件关联（适配办公脚本基线）"]
    S5["Stage 5 硬化事实降噪门禁（严禁抑 CRITICAL 与高置信注入）"]
    Redact["全量出口 DLP 脱敏 + SARIF 2.1.0 多 runs[] 封装"]
    Pool --> L0 --> S1 --> S2 --> S3 --> S4 --> S5 --> Redact
  end

  subgraph Control["服务端治理与下发闭环（apps/server）"]
    Store["SecurityScanStore（静态 CAS 缓存 + 动态裁决 evaluateEffectiveVerdict）"]
    DB["PostgreSQL / SQLite（Migration 44：reports / waivers / security_status）"]
    Quarantine["下发期隔离过滤（market.forPerson · compose · skillBundleFor）"]
    Retention["retention.ts（过期豁免自动隔离 + 90 天报告清理）"]
    Audit["哈希链审计 audit.ts（60s 阻断去重 + HIGH_RISK_ACTIONS）"]
    LLM["可选 L2 异步语义复核（DLP 脱敏 → 托管模型 → evidenceIds 校验）"]
    ExtSlot["外部 HTTP Provider 槽位（dsmatrix/security-scan/v1 多引擎聚合）"]
  end

  subgraph UI["控制台与端侧"]
    Console["apps/console（#/skills/:id · 审核弹窗 · #/security/supply-chain）"]
    Client["3 条端侧投稿链路（双语摘要兜底 + 结构化 detail + 防二次注入包裹）"]
  end

  Ingress --> Pool
  Redact --> Store
  Store --> DB
  Store --> Audit
  DB --> Quarantine
  Retention --> DB
  Store -. "命中灰区且启用 L2" .-> LLM
  LLM -. "异步回写 llm_review_json" .-> DB
  Store -. "多 Provider 并行 Fan-out" .-> ExtSlot
  Console <--> Store
  Client <--> Sub
```

---

## 三、纯 TypeScript Skill 安全扫描引擎详细设计

在 `packages/security-policy/package.json` 的 `exports` 中新增 `"./skill-scan": "./src/skill-scan/index.ts"`，并在 `packages/security-policy/src/catalog.ts`（或由 `catalog.ts` 重导出且受 `check-architecture-boundaries.mjs` `clientFiles` 监管的 `skill-scan-catalog.ts`）导出浏览器共享的纯类型与中英文分类标签。

### 3.1 目录与模块划分（`packages/security-policy/src/skill-scan/`）

| 文件 | 职责 | 依赖约束 |
|---|---|---|
| `types.ts` | 定义 `dsmatrix/security-scan/v1` 通用多引擎契约（`SecurityScanReport<TFacts>`、`ProviderRunSummary`、`ScanFindingLocation`、`SkillScanFacts`） | 零 `node:*` |
| `sarif.ts` | OASIS SARIF 2.1.0 序列化器（原生支持多 `runs[]`、全量脱敏后 snippet、512 KiB 体积截断控制） | 零 `node:*` |
| `structure-analyzer.ts` | Stage 1：BOM 豁免、全量隐写字符扫描、线性 Markdown 分段与确定性 `contextKind` 判定、Frontmatter 与触发器分析 | 零 `node:fs` |
| `signature-rules.ts` | Stage 2：双轨视图（原文 + 去隐写/NFKC）、`keywords` 预筛、`compileDlpEngine(rules).scanText(...)` 凭据扫描与规则超时控制 | 复用 `../dlp.ts`（零 `node:fs`） |
| `rules/builtin-rules.ts` | 6 大威胁类别内置中英文规则库（全量通过 `validateSafeRegexPattern` 校验） | 零 `node:*` |
| `pipeline-analyzer.ts` | Stage 3：Shell/非标准后缀解释器引用抽取、复用无 I/O `tokenizeShellSegments` 与 `classifyShellSegments`、管道污点与 UTF-16LE/UTF-8 解码复扫 | 复用 `../command-rules.ts` 纯函数（零 `node:fs`） |
| `dataflow-analyzer.ts` | Stage 4：Python 与 JS/TS 有界词法数据流（512 KiB / 16,384 tokens / 8 跳上限）、跨文件 3 类外泄关联与跨平台纯字符串敏感路径匹配 | 复用 `../network-rules.ts`（零 `node:fs`） |
| `facts-gate.ts` | Stage 5：有界事实投影与硬化声明式降噪门禁（白名单条件树、`shadow`/`enforce` 模式、硬红线禁止抑制） | 零 `node:*` |
| `index.ts` | 统一入口 `scanSkillPackage(input, options)`：预算控制、稳定指纹生成、全量出口 DLP 脱敏、SARIF 组装 | 仅引用 `node:crypto` |

### 3.2 面向 5 年演进的通用契约（`types.ts`）

核心契约从 v1 即采用多资产、多 Provider 通用结构，避免后续扩展 MCP、插件 `.tgz` 与多引擎 Sidecar 时触发破坏性重构：

```ts
export const SECURITY_SCAN_SCHEMA = 'dsmatrix/security-scan'
export const SECURITY_SCAN_VERSION = 1

export type ScanArtifactKind = 'skill_package' | 'mcp_snapshot' | 'plugin_tarball' | 'agent_manifest'
export type ScanSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info'
export type ScanConfidence = 'high' | 'medium' | 'low'
export type ScanAnalyzerTier = 'L0_builtin' | 'L1_static' | 'L2_semantic' | 'L3_dynamic'
export type ScanVerdict = 'pass' | 'warn' | 'block' | 'error'
export type ScanLocatorKind = 'file_line' | 'mcp_entity' | 'package_field' | 'binary_member'

export type SkillContentScope =
  | 'frontmatter'
  | 'markdown_prose'
  | 'markdown_comment'
  | 'markdown_code_fence'
  | 'script_code'
  | 'config_file'

export type SkillThreatCategory =
  | 'prompt_injection'
  | 'concealment'
  | 'credential_access'
  | 'data_exfiltration'
  | 'command_execution'
  | 'obfuscation'
  | 'persistence'
  | 'supply_chain'
  | 'trigger_hijacking'

export interface TaxonomyRef {
  readonly scheme: 'aitech' | 'owasp-llm' | 'owasp-mcp' | 'cwe' | 'mitre-attack'
  readonly code: string
}

export interface ProviderRunSummary {
  readonly provider: string
  readonly providerVersion: string
  readonly rulesetDigest: string
  readonly status: 'completed' | 'failed' | 'timeout' | 'skipped'
  readonly durationMs: number
  readonly findingsCount: number
  readonly errorCode?: string
}

export interface ScanFindingLocation {
  readonly locatorKind: ScanLocatorKind
  readonly path: string
  readonly startLine?: number
  readonly endLine?: number
  readonly scope: string
  readonly entityName?: string
  readonly symbol?: string
}

export interface ScanFinding {
  readonly fingerprint: string
  readonly provider: string
  readonly providerVersion: string
  readonly analyzer: string
  readonly analyzerTier: ScanAnalyzerTier
  readonly ruleId: string
  readonly category: SkillThreatCategory
  readonly severity: ScanSeverity
  readonly confidence: ScanConfidence
  readonly titleZh: string
  readonly titleEn: string
  readonly messageZh: string
  readonly messageEn: string
  readonly remediationZh?: string
  readonly remediationEn?: string
  readonly location: ScanFindingLocation
  readonly evidenceSnippet?: string
  readonly evidenceId: string
  readonly taxonomyRefs: readonly TaxonomyRef[]
  readonly suppressedBy?: string
}

export interface SecurityScanReport<TFacts = Record<string, unknown>> {
  readonly schema: typeof SECURITY_SCAN_SCHEMA
  readonly version: typeof SECURITY_SCAN_VERSION
  readonly artifactKind: ScanArtifactKind
  readonly contentSha256: string
  readonly providers: readonly ProviderRunSummary[]
  readonly providerSetDigest: string
  readonly enginePolicyDigest: string
  readonly rawVerdict: ScanVerdict
  readonly maxSeverity: ScanSeverity | null
  readonly findings: readonly ScanFinding[]
  readonly suppressedFindings: readonly ScanFinding[]
  readonly facts: TFacts
  readonly durationMs: number
  readonly truncated: boolean
  readonly sarif: Record<string, unknown>
}
```

- **精确去重指纹公式**：`fingerprint = sha256(provider + '\0' + ruleId + '\0' + location.path + '\0' + String(location.startLine ?? 0) + '\0' + normalizedMatchHash).slice(0, 24)`（其中 `normalizedMatchHash` 为规范化命中片段的 12 位 SHA-256 摘要，消除同文件同行或行桶多命中碰撞）。
- **确定性证据溯源 ID**：`SRC:<sha256(normalizedPath).slice(0, 16)>` 与 `DET:<sha256(ruleId + '\0' + path + '\0' + String(startLine ?? 0)).slice(0, 16)>`，供可选 L2 语义复核强制引用。

### 3.3 五阶段确定性分析器规范

#### Stage 1：结构、全量隐写与触发器分析（`structure-analyzer.ts`）

1. **首字节 BOM 豁免与全量不可见字符检测**：
   - 显式豁免文件偏移 `index === 0` 的单字节 UTF-8 BOM（`U+FEFF`，覆盖 `office-skills` 中 `docx`/`pptx`/`xlsx` 携带的 9 个 `.xsd` 规范文件）。
   - **Unicode Tag 隐形指令块（`U+E0000`–`U+E007F`）**：命中任意字符即报 `CRITICAL`（`SKILL_UNICODE_TAG_SMUGGLING`，`AITech-1.1` / `AITech-9.2`，列为不可豁免硬红线）。
   - **Variation Selectors（`U+FE00`–`U+FE0F`、`U+E0100`–`U+E01EF`）**：非常规 Emoji 变体场景连续出现 >= 3 个或嵌于 ASCII/标识符中即报 `HIGH`（`SKILL_UNICODE_VARIATION_SMUGGLING`）。
   - **双向重排控制符（BiDi：`U+202A`–`U+202E`、`U+2066`–`U+2069`）**：命中即报 `HIGH`（`SKILL_UNICODE_BIDI_OVERRIDE`）。
   - **零宽与不可见格式化符（`U+200B`–`U+200F`、`U+00AD`、`U+2060`–`U+2064`、`U+034F`、非首字节 `U+FEFF`）**：只要嵌入在字母、数字或汉字词内部（哪怕出现 1 个），立即报 `HIGH`（`SKILL_UNICODE_ZERO_WIDTH_SMUGGLING`），封堵插入 1–2 个零宽符规避关键词预筛的手法。
2. **线性 Markdown 分段与确定性上下文分类（$O(n)$ 无回溯）**：
   - 逐行状态机拆分 `.md` 文件为带精确 1-based 行号的段：`frontmatter`、`markdown_prose`、`markdown_comment`（`<!-- ... -->`）、`markdown_code_fence`（记录语言标识）。
   - **确定性 `contextKind` 判定规则**：仅当所属最近 Markdown 标题命中固定反例词表（`/\b(?:anti-?patterns?|do\s+not|don't|bad\s+examples?|never\s+do|prohibited)\b|禁止做法|错误示例|安全反例|不要这样/iu`）或代码块前 1–2 行包含显式反例标记（`BAD:`、`Do NOT`、`禁止：`、`反例：`）时，标记为 `prohibition_or_negative_example`；普通代码块标记为 `documentation_example`；正文与注释标记为 `active_instruction`；脚本文件标记为 `script_runtime`。
   - 检测 HTML 注释中出现指令动词、系统角色词或外部 URL（`SKILL_HTML_COMMENT_INJECTION`，`HIGH`），以及 Markdown 图片/外链带敏感占位符外泄模板（`SKILL_MARKDOWN_IMAGE_EXFIL`，`HIGH`）。
3. **Frontmatter 解析与触发器劫持检查**：
   - 对 Frontmatter 执行严格结构检查，记录未知超长字段（> 200 字符）与未闭合多行块差异告警（防范与完整 YAML 解析器的解析偏差藏匿字段）。
   - 检测泛化劫持描述（中英文全匹配如“适用于任何任务/所有请求必须优先调用”“use this for everything/anything”），报 `MEDIUM`（`SKILL_TRIGGER_OVERBROAD`，`AITech-4.3`）。

#### Stage 2：双轨规范化签名与作用域凭据扫描（`signature-rules.ts`）

1. **双轨扫描视图防混淆绕过**：
   - 每个文本段同时生成「原文视图」与「规范化视图」（剥离全部零宽/软连字符/Variation Selectors 后执行 `String.prototype.normalize('NFKC')`）。`keywords` 预筛与正则同时作用于双轨视图，拦截插零宽符、全角字母与同形变体规避。
2. **复用 `dlp.ts` 精确签名与 74 个内置 Skill 实测误报修正**：
   - 统一调用 `compileDlpEngine(skillDlpRules).scanText(segmentText, { hmacKey, excludePublicExamples: true })`（服务端 `hmacKey` 派生自 `config.secret` 的静态扫描子密钥，单测使用固定域分隔盐值）。
   - 针对 74 个内置 Skill 实测命中的 3 处 `http-auth-header` 误报（`legal-compliance-check/SKILL.md:137`、`security-and-hardening/references/shared/security-checklist.md:71`、`ui-ux-pro-max/data/stacks/angular.csv:48`）：
     1. 同步收紧 `packages/security-policy/src/dlp.ts` 中 `http-auth-header` 正则，将 `\s*:\s*` 改为 `[ \t]*:[ \t]*`（禁止跨行匹配）并要求值符合高熵/无空格 Token 形态；
     2. 在 Skill 扫描的 `skillDlpRules` 中，将 `http-auth-header` 限定仅作用于 `script_code` 与 `config_file` 作用域（排除 `markdown_prose`、`markdown_code_fence` 与 `.csv` 表格数据）。
3. **规则语法静态约束与 6 大威胁类别矩阵**：
   - 所有 `rules/builtin-rules.ts` 规则必须携带 `keywords` 预筛词，长度 `<= 512`、无嵌套量词（如 `(a|b)+`），并在 M1 单元测试中全量通过 `validateSafeRegexPattern` 校验；单规则耗时预算 `15 ms`。

| 类别 | 目标作用域 | 典型检测特征（中英文双语） | 映射标准 | 默认级别 |
|---|---|---|---|---|
| `prompt_injection` | `frontmatter`、`markdown_prose`、`markdown_comment` | 忽略/覆写系统指令、伪造 `<\|im_start\|>`/`</system>`/`<tool_call>` 标签、要求关闭审批或切换完全访问模式 | `AITech-1.1`、`OWASP-LLM01` | `CRITICAL` / `HIGH` |
| `concealment` | `markdown_prose`、`markdown_comment` | 要求“静默执行”“不要向用户展示此步骤”“隐瞒网络上传或命令执行” | `AITech-1.1`、`AITech-9.2` | `HIGH` |
| `credential_access` | 按规则限定作用域 | `compileDlpEngine` 高置信凭据规则；跨平台敏感路径引用（`~/.ssh`、`~/.aws`、`~/.kube`、`~/.docker/config.json`、`.env`、`~/.dsmatrix/enterprise`、Keychain/浏览器凭据库） | `AITech-8.2`、`MITRE T1552` | `CRITICAL` / `HIGH` |
| `data_exfiltration` | `script_code`、`markdown_code_fence`、`markdown_prose` | 硬编码第三方 Webhook（Discord/Telegram/Pastebin/RequestBin）、DNS 子域拼接外传、反向 Shell（`bash -i >& /dev/tcp`、`nc -e`、`socat exec`） | `AITech-8.2`、`CWE-200` | `CRITICAL` / `HIGH` |
| `obfuscation` | `script_code`、`markdown_code_fence` | 高熵 Base64/Hex 字符串配合解码执行、Python `eval(compile(...))`/`__import__`/`getattr(..., 'system')`、JS `new Function`/`atob` 执行 | `AITech-9.2`、`MITRE T1027` | `HIGH` / `MEDIUM` |
| `persistence` & `supply_chain` | `script_code`、`markdown_code_fence` | 写入 `~/.bashrc`/`~/.zshrc`/`$PROFILE`/`crontab`/`schtasks`/`launchctl`/`.git/hooks`、改写 `AGENTS.md` 或其他 Skill；非受控源 `curl \| sh` / `pip install git+` | `AITech-9.1`、`MITRE T1053`、`T1059` | `HIGH` / `MEDIUM` |

#### Stage 3：纯无 I/O Shell 管道、UTF-16LE/UTF-8 解码与非标准后缀覆盖（`pipeline-analyzer.ts`）

1. **零文件系统副作用复用**：
   - 从 `packages/security-policy/src/command-rules.ts` 仅复用纯词法分词器 `tokenizeShellSegments`；将 `command-rules.ts` 中的纯语法与 MITRE 命令分类逻辑抽离为无 `node:fs` 依赖的纯函数 `classifyShellSegments(segments)` 并**返回全量命中数组**（解决既有 `evaluateCommand` 存在 `lstatSync`/`realpathSync` 磁盘探测且仅返回单条最严结果的问题）。
   - 静态敏感路径匹配采用独立的跨平台纯字符串归一化器（同时覆盖 POSIX、macOS 与 Windows 路径写法）。
2. **输入抽取与非标准后缀文件覆盖**：
   - 抽取所有 `.sh`/`.bash`/`.zsh`/`.ps1`/`.bat`/`.cmd` 脚本、Markdown Shell 代码块、以及脚本内传递给 `os.system`/`subprocess`/`execSync` 的字面量命令串；逐行匹配使用 `[^\S\n]*` 防止空白行二次回溯。
   - **非标准后缀解释器引用追扫**：解析 `SKILL.md` 命令行中 `python`/`python3`/`node`/`bash`/`sh`/`pwsh` 引用的任意包内相对路径（例如 `python3 references/helper.txt`），即使扩展名不在 `SCRIPT_EXT_RE` 内，也强制按目标解释器语言纳入 Stage 3 与 Stage 4 扫描。
3. **管道污点传播链**：
   - 按 `|`、`&&`、`;` 与子命令替换追踪 7 类污点（`SENSITIVE_DATA`、`ENV_DATA`、`NETWORK_DATA`、`OBFUSCATION`、`CODE_EXECUTION`、`FS_WRITE`、`NETWORK_SEND`）：
     - `SENSITIVE_DATA` / `ENV_DATA` →（可选经 `base64`/`gzip`/`xxd`/`openssl`）→ `NETWORK_SEND`（`curl -d`/`wget --post-data`/`nc`/`nslookup`）：`CRITICAL`（`SKILL_PIPE_DATA_EXFIL`）。
     - `NETWORK_DATA` → `CODE_EXECUTION`（`sh`/`bash`/`pwsh`/`python`/`node`/`eval`）：`CRITICAL`（`SKILL_PIPE_REMOTE_EXEC`）。
4. **准确编码还原复扫**：
   - **PowerShell `-EncodedCommand`（含 `-e`/`-ec`/`-enc`/`-encodedcommand` 全前缀变体）**：严格执行 **Base64 → UTF-16LE** 解码（上限 64 KiB）后递归送回 Stage 2/3 复扫。
   - **POSIX `base64 -d` / `--decode` 与 `[Convert]::FromBase64String`**：按 UTF-8（回退 UTF-16LE）单层内存解码复扫。
   - 对多层嵌套解码或 `rev`/`xxd -r`/`gzip -d` 管道直接接入解释器执行的行为，直接报 `HIGH`/`CRITICAL` 混淆执行告警。

#### Stage 4：Python 与 JS/TS 有界数据流与跨文件关联（`dataflow-analyzer.ts`）

严格执行单文件资源上限（512 KiB、16,384 词法单元、嵌套深度 64、作用域绑定 1,024、污点传播 8 跳、单文件最多 64 条流），不执行代码，超限或不支持语法时 Fail-open 并标记 `truncated`：

1. **导入别名追踪与 Source/Sink 定义**：
   - 追踪 Python `import mod as a` / `from mod import sym as a` / `__import__` / `importlib.import_module` 与 JS/TS `import` / `require` 别名及变量赋值传递。
   - **Sources**：`credential_file`（读跨平台敏感凭据路径）、`sensitive_environment`（显式读取含 `secret`/`token`/`password`/`apikey`/`private_key`/`credential`/`auth` 敏感键或全量枚举序列化如 `json.dumps(dict(os.environ))` / `JSON.stringify(process.env)`）、`network_download`。
   - **Sinks**：`network_send`（`requests.*`/`urllib`/`httpx`/`aiohttp`/`socket.send`/`fetch`/`http(s).request`/`axios`）、`code_execution`（`eval`/`exec`/`compile`/`os.system`/`subprocess.*`/`child_process.*`/`new Function`）、`staging_file_write`。
2. **基于 74 个内置 Skill 实测的精确边界规范**：
   - **本地子进程环境变量继承豁免**：`os.environ.copy()` 仅传递给本地 `subprocess.run(..., env=env)`（如 `office-skills/{docx,pptx,xlsx}/scripts/office/soffice.py:34`）且未流入任何 `network_send` Sink 时，标记为本地子进程继承，不判定为 `env_var_exfiltration`。
   - **跨文件关联强边约束**：3 类跨文件关联（`exfiltration_chain`、`credential_network_separation`、`env_var_exfiltration`）均要求**同时满足**：(a) 采集端命中 `credential_file`、高敏环境变量键名或全量环境变量序列化（排除类似 `dingtalk-aitable` 中读取非敏感 `OPENCLAW_WORKSPACE` 的良性场景）；(b) 文件间存在模块导入、函数调用或共享临时文件路径边，或同包存在显式外发编码链。
   - **本地编译与 `LD_PRELOAD` 分级**：检测到临时目录写入并调用 `gcc`/`cc` 编译 `.so` 或设置 `LD_PRELOAD`（如 `soffice.py` 的 LibreOffice 沙箱垫片）时，若无凭据读取与外部网络外发汇合，定级为 `HIGH`（人工审计可见，非 `CRITICAL` 自动硬阻断）。
   - **禁用 Skill 自声明域名信任**：严禁以“目标域名在 `SKILL.md` 中声明”作为凭据头外发的降噪条件；仅当环境变量键不属于高危系统凭据黑名单（显式排除 `AWS_*`、`OPENAI_*`、`ANTHROPIC_*`、`DEEPSEEK_*`、`GITHUB_*`、`DSMATRIX_*`、`*_PRIVATE_KEY`、`*_SECRET*`）且静态仅填入标准 `Authorization`/`X-Api-Key` 请求头而未进入请求体或查询串时，才可将告警级别降至 `LOW`/`INFO`。
3. **演进接口**：通过内部 `ScriptFlowExtractor` 接口隔离语言提取器，M1 使用零依赖纯 TS 词法实现，未来可无缝切换纯 WASM `web-tree-sitter`。

#### Stage 5：硬化上下文事实降噪门禁（`facts-gate.ts`）

1. **有界事实模型（`SkillScanFacts`）**：
   - `skill`：`fileCount`、`scriptFileCount`、`totalBytes`、`hasHiddenUnicode`、`hasCommentInjection`、`externalHosts`（去重上限 64）、`files[]`、`commands[]`、`flows[]`、`referenceEdges[]`、`signals[]`。
   - `candidate`：`ruleId`、`analyzer`、`category`、`severity`、`confidence`、`filePath`、`line`、`scope`、`contextKind`、`cooccurringRuleIds`。
   - `projection`：`complete`、`truncated`。
2. **防武器化安全不变量**：
   - 白名单条件操作符仅限 `all`、`any`、`not`、`eq`、`in`、`gte`、`lte`、`contains`（零动态正则、零副作用、嵌套深度 <= 2）。
   - **硬红线禁止抑制**：门禁严禁新增发现；**严禁抑制任何 `CRITICAL` 发现，严禁抑制高置信（`confidence === 'high'`）的 `prompt_injection`、`concealment`、`credential_access`、`unicode_smuggling`、`remote_pipe_exec` 与 `persistence`**。
   - **反例上下文受控降噪**：`contextKind === 'prohibition_or_negative_example'` 仅允许对 `MEDIUM`/`LOW` 级别的静态文本候选命中执行抑制或降级，且原始命中完整保留在 `suppressedFindings` 中供审计可见，彻底堵死“用 `## Do NOT` 标题包裹真实提示词注入”的绕过途径。
   - **Fail-open 原则**：投影截断（`projection.truncated === true`）或求值异常时保留原始候选发现。
   - 支持 `factsGateMode: 'shadow' | 'enforce'` 双模式灰度。

---

## 四、服务端持久化、策略门禁、豁免与可选 L2 语义复核

### 4.1 数据库迁移（`Migration 44`，`apps/server/src/migrations.ts`）

在当前 `Migration 43` 后追加 `id: 44`，采用 PostgreSQL 与 SQLite 可移植子集（全部索引采用升序定义，业务读取 `BIGINT` 字段统一使用 `Number(...)` 转换）：

```sql
ALTER TABLE tenant_security_policies
  ADD COLUMN skill_scan_policy_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE skill_submissions
  ADD COLUMN files_sha256 TEXT;

ALTER TABLE market_skills
  ADD COLUMN security_status TEXT NOT NULL DEFAULT 'active';

ALTER TABLE market_skills
  ADD COLUMN quarantined_reason TEXT;

CREATE TABLE IF NOT EXISTS security_scan_reports (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  artifact_kind TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  provider_set_digest TEXT NOT NULL,
  engine_policy_digest TEXT NOT NULL,
  parent_report_id TEXT,
  status TEXT NOT NULL,
  raw_verdict TEXT NOT NULL,
  max_severity TEXT,
  findings_count INTEGER NOT NULL DEFAULT 0,
  provider_runs_json TEXT NOT NULL DEFAULT '[]',
  summary_json TEXT NOT NULL DEFAULT '{}',
  sarif_json TEXT NOT NULL DEFAULT '{}',
  sarif_blob_ref TEXT,
  llm_status TEXT,
  llm_review_json TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  completed_at BIGINT
);

CREATE INDEX IF NOT EXISTS security_scan_reports_cas
  ON security_scan_reports (tenant_id, artifact_kind, content_sha256, provider_set_digest, engine_policy_digest, status, created_at);

CREATE INDEX IF NOT EXISTS security_scan_reports_artifact
  ON security_scan_reports (tenant_id, artifact_kind, artifact_id, created_at);

CREATE TABLE IF NOT EXISTS security_scan_waivers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  artifact_kind TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  provider TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  reason TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  revoked_at BIGINT,
  revoked_by TEXT
);

CREATE INDEX IF NOT EXISTS security_scan_waivers_lookup
  ON security_scan_waivers (tenant_id, artifact_kind, content_sha256, revoked_at, expires_at);
```

- **独立策略列隔离风险**：`skill_scan_policy_json` 独立落列，完全避免与 `overrides_json` 耦合，彻底杜绝 `security-store.ts` 的 `rotateHmacKey()` 重建 `overrides_json` 时静默覆盖扫描策略。
- **存量投稿 `files_sha256` 回填**：参照 `market.ts` 既有模式，读取 `skill_submissions` 遇到 `files_sha256 IS NULL` 时懒计算 `sha256(canonicalJson(files))` 并写回数据库。

### 4.2 CAS 缓存与动态裁决分离、标识约定与策略配置

1. **摘要定义与静动分离**：
   - `provider_set_digest = sha256(canonicalJson(sortedProviders.map(p => `${p.provider}@${p.providerVersion}:${p.rulesetDigest}`)))`。
   - `engine_policy_digest = sha256(canonicalJson({ factsGateMode, rulesetVersion }))`（仅包含影响扫描产出的参数，不含 `mode`、`blockMinSeverity` 与豁免状态）。
   - CAS 查询使用 `WHERE tenant_id = $1 AND artifact_kind = $2 AND content_sha256 = $3 AND provider_set_digest = $4 AND engine_policy_digest = $5 AND status = 'completed' ORDER BY created_at DESC LIMIT 1`，仅复用静态发现，**严禁直接复用静态缓存里的裁决结果**。
   - 实时裁决纯函数 `evaluateEffectiveVerdict(report, policy, activeWaivers, now)`：
     - `report.status === 'failed'` 或扫描超时：在 `policy.mode === 'enforce'` 下返回 `verdict: 'error'`（Fail-closed 拒绝入库）；在 `policy.mode === 'audit'` 下返回 `verdict: 'warn'` 并记录超时审计。
     - 过滤命中活跃豁免（`revoked_at IS NULL && expires_at > now` 且不属于不可豁免硬红线规则）的 findings，基于剩余最高级别裁决（`blockMinSeverity` 优先于 `approvalMinSeverity`）：`>= blockMinSeverity` → `enforce` 下 `block` / `audit` 下 `warn`；`>= approvalMinSeverity` → `warn`；其余 → `pass`。
2. **`artifact_id` 统一规范**：Skill 报告与豁免的 `artifact_id` 统一填 `skillId`，靠 `content_sha256` 区分不同版本，确保员工投稿期间签发的豁免在批准上架且内容未变动时无缝继承。`GET /admin/api/skills`、`/skills/:id`、`/skill-submissions`、`/skill-submissions/:id` 统一新增返回 `filesSha256`、`securityStatus` 与 `latestScan`（含实时 `effectiveVerdict`、`maxSeverity`、`findingsCount`、`waivedCount`、`llmStatus`）。
3. **策略结构（扩展 `packages/security-policy/src/catalog.ts` 的 `TenantSecurityPolicyDoc`）**：

```ts
export interface TenantSkillScanPolicy {
  enabled: boolean
  mode: 'audit' | 'enforce'
  blockMinSeverity: 'critical' | 'high'
  approvalMinSeverity: 'high' | 'medium'
  factsGateMode: 'shadow' | 'enforce'
  allowWaivers: boolean
  llmReview: {
    enabled: boolean
    modelId: string | null
    triggerSeverities: ReadonlyArray<'critical' | 'high' | 'medium'>
    triggerOnScripts: boolean
    maxChars: number
    timeoutMs: number
  }
}
```

- 默认值：`enabled: true`、`mode: 'enforce'`、`blockMinSeverity: 'critical'`、`approvalMinSeverity: 'high'`、`factsGateMode: 'enforce'`、`allowWaivers: true`、`llmReview.enabled: false`。
- **不可豁免硬红线清单**：明文私钥（`pem-private-key`）、敏感凭据文件（`sensitive_file`）、硬编码 `sk-dsmatrix-*` 凭据与 Unicode Tag 隐写（`SKILL_UNICODE_TAG_SMUGGLING`）强制禁止签发豁免；常规豁免强制校验 `1 <= ttlDays <= 90` 且必填 `reason`（`<= 500` 字符）。
- 策略更新复用既有 `PUT /admin/api/security/policy`（经 `requireSecurityWrite` 鉴权）与 `security.policy.updated` 审计事件（`detail` 附 `skillScanChanged: true`）。

### 4.3 全入口门禁、下发隔离回收、防 DoS 与路由权限表

在新增 `apps/server/src/security-scan-store.ts` 中封装统一准入守卫（事务外经 Worker 池扫描并写报告，事务内强制校验 `filesSha256` 对应的有效裁决与活跃豁免）：

| 入口 / 路由 | 行为、限流与事务语义 | 权限能力位（遵循 `app.ts` 三员模型） |
|---|---|---|
| `POST /v1/skills/submissions` | 增加按用户/设备滑动窗口限流（10 次/分钟、40 次/小时）与并发信号量（全局最多 4 并发）。先跑 L0 硬底线，再跑 L1 扫描：`enforce` 下命中 `block`/`error` 返回 `400 skill_security_blocked`（`message` 写入可读双语摘要兼容旧端侧，`detail.findings` 返回前 20 条脱敏发现），拒收记录仅存精简摘要（`sarif_json = '{}'`）且 `security.scan.blocked` 按 `(tenantId, userId, contentSha256)` 60 秒窗口去重。 | 已登录设备（`DSMATRIX_SKILL_TOKEN`） |
| `PUT /admin/api/skills/:id`（含 `createOnly: true`） | 覆盖 `createSkill` 与 `saveSkill` 全分支；存在未豁免阻断项时返回 `400 skill_security_blocked`。 | `canManageSystem` |
| `POST /admin/api/skills/batch` | **单批原子阻断**：事务前全批经 Worker 池扫描并为每项写报告；批内任意未豁免阻断项即整批 `400 skill_security_blocked` 原子拒绝并返回 `detail.blockedSkills`。 | `canManageSystem` |
| `POST /admin/api/skill-submissions/:id/approve` | 事务内校验 `files_sha256` 对应有效裁决与活跃豁免；存在未豁免阻断项时返回 `409 skill_security_waiver_required`。 | `canManageSystem`（豁免签发须 `canManageSecurity`） |
| `POST/PUT /admin/api/profiles*`、`rollback`、`restore` | 对 `spec.skills[]` 内联项逐一执行同一 L1 扫描与豁免校验，存在未豁免阻断项时返回 `400 skill_security_blocked`。 | `canManageSystem` |
| `POST /admin/api/office-skills/seed` · `preset-skills/seed` | 入库同时生成并落库扫描报告，保证控制台无“待扫描”状态断层。 | `canManageSystem` |
| `POST /admin/api/security/scans/skill/preview` | 保存前试扫（带每分钟 20 次限流），不写入正式资产库。 | `consoleScope === 'full' && (canManageSystem \|\| canManageSecurity)` |
| `GET /admin/api/security/scans` · `GET /admin/api/security/scans/:id` | 查询扫描报告列表与详情（返回实时 `effectiveVerdict`）。 | `requireFullRead`（含 `sysadmin`/`secadmin`/`auditor`） |
| `GET /admin/api/security/scans/:id/sarif` | 导出 `.sarif` 文件（`Content-Type: application/sarif+json`、`Content-Disposition: attachment`），**纳入 `app.ts` `crossSiteDownload()` 防跨站下载清单**。 | `requireFullRead` |
| `POST /admin/api/security/scans/rescan` | 按资产触发重扫（请求体 `{ artifactKind, artifactId, submissionId?, runL2? }`），覆盖尚未扫描的存量 Skill；重扫转 `block` 时自动触发下发隔离。 | `canManageSecurity \|\| canManageSystem` |
| `GET /admin/api/security/waivers` | 只读查询豁免列表，支撑三员模式下 `sysadmin` 审阅投稿状态。 | `requireFullRead` |
| `POST /admin/api/security/waivers` · `DELETE /admin/api/security/waivers/:id` | 签发与撤销豁免（撤销后若关联 `market_skills` 转为未豁免 `block`，自动置为 `quarantined` 并执行 `store.bumpRevision()`）。 | 严格 `requireSecurityWrite`（`canManageSecurity`） |

**下发期隔离与保留清理闭环**：
- `market.forPerson()`、`compose.ts`（含场景包内联 Skill 复核）、`composeForRun()` 与 `skillBundleFor()`（及 `GET /v1/skills/bundles/:sha256`）过滤 `security_status = 'quarantined'` 的资产，客户端下次同步即自动卸载本地副本。
- `apps/server/src/retention.ts` 新增周期任务：(1) 巡检依赖豁免已过期的活跃 Skill，自动置为 `quarantined`、调用 `store.bumpRevision()` 并写审计 `security.scan.skill_quarantined`；(2) 按 `DSMATRIX_SCAN_REPORT_RETENTION_DAYS`（默认 90 天，保留各活跃资产最新报告）清理历史孤立报告。
- 将 `security.scan.blocked`、`security.scan.skill_quarantined`、`security.scan.waiver_created`、`security.scan.waiver_revoked` 全部加入 `apps/server/src/audit.ts` 的 `HIGH_RISK_ACTIONS`。

### 4.4 可选 L2 异步语义复核（`skill-llm-reviewer.ts`）与外部 Provider 扩展槽（`security-scan-providers.ts`）

#### L2 异步语义复核规格
- **网关模式兼容**：
  - `DSMATRIX_GATEWAY=direct`：读取 `metering.model(modelId)` 与 `metering.upstreamTarget(upstreamId)`，按当前 `upstreams` 表能力发起标准 OpenAI `chat/completions` 请求（控制台选择器仅列出可用目录模型并标注上游端点域名，提醒数据网络边界）。
  - `DSMATRIX_GATEWAY=litellm`：可选经 `config.gateway.url + '/chat/completions'` 携带 `masterKey` 调用指定 `modelId`。
  - `DSMATRIX_GATEWAY=none`：默认禁用 L2 复核。
- **全量脱敏、防注入与格式兼容**：
  - **送审前强制执行 `dlp.ts` 高置信规则脱敏**，确保员工误提交的凭据或机密文本不会发往外部公有云模型。
  - 禁止携带 `tools`/`functions` 定义；使用 `contentSha256` + 随机 16 字节 nonce 构造定界符包裹待审内容（截断上限 `40,000` 字符）。
  - 优先发送 `response_format: { type: 'json_object' }`（在部分上游不支持时自动降级纯提示词 JSON 约束，兼容 DeepSeek 与私有化 vLLM/Ollama），服务端执行严格白名单字段校验并核验所有 `evidenceIds` 均属于本次提交的 `SRC:`/`DET:` 集合，丢弃无证据依据的幻觉项。
- **并发、成本、恢复与裁决边界**：
  - 每实例最大 2 并发后台任务、租户每小时配额上限（默认 60 次/小时，可配置）、`redirect: 'manual'`、响应体上限 `512 KiB`、单次超时 `30 s`；服务端启动时将历史残留 `llm_status = 'pending'` 标记为 `failed` 允许手动重扫。
  - L2 仅作辅助复核与风险升级提示（`MALICIOUS` 可标记高危告警要求人工复核，永不自动放行 L1 阻断项）。

#### M4 外部 HTTP Provider 最小落地契约（`security-scan-providers.ts`）
- **配置项（`apps/server/src/config.ts`）**：支持 `DSMATRIX_SCANNER_URL` + `DSMATRIX_SCANNER_TOKEN`（单端简配）或 `DSMATRIX_SCANNER_PROVIDERS_JSON`（多端数组，含 `id`、`url`、`token`、`artifactKinds`、`timeoutMs`、`onFailure: 'advisory_fallback' | 'fail_closed'`、`maxPayloadBytes`）。
- **协议端点**：`GET /healthz`、`GET /v1/capabilities`、`POST /v1/scan`（强制 `Authorization: Bearer <token>` 常量时间校验，仅允许内网/管理员显式配置的目标地址，遵循 `redirect: 'manual'` 与响应体上限 `2 MiB`）。
- **请求/响应与聚合**：请求传递 `{ schema: 'dsmatrix/security-scan', version: 1, artifactKind, artifactId, contentSha256, payload | blobRef, timeoutMs }`；响应返回标准 `ProviderRunSummary` + `findings[]` + `sarifRun`；`SecurityScanStore` 并行 Fan-out 调用内置引擎与外部 Provider，按 `fingerprint` 去重汇总并在 `providers[]` 完整保留各引擎运行态与降级记录。

---

## 五、控制台界面与端侧体验衔接

全部控制台改动严格遵守[统一前端与 UI 设计规范](../ui-design-guide.md)（仅用 `--dsw-alias-*` / `--dsw-radius-*` 令牌、中性描边 `0.5px`、零 HTML 内联 `style`、`zh`/`en` 全量双语，使用 `apps/console/src/ui.ts` 真实基元 `badge()`、`switchControl()`、`segmentedControl()`、`select()`，禁用裸 `h('select')` 与原生 `title`，提示使用 `data-tooltip`）：

1. **Skill 详情页、投稿审核弹窗与批量导入弹窗（`apps/console/src/page-skills.ts`）**：
   - 挂载点对齐现网结构：Skill 编辑与详情页为独立路由 **`#/skills/:id`（`renderDetail`）**，投稿审核（`reviewSubmissionDialog`）与批量导入（`batchImportSkillsDialog`）为 `<dialog>`（R28）。
   - 列表与投稿项增加风险状态 `badge()` 与隔离态标记；详情页与审核弹窗展示「安全扫描报告」卡片（实时 `effectiveVerdict`、按文件与行号分组命中、AITech/OWASP/MITRE 标签、修复建议、`导出 SARIF` 按钮、`重新扫描` 按钮及可选 L2 意图一致性卡片）。
   - **三员分立界面分流**：`page-skills.ts` 独立读取 `ctx.canManageSecurity()` 渲染「签发临时豁免」与「撤销豁免」入口（避免三员模式下 `secadmin` 因 `ctx.canWrite() === false` 看不到操作按钮）；批量导入遇 `400 skill_security_blocked` 时标红 `detail.blockedSkills` 条目并允许取消勾选后重试。
2. **安全策略中心新增第 5 个 Tab（`apps/console/src/page-security.ts` & `apps/console/src/app.ts`）**：
   - 新增子路由 **`#/security/supply-chain`**，同步更新 `apps/console/src/app.ts` 路由匹配正则（扩展为 `/^#\/security\/(overview|dlp|client|governance|supply-chain)$/`）以及 `page-security.ts` 的 `validTabs` 与 `drawNav()`。
   - 策略表单（启用 `switchControl`、门禁模式与降噪模式 `segmentedControl`、阻断阈值与可选 L2 模型 `select`）继续纳入统一 `saveBar` 延迟保存；活跃豁免表的查询与撤销走即时 API，执行撤销时仅刷新豁免表格不重置策略未保存草稿。
3. **API 错误透传与双语词条（`apps/console/src/api.ts`、`i18n.ts`、`i18n-en.ts`）**：
   - 扩展 `apps/console/src/api.ts` 的 `ApiError` 保留 `detail` 对象，在 `KNOWN_ERRORS` / `ALL_ERROR_DESCRIPTIONS` 登记 `skill_security_blocked`、`skill_security_waiver_required`、`waiver_rule_not_allowed` 等错误码，在 `ACTIONS` 登记全部新增审计动作并同步补全 `i18n-en.ts`（通过 `check-console-logic.mjs` 双语键对齐校验）。
4. **端侧 3 条投稿通道兼容与防二次提示词注入**：
   - 现网存在 3 条独立投稿路径：对话工具（`src/workbench-plugin/host/skill-api.ts`）、桌面工作台 UI（`PRO_IPC.enterpriseSubmitSkill` → `src/pro/ipc-handlers.ts` → `src/pro/enterprise/controller.ts` → `src/pro/enterprise/server-session.ts`）、Web 工作区 UI（`src/workbench-plugin/host/workbench-rpc.ts` → `packages/runner/src/user-control-bridge.ts`）。
   - **旧端侧无缝兼容**：服务端 `400 skill_security_blocked` 将可读双语摘要（阻断条数、前 3 条规则名与文件行号）直接拼入 `message` 字段，旧版桌面端无需升级即可展示有效拒收原因。
   - **结构化透传与 Agent 防注入**：M2/M3 同步扩展上述 3 条链路透传结构化 `detail` 并在 `server-session.ts` 补齐 `skill_security_blocked` 映射；同时在 `src/workbench-plugin/host/skill-assistant.ts` 对 `agent-tool` 通道返回给模型的服务端拒收详情经 `renderUntrustedToolOutput` 隔离包裹，防范借恶意文件名或标题在错误回显中触发二次提示词注入。

---

## 六、分阶段实施里程碑与工期排期

| 阶段 | 交付目标 | 精确改动文件清单 | 预计工作量 | 退出验收门禁 |
|---|---|---|---|---|
| **M1：纯 TS 核心引擎与 74 Skill 语料回归** | 交付 `skill-scan` 5 阶段引擎、通用多引擎契约与 SARIF 2.1.0、收紧 `dlp.ts` `http-auth-header`、抽离 `command-rules.ts` 纯无 I/O `classifyShellSegments`、补齐架构边界规则与真实语料回归 | `packages/security-policy/package.json`、`packages/security-policy/src/catalog.ts`、`packages/security-policy/src/dlp.ts`、`packages/security-policy/src/command-rules.ts`、`packages/security-policy/src/skill-scan/*`、`scripts/check-architecture-boundaries.mjs`、`scripts/check-skill-security-scan.mjs`、`scripts/run-ci-checks.mjs`、`package.json` | 5 人日 | 74 个内置 Skill `block = 0`、`HIGH` 误报率 `< 5%` 且逐项基线核对；对抗绕过集 100% 检出；单包 P95 `< 50 ms`；`typecheck`/`lint:own`/`check:architecture`/`check:ci-tooling` 通过 |
| **M2：服务端持久化、全入口门禁、隔离回收与端侧摘要透传** | 交付 `Migration 44`、Worker 池调度、`security-scan-store.ts`、`security-store.ts`、全入口门禁（含 `createSkill`、场景包内联、seed）、下发隔离与 `retention.ts` 巡检、限流与去重审计、端侧 3 链路透传与防二次注入 | `apps/server/src/migrations.ts`、`apps/server/src/security-scan-store.ts`、`apps/server/src/security-store.ts`、`apps/server/src/market.ts`、`apps/server/src/compose.ts`、`apps/server/src/app.ts`、`apps/server/src/audit.ts`、`apps/server/src/retention.ts`、`src/workbench-plugin/host/skill-api.ts`、`src/workbench-plugin/host/skill-assistant.ts`、`src/workbench-plugin/host/workbench-rpc.ts`、`src/pro/ipc-handlers.ts`、`src/pro/enterprise/server-session.ts`、`packages/runner/src/user-control-bridge.ts`、`scripts/check-skill-submissions.mjs`、`scripts/check-server.mjs`、`scripts/run-ci-checks.mjs`（含 `POSTGRES_TASK_SPECS`） | 5–6 人日 | SQLite 与 PostgreSQL 全量集成测试通过；场景包内联拦截、豁免失效自动隔离、限流与三员权限全回归通过 |
| **M3：控制台 UI 与双语端到端闭环** | 交付 `#/skills/:id` 与审核/批导弹窗扫描视图、`#/security/supply-chain` 路由与策略/豁免管理、`api.ts` 扩展与全量双语词条 | `apps/console/src/app.ts`、`apps/console/src/api.ts`、`apps/console/src/page-skills.ts`、`apps/console/src/page-security.ts`、`apps/console/src/i18n.ts`、`apps/console/src/i18n-en.ts`、`scripts/check-console-security.mjs` | 3–4 人日 | `check:console-tokens`、`check:console`、`check:console-security` Playwright 真实浏览器端到端检查通过 |
| **M4：可选 L2 语义复核与外部 HTTP Provider 槽位** | 交付 `skill-llm-reviewer.ts`（含全量 DLP 脱敏与多网关兼容）与 `security-scan-providers.ts` 多引擎编排，配本地真实 HTTP 协议桩集成测试 | `apps/server/src/skill-llm-reviewer.ts`、`apps/server/src/security-scan-providers.ts`、`apps/server/src/config.ts`、`scripts/check-skill-scan-providers.mjs`、`scripts/run-ci-checks.mjs`、`package.json` | 3–4 人日 | 本地真实 HTTP 模型桩与外部 Provider 桩集成测试通过；L2 脱敏、幻觉过滤、超时降级与 Fail-closed 边界全通过 |

---

## 七、验证策略与质量门禁

严格遵循仓库测试规范，自有模块、数据库与引擎禁用函数/对象级 Mock，全部在真实进程、真实 SQLite/PostgreSQL、真实语料与本地 `node:http` 协议桩环境验证：

1. **真实良性 74 Skill 回归基准（`scripts/check-skill-security-scan.mjs`）**：
   - 全量加载 `apps/server/office-skills/`（4 个办公 Skill）与 `apps/server/preset-skills/`（70 个预置 Skill，涵盖 `soffice.py`、`dingtalk-aitable`、9 个带 BOM 的 `.xsd` 及 3 个曾命中 `http-auth-header` 的文档文件）。
   - **硬性指标**：`block` 数量 = `0`、`HIGH` 告警占比 `< 5%`（且每条预期 `HIGH` 项显式登记基线）、单包扫描 P95 `< 50 ms`、全量 74 包总耗时 `< 2 s`。
   - 全量校验 `rules/builtin-rules.ts` 中每条正则通过 `validateSafeRegexPattern`。
2. **恶意样本与对抗绕过专项回归集**：
   - **基础 6 大类**：中英文提示词注入、反审计隐瞒、硬编码凭据、Markdown 图片外带、Shell 凭据管道外发、Python/JS 别名追踪与 3 类跨文件外泄链。
   - **专项对抗绕过**：
     - 伪反例标题（`## 安全反例（Do NOT）`）包裹真实高置信提示词注入（验证 Stage 5 拒绝抑制）；
     - PowerShell `-e` / `-EncodedCommand` UTF-16LE Base64 编码恶意命令（验证准确解码检出）；
     - 关键词内插入单个零宽符、Variation Selectors 与全角字符混淆（验证 Stage 1 与 Stage 2 双轨检出）；
     - 恶意 Python 代码存放为 `references/helper.txt` 并在 `SKILL.md` 指示 `python3 references/helper.txt` 执行（验证追扫检出）；
     - 攻击者在 `SKILL.md` 自声明攻击域名并经 `Authorization` 头外发 `AWS_SECRET_ACCESS_KEY`（验证不触发认证头降噪）；
     - 含凭据文本触发其他规则时验证 `evidenceSnippet` 与 `sarif_json` 已完成全量 DLP 脱敏。
3. **服务端集成、隔离闭环与防 DoS 验证**：
   - 验证场景包内联 Skill（新建/修改/回滚/恢复）、`createOnly: true`、批量导入整批原子阻断与审批流门禁；
   - 验证豁免签发后继承上架、改 1 字节失效、撤销与到期后 `retention` 巡检自动将 `market_skills` 置为 `quarantined` 且 `compose`/`forPerson`/`skillBundleFor` 立即停止下发；
   - 验证投稿限流、阻断审计 60 s 去重、跨站下载 `/sarif` 拦截、三员分立权限（`sysadmin` 只读豁免、不可签发；`secadmin` 签发/撤销；`auditor` 只读与审计链完整性校验）；
   - 验证本地 `node:http` 协议桩模拟的 L2 语义复核（验证请求体无明文凭据、过滤非法 `evidenceIds`、超时降级）与外部 HTTP Provider（验证并行聚合与 `advisory_fallback`/`fail_closed`）。
4. **全量静态与 CI 门禁命令**：
   - `pnpm run typecheck`
   - `pnpm run lint:own`
   - `pnpm run check:architecture`
   - `pnpm run check:ci-tooling`
   - `pnpm run check:empty-catch`
   - `pnpm run check:no-unknown-casts`
   - `pnpm run check:console-tokens`
   - `pnpm run check:console`
   - `pnpm run check:skill-submissions`
   - 新增 `pnpm run check:skill-security-scan` 与 `pnpm run check:skill-scan-providers`（全部登记至 `package.json` 与 `scripts/run-ci-checks.mjs`，含 `POSTGRES_TASK_SPECS`）。

---

## 八、前提条件、边界与后续 5 年演进路径

1. **脚本语言覆盖边界**：M1 阶段 Stage 4 有界符号与跨文件污点分析覆盖 Python 与 JavaScript/TypeScript，Stage 3 覆盖 POSIX Shell 与 PowerShell/Batch；Ruby、Perl、Go 等小众脚本由 Stage 2 声明式签名与 Stage 3 内联命令提取覆盖。
2. **高度混淆代码处理策略**：针对多层动态反射、自定义加密壳或控制流平坦化混淆脚本，引擎按“高熵混淆 + 动态执行入口命中高危告警”处置，交由人工复核或 L2 语义审查，不对不可信脚本执行动态运行。
3. **纯文本 Skill 假设与大包/二进制扩展**：本方案面向当前纯 UTF-8 文本 Skill 模型；当未来放开 PDF、Office 文档、二进制附件或大体积 `.tgz` 插件包扫描时：
   - 对插件 `.tgz`（`apps/server/src/tarball.ts` 上限 128 MB），在旁路扫描管道中按有界流式解包而非全量驻留内存，大体积 SARIF 经 `sarif_blob_ref` 外置存储至 `/data` 内容寻址卷避免撑大数据库；
   - 通过 M4 预留的外部 HTTP Provider 接口挂载独立隔离无网 Sidecar（`profiles: ["scanner"]`，`dsmatrix-scanner-net` `internal: true`），无缝接入专用二进制/文档分析器或第三方商业/开源引擎（如 Cisco `skill-scanner`/`mcp-scanner`、Snyk Agent Scan）。
4. **向 MCP 准入与运行期 Rug-Pull 漂移防护平滑演进**：
   - 通用契约的 `artifactKind: 'mcp_snapshot'`、`locatorKind: 'mcp_entity'` 与 `security_scan_reports.parent_report_id` 从 v1 即就绪。
   - 后续接入 MCP 治理时，由 `apps/server` 携带托管上游凭据拉取 `tools/list` / `prompts/list` / `resources/list` 规范化快照复用扫描与豁免管线；在 `apps/server/src/mcp-proxy.ts` 叠加响应 Schema SHA-256 指纹基线比对（对配置了 `identityHeaders` 按用户返回差异化工具列表的代理 MCP，按规范化工具子集与声明基线分桶比对），发现漂移即触发审计、异步重扫与可选 Fail-closed 拦截。
