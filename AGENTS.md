# AGENTS.md

DSMatrix（DS矩阵）基于 `upstream/deepseek-harness`（`dsh`）构建；桌面扩展架构、历史架构决策与开发流程见 [docs/desktop-client-architecture.zh.md](docs/desktop-client-architecture.zh.md)、[docs/adr/](docs/adr/) 与 [docs/development.zh.md](docs/development.zh.md)；编码与审查标准见 [docs/core-guidelines.md](docs/core-guidelines.md) 与 [docs/defensive-patterns.md](docs/defensive-patterns.md)。

## 1. 架构演进基线、上游独立性与“一切皆插件”原则

- **架构前瞻性与演进基线**：技术选型与方案设计对标业界前沿成熟实践，满足 3–5 年技术不落后、核心架构不返工：优先采用开放标准与平台现代原生能力，淘汰历史过渡方案；核心抽象、数据模型、职责边界、关键扩展点与向后兼容策略在首版一次定型，将易发生代际更替的外部依赖隔离在契约边界内；禁止临时补丁与无演进价值的冗余封装，控制在最少阶段内交付端到端完整闭环。
- **只读子模块与最小补丁（`readonly-submodule-no-upstream-pr`）**：现有 8 份最小化上游补丁受 `upstream-patches/patch-manifest.json` 预算管控。跨端业务与 Agent 运行时能力统一通过标准 Cordis 插件或 CLI `--profile <name> --patch <overlay.yml>` 实现；仅当能力位于 Cordis 加载前、构建打包期或纯桌面操作系统原生层（托盘、防休眠、全局热键、系统权限）且插件层不可达时，说明原因并经确认后可在 `patch-manifest.json` 预算下做最小化壳层钩子或桌面专属 `PRO_IPC` 变更。
- **优先复用上游 `packages/` 与 Cordis 服务接口**：涉及 `ctx.typert` / `ctx.remote`、`ctx.connection.authentication`、`ctx.deviceHub`、`ctx.tools.guard`、`ctx.sessionTelemetry`、`ctx.schedule`、`ctx.approval`、`ctx.computerUse`、`ctx.browserUse`、`ctx.execHosts`、`tool-present` 等能力时，优先通过标准 Cordis 插件组合接入（双端 Typert RPC 通信参考 `packages/knowledge-plugin/`）。插件入口遵守互斥导出（服务插件 `export default class`，函数插件具名导出 `name`/`inject`/`Config`/`apply` 且禁止附加默认导出）；已声明注入的服务用 `ctx.<name>`，可选服务用 `ctx.get(name)`，禁止访问 `ctx[Context.root]`（经 `pnpm run check:architecture` 校验）；一切注册经 `ctx.effect()` / `ctx.on()` 绑定生命周期，自定义注册表 `register()` 须返回 disposer。
- **运行时自包含与多端面隔离（`pnpm run check:architecture`、`pnpm run upstream:check`）**：插件构建产物保持自包含、运行时通过 `ctx` 服务契约交互，`src/pro/` 与插件 Host 运行时源码不静态耦合 `@deepseek-ai/*` 内部模块；允许在契约集成测试中加载上游真实 Loader 与类型做对齐，若需内联打包轻量工具库须同步更新边界检查规则。纯 Node 层（`src/pro/enterprise/`、`packages/*`）禁止引用 `electron`；浏览器层（`client/`）禁止引用 `node:*` 与 `electron`。
- **跟随上游升级**：更新子模块后依次执行上游依赖安装、`pnpm run prepare:upstream-host`（封装 `upstream:apply`、`upstream:check`、`host-libraries` 构建、`@deepseek-ai/dsh-typert-registry` 与 `@deepseek-ai/dsh-api-gateway` 显式 `bundle` 及必需产物校验，`DSH_BUILD_FACE=host` 不生成 dualClient 的 Node 运行时）、`pnpm run lint:upstream:full` 与 `pnpm run check:ci` 真实 Loader 集成测试。

## 2. 仓库结构与本机同级关联项目

