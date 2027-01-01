# 0011：AI-Native 控制面变更集、零模型接触密钥注入与控制台原生配置整栏

日期：2027-01-01
状态：提议中（已通过源码级双盲审修订；L0 环境变量目录 `env-catalog.ts`、`check-env-catalog.mjs` 与 L2 只读运行配置 `#/runtime-config` 铺垫已在 `2.3.0` 先期落地，其余变更集与 Copilot 整栏待阶段 1 实施）

## 背景

管理控制台底层包含 34 条路由、26 个功能页及 18 类配置实体。新部署实例从零到桌面端基础可用需跨 6 个菜单串联配置，跑通无人值守自动化与 IM 派单需跨 10–12 个菜单串联配置。现有半自动化机制缺少跨实体原子事务与变更前影响面推演；同时，企业在服务器部署服务端时往往无法安装桌面客户端，且默认 Docker Compose 部署（`server + postgres`）不含可选的 `@dsmatrix/orchestrator` 云端工作区容器。

源码级安全与工程核查进一步确认了五项约束：同源 `<iframe>` 在浏览器同源策略（SOP）下会击穿 `dsmatrix_console` Cookie 与父窗口密文隔离；POSIX 环境下 `UserControlBridge` 为 `0o600` Unix Domain Socket 而上游 MCP HTTP 传输不支持 UDS；`store.ts` / `audit.ts` 禁止嵌套事务且要求 `READ COMMITTED` + 先行 `lockAuditChain`；`gateway_requests` 全量聚合不隔离虚拟主体；存量控制台核心文件受 `check:file-size` 棘轮严格锁定。

## 决定

1. **统一领域动作层、无锁快照仿真与 Plan / Commit 物理分离**：在服务端建立与传输层无关的 `Admin Action Facade`（拆出 `*InTx` 纯 SQL 原语与事务外 `postCommitEffects[]`，字段严格对齐现网 `@dsmatrix/protocol` 与路由契约，永久禁止注册关闭三员分立动作）和持久化声明式变更集状态机（`admin_change_sets`、`admin_change_set_approvals`，遵循 [ADR-0005](0005-portable-storage-tenant-id.md)）。Dry-Run 仿真基于单次 `repeatable_read_ro` 批量加载的内存快照 `ConfigSnapshotReader` 与纯函数执行，零写锁且不污染内存缓存。乐观锁采用“单调版本列 + 无版本表规范化内容哈希”混合策略；回滚按 `reversibility`（`full` / `partial` / `partial_requires_secrets` / `irreversible`）显式分级。Commit 事务统一使用 `READ COMMITTED`，按 `identity.mutateIdentity()`（按需）→ 租户变更集咨询锁 → `lockAuditChain` → 条件占锁 → 混合乐观锁复检 → 写入 → 事务内审计的固定顺序执行，彻底隔离 AI 规划与人类签批（遵循 [ADR-0004](0004-hard-and-soft-controls.md)）。
2. **前移零大模型接触密钥注入（Zero-LLM Secret Ingress）**：将防泄漏检查前移至前端输入框发送前预检（高置信规则 + `kv-secret-heuristic`）与服务端进模型前入口拦截脱敏；所有密钥类字段强制匹配正则 `^\$secret:[a-z][a-z0-9_]{1,63}$`；真实密文仅在受信任控制台权威确认弹窗的原生密码框录入并直传服务端加密入库，全程隔离于 LLM 上下文、会话表、审计与回滚快照。
3. **控制台统一纯净原生整栏、独立预览视图与全主体 Step-Up**：管理控制台（`/console/`）右侧采用零 `<iframe>` 的纯净原生整栏（独立样式表 `copilot.css`、独立只读预览模块 `copilot-preview.ts` 基于 RFC 6902 `/diff` 渲染，零侵入存量巨型编辑页），覆盖单机、`bootstrap` 与集群部署并保持严格 CSP（`frame-ancestors 'none'`）；模式 B 推理适配层独立于 `gateway.ts` 并兼容 `direct`/`litellm`/`none` 三类部署，用量独立写入 `admin_copilot_usage`，对话历史持久化于 `admin_copilot_sessions`。托管 DSH Web（`/app/`）定位为独立标签页深度协作，产出 ChangeSet 后回跳控制台签批。服务端 Commit 硬拒绝 `web_managed`、`headless`、`computer_node` 与 `mcp_oauth` 通道；L2 高危与提权操作按登录主体（本地密码、OIDC/IM SSO、`bootstrap` 令牌、`devLogin`）签发绑定 `sessionId + changeSetId + planDigest` 的短时 `step_up_token`。
4. **控制面传输职责分离与外部标准 MCP 强隔离**：端侧双端插件 `@dsmatrix/plugin-admin-copilot` 的 Host 侧直接通过原生 Cordis `ctx.tools` 注册 `dsmatrix_admin_*` 工具集，经 `UserControlBridge` 的 `socketPath`（POSIX UDS）访问服务端 `/v1/admin-agent/tools/*`，规避 UDS 与 MCP HTTP 传输不兼容及业务 `denyAllMcp` 守卫拦截。内建 Streamable HTTP `/v1/admin-mcp` 专职服务外部标准 MCP 客户端（OAuth 2.1 + PKCE，阶段 2 通过 `Migration 49` 增列并隔离 `session.kind = 'mcp_oauth'`、RFC 9728/8414/8707 资源绑定），严禁读取任何 Cookie 与业务 `sk-dsmatrix-*` 密钥。
5. **只读子模块与零新增上游补丁**：保持 `upstream/deepseek-harness` 只读子模块策略，阶段 2 通过 `PROTOCOL_VERSION = 21`（`ComposeCapabilities.adminCopilot`）与独立双端插件演进，不新增 `upstream-patches/` 条目；端侧 `ActionCards` 禁用模型生成摘要并仅作只读状态跟踪与跳转入口，并在 `tool.call.toolview` 挂载确定性跳转兜底。
6. **构建期版本锁定离线产品知识包与持续保鲜门禁**：产品使用指导与功能说明采用四层知识源（L0 代码自动派生、L1 白名单正式文档与模块化双语 `docs/product-guide/`、L2 运行态实例特征、L3 近版本 Changelog），在服务端构建期由 `scripts/build-product-kb.mjs` 编译为单一静态离线产物 `apps/server/dist/product-kb.json` 随容器镜像交付；运行时通过轻量内存 BM25/Bigram 按需工具（`admin_search_docs`、`admin_read_doc`）与 `dsmatrix://admin/docs/{docId}` 渐进式披露，并借助 `code_anchors`、`watched_sources`、公开面覆盖率与 Golden QA 回归组成的 `check:product-kb` 静态门禁（纳入 `STATIC_TASKS`）保障持续迭代同步。