- **单包双模式与解耦发布**：客户端支持个人模式（`~/.dsmatrix/dsh`）与企业模式（`~/.dsmatrix/enterprise/dsh`）；桌面客户端（`v*`）与管理控制台/服务端（`console-v*`，`apps/console` 与 `apps/server` 版本号保持一致）独立发布，新增 `DesiredState` 字段须经 `packages/protocol` 的 `PROTOCOL_VERSION` 与 `apps/server/src/compose.ts` 的 `ComposeCapabilities` 能力门控下发。
- **本机父目录 `../` 关联项目（只读检索对照）**：`../deepseek-harness`（上游独立源码仓）、`../dsmatrix-web`（`https://dsmatrix.app` 官方网站，版本里程碑、包名或视觉变更时评估同步）、`../dsh-market-pro`（个人模式内置市场插件）、`../awesome-dsh-plugin-pro` 与 `../dsh-market-pro-web`（精选插件目录订阅源与市场站点）。
- **自包含约束**：本仓源码、脚本、配置与文档禁止硬编码 `../` 跨仓路径或本机绝对路径。

## 3. 统一前端与 UI 设计规范

- **统一设计风格与令牌红线**：插件浏览器端（`client/`）、管理控制台（`apps/console/`）、宿主扩展壳页（`src/pro/shell-pages/`）与服务端直出页面（`apps/server/src/pages.ts`）统一遵循 [docs/ui-design-guide.md](docs/ui-design-guide.md) 的视觉规范与 `--dsw-*` 语义令牌。颜色仅用 `--dsw-alias-*`（禁止字面色值与主题选择器）；圆角仅用 `--dsw-radius-*`（全圆 `50%` 与胶囊 `999px` 同规则必加 `corner-shape: round`）；中性描边统一 `0.5px`（虚线与状态色描边保留 `1px`），浮层 `border: 0` 并使用 `--dsw-elevation-*`；所有 `:hover` 置于 `@media (hover: hover)` 内；功能字重 `<= 500`；字号采用标准阶梯（`11`/`12`/`13`/`14`/`16`/`20`/`24px`）且与行高成对；窄屏断点 `767px`，触屏输入字号 `>= 16px`；全量文案提供 `zh`/`en` 双语。
- **组件选型规范**：端侧插件复用 `@deepseek-ai/dsh-client-ui-primitives`，控制台复用 `apps/console/src/ui.ts` 同等基元：
  - 立即生效的二态设置必须使用 `Switch`（36×20、开启态单色 `--dsw-alias-label-primary`，禁止用分段控件、文字按钮或下拉框替代）；需提交保存的独立选项使用 `Checkbox`（16×16 R4）；2–4 项互斥模式使用 `SegmentedControl`（外 R12、内缩 4、段高 28），页面级分栏使用 `SegmentedTabs`；可点筛选芯片使用 `Pill`，只读徽标使用 `Tag`。
  - 按钮（md 36px/R12、sm 28px/R8、outline `0.5px` 内描边、单视图至多一个 `primary`）；纯图标按钮（28×28 R8，必配 `Tooltip` 与 `aria-label`，禁止原生 `title`）；菜单浮层（R16 外框、R12 项、半透明模糊材质）；弹窗（统一 R28、初始焦点用 `data-modal-autofocus`、危险确认带警告图标）；Toast（顶部居中、深色底 `--dsw-alias-toast-bg`、R16 无描边，仅用于瞬时反馈）；列表加载优先骨架屏（`--dsw-alias-bg-skeleton`）。
- **组件库、样式策略与自动化校验**：禁止引入自带成套视觉主题的第三方组件框架（如 AntD、MUI、Tailwind），无样式功能性前端库（如远程桌面画布、虚拟滚动、图表引擎）按需评估引入；独立打包的客户端插件采用带前缀作用域样式（令牌样式参考 `src/workbench-plugin/client/styles.ts`）并允许通过内联 CSS 自定义属性传递动态数值；控制台采用 `apps/console/tokens.css`（须与 `src/pro/shell-pages/tokens.ts` 的 `hostTokensCss()` 保持一致，经 `pnpm run check:console-tokens` 校验）与 `apps/console/style.css`，遵守 `style-src 'self'` CSP（禁止 HTML 内联 `style` 属性），并由 `pnpm run check:console` 持续校验令牌、圆角、描边、字重、hover 与控件规范。
- **演示与截图固定公司名**：所有界面截图、README 配图、演示数据与文档示例中的企业名称统一固定为「迪思矩阵科技有限公司」（不得使用其他公司名，除非用户单独明确要求）。

## 4. 已知边界、存储与安全约束

- **不做正式商业代码签名与公证**：不做 Apple Developer ID / Notarization 公证及 Windows 商业代码签名（禁止引入依赖官方公证或 `hardenedRuntime: true` 的设计假设）。macOS 打包须保持 `DSH_DESKTOP_UNSIGNED=1`、`scripts/mac-signing-cert.sha1` 固定自签名指纹（保留 TCC 目录授权）及 `mac.signIgnore`（保护内嵌预公证 `DSH Computer Use.app` 封条）。
- **可移植数据库（[ADR-0005](docs/adr/0005-portable-storage-tenant-id.md)）**：`apps/server/src/migrations.ts` 仅追加新迁移；租户域业务表均包含 `tenant_id`（平台级全局表除外）。基础 Schema 与常规查询保持 PostgreSQL 与 SQLite 可移植子集（`BIGINT` 毫秒时间戳、`INTEGER` 0/1 布尔值、JSON 文本列）；高并发队列锁、全文/向量索引等引擎专有能力允许在 `apps/server/src/db.ts` 存储层按方言封装等价双实现。
- **安全管控（[ADR-0003](docs/adr/0003-signatures-and-device-proof.md)、[ADR-0004](docs/adr/0004-hard-and-soft-controls.md)）**：真实模型与远程 MCP 上游密钥加密留存服务端网关，按单设备/单节点签发 `sk-dsmatrix-*` 密钥；端侧凭据保护、插件策略 HMAC、工作区 `realpathSync` 围栏与 SVG 清洗均执行 fail-closed 默认拒绝；管理变更与拦截事件写入哈希链审计（`apps/server/src/audit.ts`）。
- **知识库分层与安全不变式**：企业知识库采用「服务端治理分发与轻量定位 + 端侧只读缓存与 Agent 自主规划」分层，内容深度解析与多模态理解交由 Agent 基于本地只读路径自主决策；上传体积限制、自动同步阈值与端侧缓存容量独立管控，收紧上传配额不得阻断存量文件的同步与按需读取；目录结构变更（重命名、移动、删除）须校验父目录维护权限且前后端判定同源；跨阶段写操作在最终提交前复检权限与会话状态，基于内容哈希的秒传或对象复用须校验调用方对目标内容的可读权限。

## 5. 构建、测试与提交门禁