## 放弃的方案

- **在同源控制台内以 `<iframe>` 嵌入托管 DSH Web**：浏览器同源策略下可绕过 `dsmatrix_console` Cookie 隔离并读写父窗口密码框；且与既有 `Path=/` Cookie、休眠唤醒页 `frame-ancestors 'none'` 及上游 `< 768px` 哈希类名抽屉布局冲突。
- **在 POSIX 下通过 MCP Streamable HTTP 直连 UDS 控制桥**：上游 `StreamableHTTPClientTransport` 仅支持 HTTP/HTTPS URL，且 `mcp__*` 命名空间受客户端业务 `denyAllMcp` 与 DLP 守卫限制。
- **通过数据库写事务执行后再 `ROLLBACK` 实现 Dry-Run 仿真**：既有存储方法禁止嵌套事务且维护闭包缓存，SQLite 下长时 `BEGIN IMMEDIATE` 会阻塞全站心跳与记账。
- **侵入式改造 5 个巨型命令式表单页承载预览态**：易造成只读漏锁误写生产接口，并直接触发 `check:file-size` 棘轮门禁。
- **端侧 `web_managed` 或 Host 插件凭 Ed25519 设备证明直签 Commit**：服务端无法分辨设备签名源自人类点击还是被攻破的容器/Host 进程，破坏 Plan ≠ Commit 硬边界。
- **将 80+ `/admin/api/*` 路由直出为可写 MCP 工具，或复用 `sk-dsmatrix-*` 与无 Scope 的 OAuth Token**：显著放大提示词注入与 Token 混用提权风险。
- **引入外置向量数据库或依赖公网 Embedding API 支撑产品帮助问答**：破坏单容器私有化离线部署极简架构，且对错误码、环境变量与配置路径等精确技术词召回稳定性不及语义切分 + 词法/BM25 检索。
- **将内部架构设计文档（`docs/*-design-*.md`）或路线图直接纳入产品帮助索引，或依赖人工自觉维护帮助文档**：容易把未上线设计当作现网功能误导管理员，并在持续迭代中迅速发生文档腐烂。

## 后果

- 阶段 1（保持 `PROTOCOL_VERSION = 20`，新增 `Migration 48`）即在单机与集群同构交付纯净原生右侧整栏、`ConfigSnapshotReader` 无锁仿真、RFC 6902 独立预览、`dual_role` 双签、全主体 Step-Up 与三网关模式支持，并同步完成核心 8 域路由薄委托收口。
- 阶段 2（`PROTOCOL_VERSION = 21`，新增 `Migration 49`）补齐全量 18 类配置域、端侧原生 `ctx.tools` 插件（含打包、锁定与架构边界名单更新）、外部 OAuth 2.1 `/v1/admin-mcp` 及 `im-gateway` 待办提醒，须按先服务端、后桌面客户端顺序发布。
- 每次新增公开路由、环境变量、错误码或控制面动作时，须同步维护元数据或对应 `docs/product-guide/` 主题页以通过 `check:product-kb` 门禁；服务端镜像体积预计增加约 150–350 KB。
- 详细架构与验证门禁见 [AI-Native 控制面、变更集治理与控制台原生配置整栏技术方案](../proposals/ai-native-control-plane-design-2027-01-01.md)。