- **模块、编码约束与测试策略**：全仓 ESM（本地相对导入保留 `.ts` 后缀）；封闭联合的 `switch` 末尾用 `assertNever` 兜底，内部已类型化接口信任静态类型、在配置/文件/子进程/队列/网络边界集中校验；对外输入（插件 `Config`、`DesiredState`、环境变量、服务端接口）的旧值移除或收窄按 [docs/core-guidelines.md](docs/core-guidelines.md#g9) 分三级兼容处理；空 `catch` 须单语句 `try` + 具名错误 + 原因注释（`pnpm run check:empty-catch`），禁止新增 `as unknown` 断言（`pnpm run check:no-unknown-casts`）。自有模块、数据库与 Loader 树禁用函数/对象级 Mock，统一在真实进程、真实 SQLite / PostgreSQL（`DSMATRIX_CHECK_DATABASE_URL`）、真实 Loader 树与 Playwright 环境联调（并发与 Windows 可靠性细则见 [docs/defensive-patterns.md](docs/defensive-patterns.md#5-并发集成测试与-windows-ci-可靠性)）；外部第三方云服务（IM、IdP、上游模型）与异常注入通过本地真实 HTTP 协议桩服务验证。
- **分层验证与提交**：日常修改按改动面运行对应最小充分检查集（如定向 `oxlint`、`pnpm run check:ci:affected` 受影响任务增量筛选与本地通过缓存，或对应 `pnpm run check:*`，清单见 `package.json`）；跨层变更、升级上游或发版前执行 `pnpm run prepare:upstream-host && pnpm run lint && pnpm run check:ci`（`check:ci` 按历史耗时权重调度 `static`、`client` 与 `server`/`console` 全量门禁，与 CI / Release 共用同一脚本；`lint:upstream` 默认仅校验补丁触达文件）。长控制台 E2E 支持 `scripts/check-knowledge-console.mjs --section=<name>` 分段回归与 `DSMATRIX_CONSOLE_E2E_ENGINE=auto|chromium|electron` 引擎切换；Windows 本机环境可通过 `pwsh -NoProfile -File scripts/setup-win-dev-perf.ps1 -Check` 检查并配置仓库本地 Git `fsmonitor` 与目录级 Defender 排除项。Git 提交须带 DCO 尾注（`git commit -s`，经 `pnpm run check:dco` 校验）。
- **会话与代理执行效率**：同批次只读文件读取、代码检索与 `git` 查询合并并行调用；只读检索与简单修复子代理显式指定轻量高速模型；推送或打标后按需以合理间隔持续跟进远程 CI 与 Release 直至完成，遇排队超时或瞬时故障自动重试，遇代码或构建报错自动排查修复并推进发布。
- **发版与集成断言规范**：打包产物断言须核验压缩后仍留存的真实文件、模块导入与运行时字符串（禁止用源码注释充当桥接标记）；Playwright 选择器须精确限定目标控件语义或角色（禁止用 `.first()` 掩盖多控件匹配歧义）。打 `v*` 或 `console-v*` 标签前须在本地复跑通过上一次失败的检查命令，桌面外壳或 Preload 变更须额外验证解包产物与 `pnpm run smoke:upstream-desktop`；已确认当前标签构建将失败时，立即取消仍占用 macOS runner 的旧 Release 工作流。

## 6. 更新日志（Changelog）规范

- **双线归属、严格分端与版本边界**：桌面客户端（`v*`）变更写入根目录 `CHANGELOG.md`（仅记录外壳、预加载、工作台插件、本地运行时、应用内更新及端侧同步与策略消费变化），管理控制台与服务端（`console-v*`）变更写入 `apps/console/CHANGELOG.md`（仅记录服务端接口、网关、数据库迁移、容器镜像、环境变量与控制台界面变化），统一使用简体中文编写且禁止跨端混写；跨端联动特性各自仅描述本端行为变化，并在版本正文末尾的兼容性说明中交叉注明另一端配套版本与升级顺序。未发布变更暂存于对应文件的 `## [Unreleased]` 下。版本标题固定为 `## [X.Y.Z] - YYYY-MM-DD`；因发布脚本以 `^## ` 作为版本截取边界，版本正文内部禁止使用 `## `，且不重复编写由发布脚本自动生成的安装或部署说明。
- **跨版本升级兼容性与迁移说明（维护人员必填，固定后置）**：日志面向终端用户与系统维护人员，更新弹窗首屏优先展示功能与修复条目；凡涉及跨版本升级兼容性、破坏性变更或紧急安全发布，须固定置于版本正文末尾的 `### 升级兼容性说明` 分节中（位于全部变更分类之后、可选致谢行之前，禁止放在版本标题下首段），按需在首句注明 `**破坏性变更：**`、`**紧急发布：**` 或升级前提；明确服务端与桌面客户端的配套版本范围及先后升级顺序、协议版本（`PROTOCOL_VERSION`）与向下兼容裁剪行为、数据库迁移编号（Migration）与数据结构变化、环境变量/配置项/存储目录调整、离线迁移步骤及缓存或索引重建影响（独立发版未改动另一端时，注明另一端保持版本号）。
- **有效变更筛选与表达**：记录维护人员与用户可感知的功能、行为、配置与运维变化，同一改动的多次提交合并为一条；纯测试、文档、内部重构及不影响安装、运行或兼容性的 CI 与构建脚本调整不写入变更列表。优先使用界面、运维与产品术语直接陈述改前与改后行为，避免堆砌内部补丁文件名或函数名，保留必要的版本号、协议版本、Migration 编号、配置项、环境变量、CLI 命令与 Issue 编号。
- **固定分类、模块分层与性能实测**：版本正文按固定顺序使用 `### ` 分类标题：`### 新功能`、`### 改进`、`### 性能改进`、`### 错误修复`、`### 安全加固`、`### 升级兼容性说明`（无对应条目则省略；`### 升级兼容性说明` 固定排在最后）。单类条目较多时，按功能区使用 `#### ` 二级分组（桌面端如 `工作台`、`知识库`、`插件与市场`、`桌面与更新`、`企业同步`、`其他`；控制台与服务端如 `知识库`、`场景包与分发`、`网关与模型`、`身份与安全`、`控制台界面`、`其他`），组内按影响面从高到低排序。性能改进须附测试条件与优化前后指标对比表，并说明是否触发缓存重建或数据迁移。
- **Markdown 子集与 RC 归并**：遵守客户端 `renderReleaseNotes` 支持的安全子集，统一使用单层 `- ` 列表（禁止嵌套列表与原始 HTML）；正式版发布时整合自上一正式版以来的全部有效改动，剔除 RC 阶段仅修复构建或测试的过渡条目；含外部贡献或问题反馈时，可在版本末尾附一行实名致谢。
