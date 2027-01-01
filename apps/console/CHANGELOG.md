# 管理控制台与服务端更新日志

本文件记录 **DSMatrix（DS矩阵）企业管理控制台与服务端**（`apps/console`、`apps/server`，发布 tag 前缀为 `console-v*`；`1.9.1` 及更早版本原名为 DSH Desktop Pro）的独立版本变更。桌面客户端的更新记录请查看 [客户端更新日志](../../CHANGELOG.md)（`v*`）。

## [2.3.0-rc.15] - 2027-01-01

### 新功能

#### 网关与 IM 集成

- **打通全渠道 IM 交互询问（`user_question`）下发与结构化回复闭环**：微信、企业微信、飞书与钉钉统一渲染完整题目与选项说明，保留富文本多行结构；支持单聊直接文本作答与群聊 `/answer` 指令（单条回复上限提升至 4000 字符），解析换行、分号与单行「`1. 答案 2. 答案`」多题格式并兼容单选、多选与跳过；对 CUA 审批意图（`intent.kind === 'approval'`）询问收紧为仅允许显式 `/approve`、`/reject` 或 `/cancel`，阻断普通文本或 `/answer` 绕过。

#### 控制台界面

- **重构策略配置体验并新增策略克隆接口**：新增 `/admin/api/profiles/:id/clone` 克隆接口，优化场景包与策略编辑器的分组策略模型、权限预设预览抽屉及工具/扩展配置交互；采用容器查询（`@container console-main`）优化宽屏三列栅格与资源布局，并在审批列表补齐 CUA 审批意图询问的「批准」操作按钮。
- **设备详情页展示 Python 运行时策略与办公依赖状态**：在设备管理抽屉新增运行时策略与办公依赖状态行（支持 `partial` 部分缺失状态徽标）以及直达策略高级配置页的快捷跳转。

#### 云端工作区与容器镜像

- **托管 Web 工作区代理与执行面镜像支持注入租户品牌标题与图标**：管理服务端 Web 代理对 `/app/:workspaceId/` HTML 响应动态重写页面标题与 Favicon，`dsmatrix-web` 与 `dsmatrix-virtual-desktop` 镜像构建期默认注入 `DSMatrix` 品牌标题。

### 改进

#### 控制台界面

- **云端工作区列表支持服务端分页与总数统计**：`/admin/api/workspaces` 新增稳定排序及 `total`、`limit`、`offset`、`hasMore` 分页元数据，管理控制台工作区页提供完整分页导航并同步 URL 页码参数，筛选条件变更时自动复位页码，突破单状态 100 条展示上限。

#### 任务调度与 Runner

- **区分 Runner 临时停用与永久吊销语义并支持在途任务平滑排空**：管理员临时停用 Runner 后，拉取任务接口（`/api/v1/runner/poll`）返回 `403 runner_disabled`，守护进程进入指数退避重试而不退出，恢复启用后自动恢复拉取；同时放行停用状态下在途任务的心跳、产物上传、事件上报与结案接口以完成排空，仅在永久吊销（`401 runner_revoked`）时终止守护进程。

### 性能改进

#### 任务调度

- **优化高频 Cron 与 RRule 日程下一次触发时间计算**：在非夏令时切换日采用常量时区偏移与二分定位快速求解下一触发时刻，在夏令时切换日将回溯窗口缩小至当前小时前 2 小时内，消除晚间高频 Cron 调度逐项枚举当日已过时刻造成的事件循环阻塞；升级不触发缓存重建或数据迁移。
- 测试条件：macOS arm64、Node.js v26.0.0、SQLite 环境下，配置 50 条每分钟执行（`* * * * *`，UTC）的 Cron 日程，分别在 `00:00` 与 `23:59` 模拟执行 3 轮 `schedulerTick`（每轮均入队 50 条任务）取中位数对比（基线版本 `console-v2.3.0-rc.14`）。

| 指标 | 优化前（`console-v2.3.0-rc.14`） | 优化后（`console-v2.3.0-rc.15`） | 变化 |
|---|---:|---:|---:|
| `00:00` UTC 调度中位数耗时（50 条任务） | 8.4 ms | 9.2 ms | +9.5% |
| `23:59` UTC 调度中位数耗时（50 条任务） | 578.5 ms | 10.9 ms | -98.1% |

### 错误修复

#### 云端工作区与编排器

- **修复保留数据卷被孤卷清理误删的问题**：删除工作区时指定 `removeVolume=0` 将在 `workspace_volume_gc_state` 表持久化记录保留状态，维护清理任务跳过已标记保留的数据卷，并将普通孤卷的宽限期基准改为持久化首次观测时间。
- **收紧编排器 404 响应校验（fail-closed）**：编排器服务端响应增加 `x-dsmatrix-orchestrator` 标识头并区分 `workspace_not_found` 与 `route_not_found`；编排器客户端仅对 `status` 查询返回明确工作区不存在的 404 视为资源缺失，路由错误或上游异常 404 一律报错并阻止控制台误删数据库记录。
- **修复容器退出后工作区状态滞留 `running` 的对账缺口**：工作区状态对账补充对返回 `sleeping` 或 `error` 的运行时执行二次 `/status` 核验并同步数据库状态，避免已退出容器或非活跃 Pod 跳过后续唤醒流程。
- **支持按设备过滤跨设备会话列表**：`/api/v1/sessions` 增加 `deviceId` 过滤参数与稳定排序，服务端先按设备过滤再截取条数上限，避免高频活跃设备挤占其他设备的历史会话记录。
- **修复会话同步与任务结案并发导致轮数重复累加**：高版本 `sync_revision` 同步可校准会话 `turn_count`，任务结案前检查本轮任务启动后是否已完成会话目录同步，避免重复递增。

#### 任务调度与自动归档

- **消除一次性日程到期调度与管理编辑并发导致的重复执行**：为日程引入 `schedule_version` 乐观锁；仅修改名称等非调度字段时不再回写 `enabled` 与 `next_run_at`，修改调度规则遭遇并发变更时返回 `409 schedule_conflict`。
- **修复任务产物临时不可用时自动归档被静默标记为完成的问题**：自动归档遇到产物缺失或非 4xx 临时故障时保持 `pending` 并按退避间隔重试，避免漏归档导致产物过期后丢失唯一副本。
- **修复租约回收重入队任务立即触发排队超时的问题**：租约超时回收重新入队时刷新入队时间戳 `queue_entered_at`，排队超时计算以本轮入队时间为准，保障重试尝试正常执行。
- **固化任务入队时的自动归档目标目录快照**：任务入队时将日程配置的 `archive_kb_space_id` 与 `archive_kb_prefix` 快照写入 `task_runs`，执行期间修改日程归档目录不影响已在途任务的归档目标，落库前仍实时校验维护权限与账号状态。
- **统一任务终态对日程最近执行结果的回写**：吊销 Runner、排队任务取消、等待审批取消、设备或工作区取消及急停取消均经带乱序防护的统一逻辑更新日程最近执行结果，消除状态滞留旧值的问题。
- **清理过期任务的后置动作残留记录**：自动化保留清理跳过仍含 `pending` 后置动作的任务，并在清理过期任务时同步删除对应的 `task_run_post_actions` 终态记录及历史孤立记录。

#### 知识库

- **修复分片上传取消并发写入与重试重复升版问题**：在单一数据库事务内原子提交文档或投稿记录、`kb_upload_sessions` 状态迁移（`completing` 至 `completed`）与 `result_json` 持久化；取消操作与提交事务互斥，已提交上传返回 `409 kb_upload_already_completed`，同一上传 ID 重试幂等复用已提交结果。
- **修复文件短暂不可读导致正文索引永久留空的问题**：正文提取区分不支持格式与文件读取异常；遇到读取异常时不写入 `indexed_sha256` 并将失败项排至待索引批次末尾，避免阻塞健康文档且在文件恢复后自动补齐索引。
- **收紧分片上传并发配额预留检查**：将文档知识库空间配额与待审投稿配额校验纳入预留锁与事务边界内执行，防止并发上传在初始化阶段超额通过预留检查。
- **修复 SQLite 下含重音等非 ASCII 字符目录名筛选检索漏命中**：为 `kb_document_search` 与 `kb_submissions` 增加 `rel_path_lower` 标准化小写列与索引并自动回填历史数据，替代 SQL `LOWER(rel_path)` 前缀匹配。

#### 网关与 IM 集成

- **细化模型网关流式响应结果状态归类**：独立跟踪流内错误、`finish_reason` 与显式流结束标记（`[DONE]`、`response.completed`、`response.done`、`message_stop`），分别记录流内错误、流式中断（`stream_interrupted`）与未完成流（`stream_incomplete`），避免异常或截断的 SSE 响应被误记为 `status=ok`。
- **固定 IM 入站附件顺序**：为 `run_input_attachments` 增加单调 `sort_order` 并在列表与接力复制时按 `sort_order`、创建时间与 ID 稳定排序，消除随机 ID 排序引起的附件顺序变化。
- **修复 IM 去重窗口过期后需等待定时清理才可重新处理的问题**：去重认领直接校验 `expires_at` 并在过期后原子覆盖已完成记录，窗口到期后立即允许重新处理。

### 安全加固

#### 身份与安全

- **全链路加固服务端、Runner 与容器部署安全基线**：收紧服务端认证与密码校验、模型与 MCP 代理网关、出站 SSRF 防护、VNC 与 Web 工作区代理请求校验及静态资源安全头；加固 Runner 控制桥与用户会话隔离边界；补充 Docker Compose、离线编排、Kubernetes `NetworkPolicy` / `RBAC` 及 PostgreSQL 最小权限角色初始化配置。

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.15`），配套桌面客户端版本为 `v2.3.0-rc.15`。新增数据库迁移 `Migration 47`（新建 `workspace_volume_gc_state` 表，为 `scheduled_jobs`、`kb_upload_sessions`、`task_runs`、`kb_document_search`、`kb_submissions` 与 `run_input_attachments` 追加兼容列与索引，并自动回填在途与待归档任务的归档目标快照及知识库小写路径，包含 SQLite 非 ASCII 路径标准化；支持 SQLite 与 PostgreSQL 启动时自动原地迁移，无破坏性字段变更）。客户端协议版本保持 `PROTOCOL_VERSION = 20` 不变。升级时建议同步升级服务端、编排器（`dsmatrix-orchestrator`）、IM 网关（`dsmatrix-im-gateway`）与执行面容器镜像（`dsmatrix-web`、`dsmatrix-virtual-desktop`、`dsmatrix-runner`），以完整启用编排器 404 精细区分、Runner 临时停用平滑排空、IM 交互询问与 Web 品牌同步能力；桌面客户端可保持原版本或同步升级至 `v2.3.0-rc.15`。

## [2.3.0-rc.14] - 2026-12-31

### 改进

#### 控制台界面

- **精简控制台导航并分离本机设备与云端工作区视图**：重构控制台导航配置并按角色门控告警跳转与详情页返回路径，恢复技能库标签链接；在设备接口（`/admin/api/devices`）、更新集群统计、概览、成员、场景包与工作区页面完整区分本机设备与 `web_managed` 云端工作区，新增云端工作区同步可见性、详情抽屉与服务账号归属路由。
- **调整下载门户入口并统一「知识库」术语**：将下载门户开关移至员工引导配置，将下载限流合并至更新策略面板并保留未保存草稿；全面将「知识空间」术语统一为「知识库」。

#### 执行面与容器镜像

- **同步更新执行面容器内置工作台与 Runner 桥接**：`dsmatrix-web`、`dsmatrix-virtual-desktop` 与 `dsmatrix-runner` 镜像同步升级内置工作台与 Runner 桥接，对齐服务端语义化运行状态、游标分页与有界截图响应校验。

### 性能改进

#### 执行面与容器镜像

- **大幅缩减执行面容器镜像上游运行期依赖体积**：在 `dsmatrix-web`、`dsmatrix-virtual-desktop` 与 `dsmatrix-runner` 构建期对上游运行树执行生产可达闭包裁剪，移除开发期依赖（`electron`、`@openai/codex`、`@anthropic-ai/claude-agent-sdk`、`vite`、`typescript` 等）以及测试、源码映射与类型声明文件，保留运行期必需工作区、`cua-driver-mcp`、内置插件与 Linux 原生二进制；升级不触发缓存重建或数据迁移。
- 测试条件：Docker BuildKit 本地 `linux/amd64` 实测（`deploy/Dockerfile.web` 与 `deploy/Dockerfile.runner`，基线版本 `console-v2.3.0-rc.13`）。

| 指标 | 优化前（`console-v2.3.0-rc.13`） | 优化后（`console-v2.3.0-rc.14`） | 变化 |
|---|---:|---:|---:|
| `dsmatrix-web` 上游单层压缩体积 | 895.8 MB | 214.3 MB | -76.1% |
| `dsmatrix-web` 镜像层导出耗时 | 110.2 s | 25.9 s | -76.5% |
| `dsmatrix-runner` 镜像层导出耗时 | 115.4 s | 24.9 s | -78.4% |

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.14`），配套桌面客户端版本为 `v2.3.0-rc.14`。数据库迁移保持至 `Migration 46`，协议版本保持 `PROTOCOL_VERSION = 20` 不变，无数据结构或持久化数据卷破坏性变更，可从 `console-v2.3.0-rc.13` 直接拉取镜像滚动升级；执行面容器镜像拉取体积大幅下降，升级不触发缓存重建或数据迁移。

## [2.3.0-rc.13] - 2026-12-31

### 错误修复

#### 执行面与容器镜像

- **修复云端工作区与虚拟桌面镜像内置插件模块解析与侧栏交互问题**：`dsmatrix-web` 与 `dsmatrix-virtual-desktop` 镜像同步更新内置 `@dsmatrix/workbench-plugin` 与 `@dsmatrix/plugin-knowledge` 构建产物，对齐 DSH Web 平台模块白名单（显式声明 `zod`、`@tanstack/react-virtual` 与 4 个 `@deepseek-ai/dsh-client-*` 平台模块并补齐 `@deepseek-ai/dsh-client-connection` 注入），修复工作台同 ID 侧栏重挂顺序、面板激活状态读取及右侧栏未挂载或已切会话时知识库 `@` 引用误触发打开与无效按需拉取的问题。
- **修复执行面镜像 Host 会话排队任务取消竞态与 `custom` 权限预设恢复**：`dsmatrix-web`、`dsmatrix-virtual-desktop` 与 `dsmatrix-runner` 镜像同步更新内置 `@dsmatrix/enterprise-host-plugin`，取消排队任务时在未提交阶段避免打断交互轮次、已提交阶段优先按 `requestId` 精准移出队列项并按 `rpcId` 准确跟踪出队状态；任务结束后针对 `custom` 权限预设自动恢复原沙箱与审批参数；移除事件上报冗余顶层 `data` 字段并补充 `parentSession` 子会话浏览器截图产物归属定位。
- **对齐执行面镜像内置安全护栏错误格式与公司技能工具声明**：`dsmatrix-web` 与 `dsmatrix-virtual-desktop` 镜像同步更新内置安全护栏与公司技能工具，前置与后置拦截统一返回标准 `SecurityPolicyError` 结构化错误对象，公司技能写操作工具声明调整为 `edit` 类型并移除上游不识别的 `minimum`/`maximum` 约束关键字。

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.13`），配套桌面客户端版本为 `v2.3.0-rc.13`。管理服务端接口与管理控制台界面本身无新增功能或破坏性变更，数据库迁移保持至 `Migration 46`，协议版本保持 `PROTOCOL_VERSION = 20` 不变，本次发布主要同步更新 `dsmatrix-web`、`dsmatrix-virtual-desktop` 与 `dsmatrix-runner` 执行面容器镜像中的内置插件与 Host 会话运行时修复，可从 `console-v2.3.0-rc.12` 直接拉取镜像滚动升级。

## [2.3.0-rc.12] - 2026-12-31

### 新功能

#### 渠道与网关

- **支持 IM 入站白名单文档与纯文本附件（复用 `Migration 46` `run_input_attachments`，无新增迁移）**：覆盖飞书、钉钉、企业微信与个人微信 iLink，支持 PDF、DOCX、XLSX、PPTX、TXT、MD、CSV、TSV、JSON、YAML、XML 附件（单文件上限 10 MB，单消息合计上限 16 MB）；支持 RFC 5987 带语言标签 `Content-Disposition` 文件名解析、中文与超长文件名后缀保留，以及图片以文件形式发送时自动识别归类。

#### 执行资源与控制台

- **新增已删除部门残留绑定检测与执行节点作用域重绑**：在管理控制台执行节点、注册令牌与服务账号列表及详情页标示已失效的部门绑定并按角色权限区分引导文案；支持通过「调整作用域」弹窗与 `PATCH /admin/api/runners/:id` 原子重绑执行节点部门（含 `runner.department_updated` 事务审计，并禁止吊销与改绑并发或组合提交）。

### 改进

#### 部署与运维

- **离线服务端打包脚本支持按 Profile 组合打包与 Bash 3.2 兼容**：`scripts/package-offline-server.sh` 新增 `--profiles core|web|runner|browser|im|all` 参数与预发布语义版本号显式校验，修复 macOS Bash 3.2 下正则校验失效与空数组展开报错；补齐 `deploy/offline/compose.yaml`、`deploy/offline/.env.example`、`deploy/.env.example` 与 `deploy/offline/README.zh.md` 的容器运行时类、云端虚拟桌面、浏览器池、IM 网关与安全网关应急旁路配置项。

#### 控制台界面

- **补全执行节点与服务账号错误码映射及交互细节**：新增 `department_not_found`、`invalid_runner_patch`、`invalid_department_id` 与 `runner_token_department_missing` 错误码文案，存在失效部门注册令牌时默认展开令牌折叠区，并在部门列表拉取失败时保留当前有效部门选项避免下拉错位。

### 安全加固

#### 渠道与网关

- **强化 OOXML/PDF/UTF-8 入站文档校验与解密错误处理**：新增零依赖 ZIP EOCD/ZIP64 与中央目录校验器（验证 `[Content_Types].xml` 及对应主文档入口，拦截伪造后缀、宏部件 `vbaProject.bin`/`vbaData.xml`、加密条目、Zip Slip 与高压缩比 ZIP 炸弹）；收紧 PDF 版本头格式校验与 UTF-8 严格解码；修复飞书 HTTP 200 JSON 错误体冒充 `.json` 文档、Token 过期跳过刷新及缺 `file_name` 误杀问题；兼容企业微信 16/32 字节 PKCS#7 解密并为企微/微信返回结构化解密失败码，阻断底层异常原文向终端用户透出；各驱动按剩余总配额收紧单次下载字节上限。

#### 执行资源

- **已删除部门绑定统一实施 fail-closed 阻断**：拒绝使用绑定已删部门的注册令牌继续注册新节点（`400 runner_token_department_missing` 且不递增 `used_count`）；执行节点调度诊断（`diagnoseRunnerDispatch`）与 `pollNextRun` 均不匹配已删部门；`department_not_found` 状态码统一为 `404`。

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.12`），配套桌面客户端版本为 `v2.3.0-rc.12`。无新增数据库迁移（保持至 `Migration 46`），协议版本保持 `PROTOCOL_VERSION = 20` 不变，可从 `console-v2.3.0-rc.11` 直接滚动升级。使用 IM 入站文档附件建议同步将桌面客户端与执行面镜像升级至 `2.3.0-rc.12`，避免旧版执行端将文档附件提示为图片。离线模板 `deploy/offline/compose.yaml` 中 `DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES` 默认改为空值，未显式覆盖时自动跟随 `DSMATRIX_CONTAINER_RUNTIME`（支持 `runsc`）。

## [2.3.0-rc.11] - 2026-12-30

### 新功能

#### 知识库

- **支持租户级与空间级「自动同步单文件上限」配置（`Migration 45`、协议 `PROTOCOL_VERSION = 20`）**：新增 `Migration 45` 为租户与知识空间增加 `autoSyncMaxFileBytes` 字段，管理控制台配额弹窗与空间设置页支持独立配置自动同步单文件阈值；服务端通过 `ComposeCapabilities.knowledgeDeliveryLimits` 按协议能力门控下发，并在 `GET /v1/knowledge/spaces` 返回实时 `limits`。
- **新增短时签发下载与预览票据端点**：新增 `POST /v1/knowledge/documents/:docId/ticket`、`POST /v1/knowledge/submissions/:id/ticket` 与 `GET|HEAD /v1/knowledge/ticket/:token`，使用 120 秒 HMAC 短时票据支持 HTTP Range 断点流式下载与大文件预览，并在每次访问时实时校验用户权限、设备/会话状态与运行租约范围。
- **新增可续传分片上传协议与内容寻址秒传**：新增 `/v1/knowledge/uploads` 与 `/admin/api/kb/uploads` 系列分片上传端点（支持 256 KB–16 MB 分片、幂等分片重试、整包 SHA-256 校验、权限二次复检、24 小时会话过期自动清理与基于当前用户可读权限校验的 CAS 秒传）；管理控制台对大于 8 MB 的文档自动启用分片上传，在文档工具栏展示单文件上限、逐文件上传百分比并提供「取消上传」按钮及上传前体积校验。

#### 渠道与网关

- **支持 IM 入站图片与多媒体附件接入（`Migration 46`）**：新增 `Migration 46` 创建 `run_input_attachments` 表及索引，支持飞书 `image`/`post`、钉钉 `picture`、企业微信 AES-256-CBC 与个人微信 iLink AES-128-ECB 入站图片下载、校验与会话排队重绑，并在缺少飞书 `im:message:readonly` 权限或附件下载失败时向用户返回明确提示。

### 改进

#### 知识库

- **解除 OpenXML 检索提取 32 MB 体积限制并支持 ZIP64**：移除服务端 `.docx` / `.xlsx` / `.pptx` 检索文本提取的 32 MB 外层体积上限并补齐 ZIP64 中央目录解析，大体积含图片文档仍可正常提取正文 XML 文本建立轻量检索索引。
- **解耦端侧缓存容量与投稿配额联动、统一大文件预览策略**：新增 `DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB`（默认 `10` GB）与 `DSMATRIX_KNOWLEDGE_AUTO_SYNC_MAX_FILE_MB` 环境变量，避免单端本地缓存上限直接跟随租户存储配额无限膨胀；单用户待审核投稿总容量上限按 `max(500 MB, maxFileBytes × 3)` 动态联动，且单文件超限统一返回 `413 kb_file_too_large`；在线预览统一为纯文本超 1 MB 时按 UTF-8 字符边界安全截断前 1 MB（附带 `x-kb-preview-truncated: 1` 与提示条）、图片上限 20 MB、PDF 上限 50 MB（超限返回 `413 kb_preview_too_large`）。

#### 控制台界面

- **IM 机器人通道状态自动刷新与就绪徽标展示**：管理控制台「IM 机器人」页签新增各平台通道就绪状态徽标，并在通道处于连接中或未就绪状态时自动轮询刷新状态（打开编辑弹窗期间自动暂停不消耗轮询配额）。

#### 部署与运维

- **云端工作区与虚拟桌面镜像内置独立 `pnpm` 与 `git`**：`deploy/Dockerfile.web` 与 `deploy/Dockerfile.virtual-desktop` 内置独立 `pnpm`（`/opt/dsmatrix-pnpm`）与 `git`，确保容器化工作区内的受管插件安装与更新不依赖外网临时下载工具链。

### 安全加固

#### 知识库

- **收紧目录分享人删除与移动文件夹的父目录权限边界**：客户端目录重命名/移动（`POST /v1/knowledge/spaces/:spaceId/folders/rename`）与删除目录（`DELETE /v1/knowledge/spaces/:spaceId/folders`）统一校验源与目标父目录的维护权限，禁止仅获授权某子目录维护权的成员删除或跨空间移走授权边界目录本身，同时保留其在该授权目录内部新建、重命名、移动和删除子目录的正常权限。

#### 服务端与网关

- **加固托管市场仓库地址解析的 Host 头校验**：市场仓库地址推导（`registryUrlForRequest`）新增 `orchestrator.internalServerUrl` 白名单校验与 Host 头伪造防护，防止非信任请求头污染插件仓库索引地址。

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.11`），配套桌面客户端版本为 `v2.3.0-rc.11`。本变更包含数据库结构新增（`Migration 45` 为 `tenants` 与 `kb_spaces` 新增可空列并创建 `kb_upload_sessions` 表；`Migration 46` 创建 `run_input_attachments` 表及索引，均兼容 PostgreSQL 与 SQLite，服务端启动时自动幂等执行）及协议升级（`PROTOCOL_VERSION = 20`）。升级顺序建议先滚动升级管理服务端与控制台，再升级桌面客户端；服务端通过能力门控对 `protocol <= 19` 的旧版客户端自动裁剪 `autoSyncMaxFileBytes` 字段并保留原有单请求上传及 RPC 下载接口，现有桌面客户端可平滑继续使用。新增可选环境变量 `DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB`（默认 `10`）与 `DSMATRIX_KNOWLEDGE_AUTO_SYNC_MAX_FILE_MB`（默认 `50`），未配置时沿用默认值。

## [2.3.0-rc.10] - 2026-12-29

### 改进

#### 控制台界面

- **额度导航归属调整、跨页预警联动与成员就地覆盖**：将侧边栏「用量与额度」由「安全与合规」迁入「工作区」并紧贴「模型与网关」；「模型与网关」内置网关状态条新增「生效额度」指标（含预警徽标）与直达「额度管控」链接；模型用量、MCP 用量与额度管控三页签统一共享预警计数（纳入全公司/部门预警并使用服务端 `totalPeople` 总数）；成员详情「生效的额度」补充实耗/上限对比与「全局额度规则」入口，默认规则行支持「单独覆盖」并自动预填同对象、同周期、同指标且聚焦上限输入框，额度弹窗按实际生效规则实时提示覆盖与叠加约束（切换成员、MCP 或周期仅局部刷新提示，保持搜索状态与焦点）。
- **悬浮保存栏改版与全站页签防抖**：将全站未保存操作栏改为相对主内容区居中的高对比深色悬浮操作条（支持桌面端弹性折行、窄屏贴宽布局与上浮入场动效，场景包详情页头同步展示「未保存」徽标）；锁定根页面滚动条槽位与页头最小高度，统一分栏、分段、胶囊及语言切换的静止/激活字重，将页签脏点改为绝对定位，并为长选项分段控件补充横向滚动与悬停/焦点态修正。

#### 部署与运维

- **执行面与云端工作区镜像内置运行时升级至 `dsh-v0.4.0-rc.2`**：`dsmatrix-web`、`dsmatrix-runner` 与 `dsmatrix-virtual-desktop` 镜像同步更新上游内置运行时至 `dsh-v0.4.0-rc.2`（新建文本文件默认权限调整为受系统 umask 约束的 `0644`，优化侧栏样式重排范围并修复已结束对话分支按钮状态）。

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.10`），配套桌面客户端版本为 `v2.3.0-rc.10`。客户端协议版本保持 `PROTOCOL_VERSION = 19` 不变，无新增数据库迁移（保持至 `Migration 43`）及环境变量、卷权限或数据结构变更；从 `console-v2.3.0-rc.9` 直接滚动升级管理服务端与执行面容器镜像即可。从 `console-v2.3.0-rc.7` 及更早版本原地升级时仍须按 `2.3.0-rc.9` 说明完成非 root UID `10001:10001` 卷属主迁移。

## [2.3.0-rc.9] - 2026-12-29

### 新功能

#### 知识库

- **支持跨空间移动文档与文件夹及目录内即时建夹**：管理控制台知识库详情页新增文档与文件夹跨空间移动能力，目标目录选择器支持目录树筛选、按需加载目标空间目录以及在当前选中目录下直接新建子文件夹；同步支持新建多级目录（以 `/` 分隔）及文件夹原地重命名。

#### 控制台界面

- **侧栏导航结构整合与二级分栏**：将「云端工作区」并入「设备与分发」四分栏视图，将「定时任务」「运行记录」「审批与接管」收拢为「任务与审批」，将「执行节点」「服务账号」收拢为「执行资源」，并将「IM 渠道绑定」升级为「IM 机器人」双视图（机器人通道与群聊绑定），减少顶层导航层级。
- **定时任务常用日程模式与快速新建服务账号**：定时任务编辑弹窗新增「常用日程」与「高级表达式」双模式切换，支持每天、工作日、每周与固定间隔快捷配置、预计触发时间与派单/归档权限实时预览，以及弹窗内就地「快速新建服务账号」并自动选用。
- **执行节点一键接入引导与云端工作区设置弹窗**：执行节点页新增「接入执行节点」引导弹窗并收拢作用域、标签与最大注册次数等高级项；云端工作区页补充设置弹窗，支持停机后切换工作区类型与锁定类型。

#### 部署与运维

- **新增交互式环境初始化脚本（`deploy/init-env.sh`）**：支持按 `--profiles`（`core`、`web`、`browser`、`im`、`runner`、`litellm`）生成最小必要 `.env` 配置、自动探测 Linux `docker.sock` GID、使用 `mktemp` 独占生成高熵随机密钥并校验参数安全性。

### 改进

#### 渠道与网关

- **IM 长连接会话队列与出站投递可靠性增强（`Migration 42`、`Migration 43`）**：新增 `Migration 42` 与 `Migration 43`，为 IM 入站去重记录、会话串行队列重试退避、回复句柄及会话类型提供持久化状态追踪；入站唤醒微信 `waiting_context` 改为仅对当前会话非附件文本消息执行有界冲刷，避免阻塞入站去重锁导致重复派单；租约过期或停止窗口内拒绝误发上游 ACK 与推进游标。

#### 控制台界面

- **统一 IM 机器人接入流程与群聊绑定触发限制展示**：IM 机器人接入弹窗合并飞书/Lark、钉钉与企业微信配置入口并保留高级折叠项状态；群聊绑定列表的「触发白名单」列在配置限定外部发送人时同步展示发送人标识，避免误显示为未限制。
- **知识库名称校验规则与错误提示统一**：文件夹重命名、文档重命名及移动弹窗内新建文件夹统一执行单段名称合法性校验（禁止 `/`、`\`、控制字符、系统保留名及以句点结尾）并展示一致的双语错误提示。

#### 部署与运维

- **修复 Compose 回调地址回退与数据卷权限探测，补齐 Kubernetes 资源与探针配置**：统一 `deploy/docker-compose.yml` 与 `deploy/offline/compose.yaml` 中 `im-gateway` 与离线 `runner` 的默认内部回调地址；`server-data-init` / `runner-data-init` 及 `@dsmatrix/orchestrator` 卷属主迁移改为全量扫描（覆盖隐藏点文件与深层子目录）并将 `/wait` 超时扩展至 65 秒；为 `deploy/k8s/workloads.yaml` 中服务端、编排器与执行器工作负载补齐资源配额与存活探针。

### 错误修复

#### 控制台界面

- **修复知识库移动弹窗空间切换竞态与新建文件夹状态异常**：切换目标知识空间时自动中止未完成的目录加载请求，加载中或失败状态下禁用新建文件夹按钮，防止弹窗关闭或切换空间后异步回调误写目录树或覆盖按钮禁用态；在源空间新建文件夹但取消移动时自动刷新列表。
- **修复定时任务调度编辑状态失同步与快速新建服务账号竞态**：修复常用日程与高级表达式互切时保留提示未清除、空表达式残留及周计划空段解析问题；手动编辑固定间隔或时区时即时同步预设高亮与执行时间说明；弹窗关闭后快速新建服务账号接口返回时不再改写已卸载表单并正确刷新列表，且未提交的快速新建名称纳入离开前未保存提醒。
- **修复 IM 机器人弹窗校验态残留与群绑定码脏状态误判**：切换 IM 接入平台或方式时同步清除各凭据输入框的无效状态标记，群绑定码弹窗按当前目标类型准确判断未保存变更，并统一各视图主按钮数量与「任务与审批」面包屑。

#### 服务端与网关

- **修复 IM 网关连接中止崩溃、粘包丢帧与个人运行列表跨页重复**：修复 `@dsmatrix/im-adapters` 请求已中止时未注册错误监听与未销毁连接导致的进程崩溃风险，修复企业微信建连/断连竞态与 WebSocket 101 粘包处理、微信输入态取消竞态与自定义 CDN 地址误拒；修复 `GET /v1/runs` 跨页重复及非整数游标参数校验；按审批 ID 隔离 VNC 会话 Cookie 并在查看器初始化后清除地址栏 `ticket`。

### 安全加固

- **修复只读 VNC 过滤器协议降级绕过并强化帧校验**：只读 VNC 代理（`!canDecide`）严格限定仅接受 `RFB 003.008\n` 握手与合法 `client-init` 字节，阻断通过 `RFB 003.003` 降级使状态机错位注入键鼠输入的绕过路径；改用有界分片队列消除 WebSocket 缓冲 O(N^2) 拷贝并校验 RSV 与控制帧合法性。
- **强化 IM 端点 SSRF DNS 解析校验与建连 IP 钉扎**：为 `@dsmatrix/im-adapters` 直连 HTTP/HTTPS 与 WebSocket 注入安全 DNS 解析校验与 IP 钉扎，补充 IPv6 `2002::/16` 与 `2001:0000::/32` 拦截，限定钉钉 `sessionWebhook` 为官方域名；Webhook 出站请求禁用 3xx 自动重定向并限制 2 MiB 响应体上限。
- **补齐审批决议 Cookie CSRF 防护、租户 DLP Fail-Closed 与个人微信发送人绑定校验**：为 Cookie 鉴权路径的 `POST /v1/approvals/:id/decision` 增加同源 `Origin` / `Sec-Fetch-Site` 与 `Content-Type: application/json` 校验；租户 DLP 策略加载异常时拒绝外发 IM 消息；个人微信通道强制校验入站 `from_user_id` 与绑定微信号 `ilinkUserId` 一致；`/internal/im/inbound` 缺少 `instanceId` 时默认拒绝；隔离浏览器明文 HTTP 代理在 DNS 与建连后复核会话策略版本。

### 升级兼容性说明

- 本版本为预发布候选版本（`console-v2.3.0-rc.9`），配套桌面客户端版本为 `v2.3.0-rc.9`。协议版本由 `PROTOCOL_VERSION = 18` 升级至 `19`（新增 `DesiredState.remoteApproval` 顶层字段及 `ComposeCapabilities.remoteApproval` 门控），数据库新增 `Migration 42` 与 `Migration 43`（启动自动执行，向后兼容 SQLite 与 PostgreSQL）。请先升级管理服务端、编排器与 IM 网关至 `console-v2.3.0-rc.9`，再升级桌面客户端至 `v2.3.0-rc.9`；连接 `v2.3.0-rc.7` 及更早版本客户端时服务端自动裁剪 `remoteApproval` 字段。
- 服务端与全部执行面容器镜像统一固定非 root 运行用户为 `10001:10001`（原动态系统 UID 在 Alpine 为 `100:101`、Debian `web`/`runner` 为 `999:999`、`virtual-desktop` 为 `997:997`），彻底消除工作区 `web` 与 `virtual_desktop` 原地升降级的 `EACCES` 权限冲突并满足 Kubernetes `runAsNonRoot` 数值 UID 约束。
- 使用官方 `deploy/docker-compose.yml` 或离线 `deploy/offline/compose.yaml` 升级时，新增的零网络最小权限一次性初始化容器 `server-data-init`、`runner-data-init` 会自动将存量 `server-data` 与 `runner-data` 卷属主迁移至 `10001:10001`；存量云端工作区持久卷由 `@dsmatrix/orchestrator` 在首次挂载时自动迁移，无需手工干预。
- 未使用官方 Compose 编排的独立容器部署或既有 Kubernetes PVC 从 `2.3.0-rc.7` 及更早版本原地升级前，需先停止对应旧容器并对持久卷根目录执行一次 `chown -R -P -h 10001:10001 <数据目录>`。

## [2.3.0-rc.7] - 2026-12-29

### 新功能

#### 渠道与网关

- **独立隔离 IM 长连接传输网关（`dsmatrix-im-gateway`）**：新增零第三方运行时依赖的协议驱动包 `@dsmatrix/im-adapters` 与独立常驻网关服务 `@dsmatrix/im-gateway`（默认端口 `8093`、仅挂载 `dsmatrix-im-net` 隔离网络、非 root 只读根文件系统），通过期望态对账（20 秒周期与 `/gateway/wake` 即时唤醒）及数据库单活租约托管多平台长连接，并纳入双架构镜像发布流程。
- **四平台官方协议原生接入**：支持微信 iLink 扫码与长轮询、企业微信智能机器人 WSS 长连接（累计流式回复与主动推送降级）、飞书与 Lark WebSocket 二进制长连接（支持复用身份源应用凭据、`app/registration` 设备流扫码与品牌自动切换、Interactive 卡片原地更新、话题内回复与群列表拉取）及钉钉 Stream 长连接（支持复用身份源、`senderStaffId` 回退 `unionId` 缓存映射、AI Card、`sessionWebhook` 与开放平台主动推送三级投递）。
- **多轮串行队列、持久 Outbox 与全动作短码审批（`Migration 41`）**：新增 `im_channel_accounts`、`im_user_links`、`im_chat_sessions`、`im_session_queue`、`im_bind_codes`、`im_outbound_deliveries` 数据表；将既有 Webhook 与长连接归一至统一入站状态机，在途期间新消息串行入队不阻断云端虚拟桌面升档；出站统一经完整 DLP（内建规则与租户自定义规则）脱敏后写入持久 Outbox 重试，微信 `context_token` 过期转为 `waiting_context` 待续签补发；设备与无头 Runner 审批统一推送原会话并支持 `/approve`、`/reject`、`/answer`、`/resume`、`/cancel` 全动作短码与卡片按钮双轨决策。

#### 控制台界面

- **「IM 渠道绑定」三平台管理与场景包三态策略**：重构控制台「IM 渠道绑定」页，新增飞书/Lark（复用身份源、本地纯 SVG 扫码创建、手工录入）、钉钉 Stream（复用身份源、手工录入与 AI Card 模板 ID）、企业微信 AI Bot 独立接入与编辑弹窗，提供在线 `doctor` 诊断报告弹窗、群绑定码生成、支持 `listGroups` 平台的机器人所在群下拉直选与个人微信账号配额/吊销管理；在场景包「工具与安全」页新增 `ProfileSpec.im` 三项三态策略（个人私聊调度、个人微信扫码绑定、回复正文模式）。

#### 其他

- **部署编排清单**：`deploy/docker-compose.yml` 与 `deploy/offline/compose.yaml` 新增可选 `im` Profile 与 `dsmatrix-im-net` 双节点隔离网络；`deploy/k8s/` 补充 `dsmatrix-im-gateway` 部署（`strategy: Recreate`、资源配额、存活/就绪探针与固定 `DSMATRIX_IM_GATEWAY_INSTANCE_ID`）及 `im-gateway-isolation` `NetworkPolicy`（附内网正向代理与双栈 IPv6 出站规则模板）。

### 安全加固

- **三员隔离与端点防篡改保护**：复用身份源创建的 IM 通道锁定端点配置随身份源只读同步（禁止 `PUT` 覆盖端点），非复用通道修改端点时强制重新提交密钥；入站建号与扫码接口强制校验平台作用域与必填凭据，拒绝创建租户级微信账号；飞书扫码拦截协议相对 URL 劫持。
- **身份解析与群聊门禁防绕过**：飞书与钉钉入站携带 `unionId` 时优先匹配权威 `external_identities` 并刷新 `staff_map`，防止回收复用 `staffId` 造成身份冒用；飞书话题群（`chat_type: 'topic'`）与钉钉缺省 `isInAtList` 统一执行 fail-closed 群聊门禁；群绑定 `service_job` 默认锁定任务固定提示词（`allow_prompt_override = 0`），绑定 `computer_node` 强制要求成员或部门白名单；代理回环绕过收紧为精确 IPv4/IPv6 回环判断，WebSocket 续传帧与飞书 Protobuf 分片均增加实时累计字节上限。

### 改进

- **长连接可靠性与离线自检完善**：飞书与钉钉驱动补齐指数退避重连、心跳/空闲超时 watchdog、Token 失效自动刷新重试与断连资源清理；`AccountReconciler` 增加持久断开条目兜底回收；`/gateway/doctor` 对飞书与钉钉始终执行真实平台权限/事件/回调自检。
- **高密度二维码容量与扫码容错提升**：`@dsmatrix/protocol/qr-matrix` 扩展至 Version 1..20（ECC Level M，单字节容量 666 字节），补齐掩码 Penalty Rule 3 并将默认静区调整至 4 模块。

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.7`），配套桌面客户端版本为 `v2.3.0-rc.7`。协议版本保持 `PROTOCOL_VERSION = 18` 不变，新增增量数据库迁移 **Migration 41**（兼容 PostgreSQL 与 SQLite 可移植子集，存量 `im_channel_bindings` 自动补 `account_id = ''` 并重建唯一索引），无需重建既有数据库。新增可选环境变量 `DSMATRIX_IM_GATEWAY_URL`、`DSMATRIX_IM_GATEWAY_TOKEN`（启用时必填，不少于 32 字节）、`DSMATRIX_IM_GATEWAY_POOL_TAG`、`DSMATRIX_IM_GATEWAY_INSTANCE_ID`、`DSMATRIX_IM_SERVER_CALLBACK_URL`、`DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS`（默认 `100`）与 `DSMATRIX_IM_GATEWAY_IMAGE`。企业部署请先升级管理服务端与控制台镜像完成在线迁移，再按需通过 `--profile im`（Compose）或配套 Secret（`dsmatrix-im-gateway-secrets`、`dsmatrix-browser-pool-secrets`）启用 `dsmatrix-im-gateway` 服务；未配置 `DSMATRIX_IM_GATEWAY_URL` 时原有 `/v1/im/:provider/webhook` 入口保持可用并自动获得完整 DLP、全动作短码与群白名单保护。

## [2.3.0-rc.5] - 2026-12-28

### 新功能

- **客户端项目知识空间自助管理服务端接口（协议 `PROTOCOL_VERSION = 17`）**：新增 `GET /v1/knowledge/org-picker`、`POST /v1/knowledge/spaces`、`PATCH /v1/knowledge/spaces/:spaceId`、`POST /v1/knowledge/spaces/:spaceId/archive` 及 `GET/PUT /v1/knowledge/spaces/:spaceId/members` 接口；`DesiredState.knowledge` 新增受 `ComposeCapabilities.knowledgeSelfService` 门控的 `creationPolicy` 与 `spaces[].description` 字段，仅面向 `PROTOCOL_VERSION >= 17` 客户端下发，运行级令牌保持只读并裁剪相关字段。
- **云端工作区动态升级、类型锁定与云端隔离浏览器（协议 `PROTOCOL_VERSION = 18`，`Migration 40`）**：新增独立云端隔离浏览器服务镜像（`dsmatrix-browser-pool`）与出站防 SSRF/防泄漏代理网关，新增 `DesiredState.workspace` 与 `DesiredState.browserPool` 策略配置；支持管理员在场景包配置默认工作区类型、自动升级至云端虚拟桌面、闲置自动切回时长及云端隔离浏览器开关，并在「云端工作区」页面锁定工作区类型；支持任务执行期间按需原地升级至云端虚拟桌面并自动续跑。

### 改进

- **统一容器、数据卷与 Kubernetes 工作区资源命名规范**：`deploy/docker-compose.yml` 与 `deploy/offline/compose.yaml` 各服务统一配置以 `dsmatrix-` 开头的显式容器名（`dsmatrix-server`、`dsmatrix-postgres`、`dsmatrix-orchestrator`、`dsmatrix-runner`、`dsmatrix-browser-pool`、`dsmatrix-litellm`，支持通过 `DSMATRIX_CONTAINER_PREFIX` 覆写前缀）；Docker 与 Kubernetes 编排器将新工作区容器、数据卷、Pod 与 PVC 命名统一调整为 `dsmatrix-workspace-<id>`、`dsmatrix-workspace-<tenant>-<id>` 与 `dsmatrix-workspace-pvc-<tenant>-<id>`，消除 `dsm-` 缩写与 `ws-ws_` 双重前缀。
- **云端工作区镜像持久化主目录调整**：`dsmatrix-web` 与 `dsmatrix-virtual-desktop` 镜像将非 root 用户 `HOME` 调整至持久卷下的 `/data/workspace/home`，重启或升级工作区类型后保留用户会话与配置。
- **统一控制台、服务端直出页与 IM 通知文案**：管理控制台与服务端直出登录/下载/唤醒/接管页统一采用「云端工作区」「输出文件」「云端隔离浏览器」「限时远程接管」等规范术语，清理底层字段与英文孤立键，为工作区代理与远程接管 HTML 导航错误补充双语提示页，并精简企业 IM 推送通知模板。
- **Docker 编排器工作区启动失败诊断优化**：工作区容器启动异常退出时快速失败并汇总退出码与脱敏日志尾部，辅助定位引导异常。

### 错误修复

- **修复知识空间成员保存误删停用成员权限及 `org-picker` 越权访问问题**：`GET /v1/knowledge/org-picker` 收紧为仅允许具备创建权限或管理活跃项目空间的人员访问，排除仅管理已归档项目空间或部门空间的用户；客户端保存项目空间成员时保留域内已停用用户的既有权限；将空间描述 NUL 字符校验前移至 500 字符截断之前，并对 `allowContributions` 执行严格布尔类型校验。
- **修复 Docker 失败日志截断顺序导致的凭据漏脱敏与半帧二进制泄漏**：改为全量解码多帧日志并保留 64 KiB 上限截断的半帧正文，按“解码、脱敏、剔除控制字符、截取末尾 1200 字符”顺序处理，消除跨边界密钥漏脱敏与原始 8 字节帧头泄漏。

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.5`），配套桌面客户端版本为 `v2.3.0-rc.5`。协议版本由 `PROTOCOL_VERSION = 16` 升级至 `18`，新增增量数据库迁移 **Migration 40**（云端工作区类型锁定、升级续跑关联字段与闲置切回时间戳，兼容 PostgreSQL 与 SQLite 可移植子集），无需重建既有数据库或持久数据卷。连接 `PROTOCOL_VERSION < 17` 存量客户端时，`ComposeCapabilities` 会自动裁剪 `creationPolicy` 与 `spaces[].description`；连接 `PROTOCOL_VERSION < 18` 存量客户端时，自动裁剪 `workspace` 与 `browserPool` 策略字段以保持向下兼容。容器与资源命名规范向下兼容存量环境：编排器继续接受数据库中既有 `dsm-ws-*` 卷名并保留原 Kubernetes `dsm-pvc-*` 绑定，同时在唤醒、停止或清理时自动接管并迁移旧名容器与 Pod（`dsmatrix-ws-*`、`dsm-ws-*`），不影响已有工作区数据；`deploy/docker-compose.yml` 重建容器后会切换为 `dsmatrix-*` 固定容器名并继续复用原有 Compose 数据卷，新增可选镜像 `dsmatrix-browser-pool` 与可选环境变量 `DSMATRIX_BROWSER_POOL_URL`、`DSMATRIX_CONTAINER_PREFIX`（默认 `dsmatrix`）。企业部署请先升级管理服务端、编排器与可选 `dsmatrix-browser-pool` 镜像，再升级桌面客户端至 `v2.3.0-rc.5`。

## [2.3.0-rc.3] - 2026-12-28

### 新功能

#### 场景包与分发

- **自主执行节点、服务账号与定时任务调度**：新增服务账号（`account_kind = 'service'`，绑定活跃自然人责任人）、部门级隔离执行节点池（`runners`、`runner_tokens`）、支持 7 类日程规则的定时任务（`scheduled_jobs`，同时纳管组织级 `managed` 任务与员工端 `personal_synced` 个人同步日程）及运行记录与交付产物管理（`task_runs`、`task_run_events`、`artifact_blobs`、`task_run_artifacts`）。
- **场景包桌面操控三态策略与个人定时任务开关**：场景包详情「工具与安全」页新增 `cua.mode`（禁用 / 需审批 / 启用）分段控件与个人定时任务 `Switch` 开关；多场景包合并按 `disabled > approval-required > enabled` 单调取最严值。

#### 控制台界面

- **新增 7 个自动化与自主执行管理页**：管理控制台迁移至 TypeScript + `esbuild` 编译链路（`tsconfig.console.json`、`apps/console/dist/`），新增「服务账号」「执行节点」「定时任务」「运行记录/详情」「审批与接管」「IM 渠道绑定」与「云端工作区」视图，复用 `@dsmatrix/protocol` 与 `@dsmatrix/security-policy/catalog` 类型。

#### 身份与安全

- **远程审批、限时鉴权 HTML5 noVNC 接管与企业 IM 网关**：新增 `approval_requests` 与 `/v1/approvals/*` 长轮询决策接口；云端虚拟桌面 `awaiting_takeover` 窗口期内开放严格 CSP 的 HTML5 RFB 3.8 noVNC 代理（`/v1/computer-nodes/:id/vnc`）并写入接管连接/断开审计；新增飞书、钉钉、企业微信回调网关（`/v1/im/:provider/webhook`）、`im_channel_bindings` 路由绑定、审批交互卡片回调及基于 `notify_policy`（`'on_failure' | 'always'`）的任务终态异步通知回推。
- **成员侧设备码登录与跨端协同 API**：新增 `/v1/auth/device-code`、`/v1/preferences`、`/v1/sessions/index`、`/v1/computer-nodes`、`/v1/runs`、`/v1/schedules` 及 `/app/:workspaceId/*` 顶层前缀认证反向代理与 WebSocket `upgrade` 隧道（含 `X-DSMatrix-Ticket`、唤醒过渡页与登出实时断流）。

#### 其他

- **双驱动隔离容器编排器与 4 份执行面容器镜像**：新增 `@dsmatrix/orchestrator`（支持 `DSMATRIX_ORCHESTRATOR_DRIVER=docker|kubernetes`，Docker 驱动强制 `enable_icc=false` 网络与 `runc`/`runsc`，Kubernetes 驱动配合 `deploy/k8s/` 清单提供命名空间隔离、最小权限 RBAC、`NetworkPolicy`、`ResourceQuota` 与 PVC 配额），以及 `deploy/Dockerfile.orchestrator`、`deploy/Dockerfile.runner`、`deploy/Dockerfile.web`、`deploy/Dockerfile.virtual-desktop`（固定 `cua-driver-rs-v0.28.0` 源码与 SHA-256 校验）。

### 改进

- **离线编排与多镜像发布流水线**：`deploy/offline/compose.yaml` 补充 `DSMATRIX_VIRTUAL_DESKTOP_IMAGE`、`DSMATRIX_VNC_TAKEOVER_TIMEOUT_SECONDS` 与可选 `--profile runner` 服务；`.github/workflows/release-console.yml` 与 `scripts/smoke-execution-docker.mjs` 扩展构建、容器级冒烟并发布全部 5 个容器镜像（`dsmatrix-server`、`dsmatrix-orchestrator`、`dsmatrix-runner`、`dsmatrix-web`、`dsmatrix-virtual-desktop`）。
- **服务账号与三员分立隔离**：自然人登录、通讯录接管、默认配额预警、全员市场资源与知识空间隐式继承均过滤 `account_kind = 'human'`；代理 MCP 身份头支持 `{{ user.account_kind }}` 与 `{{ user.owner_id }}` 并在保存期阻断服务账号引用 `{{ user.email }}`；责任人离职时自动暂停关联服务账号与定时任务、吊销在途密钥、禁用 IM 绑定并将待审审批单转入管理员公共待审池。
- **Docker 存储配额说明与编排器健康缓存**：明确 Docker `local` 卷驱动下磁盘配额仅用于容量规划并在控制台标注「规划值」，同时支持通过 `DSMATRIX_DOCKER_VOLUME_DRIVER`、`DSMATRIX_DOCKER_VOLUME_SIZE_OPT`、`DSMATRIX_DOCKER_STORAGE_OPT_SIZE` 对接支持硬配额的存储驱动；服务端对编排器 `/healthz` 探测增加 15 秒 TTL 缓存并严格校验 `200` 与 `ok: true`。
- **控制台表单与管理体验细节完善**：定时任务与 IM 绑定编辑保留合法定向设备及离线已绑定设备选项并修正未保存状态比对，审批页在切换选项或输入备注时及时清除 `aria-invalid` 状态，统一双语文案并遵循设计规范令牌。

### 错误修复

- **修复独立 Runner 空闲退出与调度状态机缺陷**：移除 Runner 轮询等待定时器上的 `unref()`，避免空闲常驻节点提前退出；修正延迟单次任务（`after`）首次触发后重复执行的问题；支持无时区偏移本地 ISO 定时表达式按任务时区换算，并在编辑非调度字段时保留既有 `next_run_at`。
- **修复任务权限固化、槽位回收与取消竞态**：组织任务入队时固化权限模式与超时上限并在领取时与最新安全策略取最严值；`schedulerTick` 采用两阶段回收令牌确保凭据与待审审批单先撤销再重新入队；取消 `awaiting_approval` / `awaiting_takeover` 运行时同步释放执行槽位。
- **修复首次 IM 派单至未初始化工作区的绑定竞态**：新增 `task_runs.target_workspace_id` 字段，IM 派单在未绑定设备的工作区上先事务级入队再唤醒容器，重复执行工作区引导返回 `409 workspace_already_bootstrapped`，并在未配置编排器时拒绝创建孤儿队列任务。
- **修复 Kubernetes 编排器就绪检查与 noVNC 画布缩放**：Kubernetes 驱动改用 Pod `readinessProbe` 的 `Ready: True` 条件并在超时时清理新创建的 Pod，`deploy/k8s/network-policy.yaml` 仅对 `dsmatrix-orchestrator` 开放 3080 端口；修复限时 noVNC 接管页在 `1280×720` 视口下的 `<canvas>` 自适应缩放及倒计时结束后的按钮与定时器清理。

### 安全加固

- **运行级双分支鉴权与产物 CAS 隔离**：模型与 MCP 网关按 `proxy_keys.run_id` 执行运行级模型/MCP 白名单硬拦截（含配额 `fallback` 越界阻断与 LiteLLM 虚拟密钥主动吊销）；`/v1/knowledge/*` 对 `kb-dsmatrix-run-` 子前缀令牌执行空间交集围栏；运行产物与审批截图独立存储于 `DSMATRIX_ARTIFACTS_DIR` 并受 1 小时 `last_referenced_at` 宽限期保护；`auditor` 角色禁止发起审批决策、取消任务或接入 noVNC。
- **成员个人任务与企业服务账号任务隐私隔离**：按 `users.account_kind` 严格区分审批与数据可见范围。在职员工个人任务（`human`）的审批单、载荷与截图不再暴露给管理员或计入待审徽标（离职转入公共待审池后仅允许系统管理员执行终止或拒绝，禁止代签批准/恢复/回复）；管理台运行记录与写操作响应（取消运行、禁用个人日程）统一剥离个人 `prompt`、`error_summary`、运行事件与交付产物，产物下载接口 `/v1/artifacts/:id` 仅对所属成员本人开放；跨用户 `dshSessionId` 校验统一返回 `404` 消除存在性探测。
- **编排器环境变量白名单、PVC 归属校验与定向派单约束**：Docker 与 Kubernetes 驱动均对容器环境变量执行默认拒绝白名单校验并拒绝 NUL 字符；Kubernetes 删除 PVC 前强制校验 `dsmatrix.app/workspace-id` 标签一致；组织定时任务在管理端校验定向设备归属并标记跨主体失配状态。

### 升级兼容性说明

本版本为预发布候选版本（`console-v2.3.0-rc.3`），配套桌面客户端版本为 `v2.3.0-rc.3`。协议版本由 `PROTOCOL_VERSION = 13` 升级至 `16`，并新增增量数据库迁移 **Migration 36**（服务账号、部门作用域 `runners`/`runner_tokens`、`scheduled_jobs`、`task_runs`、`kb_run_tokens`、`task_run_events`、`artifact_blobs`、`task_run_artifacts`）、**Migration 37**（`user_preferences`、`web_workspaces`、`session_catalog`）、**Migration 38**（`approval_requests`、`im_channel_bindings` 与 `im_webhook_dedup` 等 Phase 3 表结构）与 **Migration 39**（`task_runs.target_workspace_id` 及对应索引），兼容 PostgreSQL 与 SQLite 可移植子集。服务端新增可选环境变量 `DSMATRIX_ARTIFACTS_DIR`（默认 `/data/artifact-blobs`）、`DSMATRIX_RUN_RETENTION_DAYS`（默认 `90`）、`DSMATRIX_ORCHESTRATOR_*`、`DSMATRIX_DOCKER_VOLUME_DRIVER`、`DSMATRIX_DOCKER_VOLUME_SIZE_OPT`、`DSMATRIX_DOCKER_STORAGE_OPT_SIZE`、`DSMATRIX_K8S_*` 与 `FEISHU_*`/`DINGTALK_*`/`WECOM_*` Webhook 凭据。企业部署请先升级管理服务端并完成增量迁移，再按需部署编排器与执行面镜像及升级桌面客户端至 `v2.3.0-rc.3`；连接 `PROTOCOL_VERSION < 16` 的存量桌面客户端时，`resolveComposeCapabilities` 会自动裁剪 `telemetry`、`preferences` 与 `cua.mode` 字段以保持向下兼容。

## [2.2.0] - 2026-12-27

### 新功能

- **企业知识库增量变更接口与双引擎可移植全文检索**：新增分页增量接口 `GET /v1/knowledge/spaces/:spaceId/changes` 与受实时 ACL 裁剪的跨空间检索接口 `GET /v1/knowledge/search`；文档上传、回滚及投稿审核入库时在数据库事务外自动提取 UTF-8 文本/代码及 `.docx`、`.xlsx`、`.pptx` 正文，在 PostgreSQL 下通过 `to_tsvector('simple', ...)` + GIN 索引检索，在 SQLite 下通过 FTS5 `unicode61` 检索并辅以中英子串匹配，支持跨全部已授权空间（含未订阅本地同步的 `optional` 空间）检索与按需下载。
- **企业外部 RAG MCP 预设模板**：管理控制台 MCP 库新增内置 RAGFlow 与 Dify Knowledge 预设，默认在内置托管网关模式下开启服务端代理并预填防篡改员工身份头（`X-DSMatrix-User-Id`、`X-DSMatrix-User-Email`、`X-DSMatrix-Department`）。
- **模型网关 `/llm/v1/responses` 流式观测**：扩展内置托管模型网关对 `/llm/v1/responses` SSE 响应流与分桶工具调用参数的实时 DLP 观测，并在管理控制台「安全防护 → 云端防泄漏」补充对应观测开关。

### 改进

- **管理控制台持久化外壳局部路由**：控制台顶栏与左侧导航栏在首次挂载后保持常驻，路由切换仅更新激活项样式、面包屑与主内容区，导航徽标计数改为后台静默差分刷新，消除切页整屏闪烁并保留侧边导航滚动位置。
- **多实例 PostgreSQL 高可用状态一致性增强**：引入跨副本分布式领主锁（`pg_try_advisory_lock` 与数据库迁移阻塞咨询锁），防止多实例并发执行数据库迁移、定时通讯录同步与留存清理任务；在线修改身份源配置时通过 `pg_notify('identity')` 实时广播各实例重载并清空 OIDC 元数据与 JWKS 缓存；`compose`、`metering` 与 `market` 内存缓存代数绑定至 `store.cacheVersion()` 并在配额与上游变更时即时失效；共享卷 `.tmp-*` 残留文件改由留存清理任务按 1 小时宽限周期清理，避免多实例滚动启动误删在途上传临时文件。
- **四平台自定义 Agent 运行时包分发**：协议 `PROTOCOL_VERSION = 13` 扩展自定义运行时包支持平台至 `win-x64`、`mac-arm64`、`mac-x64`、`linux-x64`，管理控制台运行时包上传与展示同步适配四平台。
- **多场景包更新策略严格合并与审计链分批校验**：同时命中多个场景包时，`updates.force` 改为取逻辑或、`updates.minVersion` 按语义版本取较高者；审计日志哈希链校验改为分批游标读取并衔接 `audit_checkpoints`；服务端容器 `HEALTHCHECK` 改为读取 `${PORT:-8080}`。

### 安全加固

- **模型网关入站二进制附件与 MCP 代理响应硬 DLP**：按 MIME 类型分流检测 data URI 二进制附件及 `/llm/v1/responses` `input_file`、`input_audio` 载荷，消除纯文本敏感词对 Base64 二进制块的误报与漏检；为 MCP 代理网关补齐 JSON 响应与 POST/GET SSE 流式事件的硬 DLP 拦截，并在强制模式下对非白名单媒体类型执行 fail-closed 拦截（记录实际拦截 HTTP 状态码至 `mcp_requests`）。
- **跨实例防爆破锁定、设备证明防重放与密码校验限流**：密码登录失败计数与锁定状态改用数据库原子条件更新，消除多实例并发绕过风险；新增数据库表 `used_device_proofs` 作为设备请求证明 5 分钟时间窗的二级防重放校验并纳入周期清理；设备证明签名严格校验标准 Base64 编码与 64 字节 Ed25519 签名长度；`scrypt` 密码哈希增加并发槽上限（8）防止高并发 CPU 耗尽。
- **管理边界与外部输入校验加固**：三员分立 `secadmin` 角色不再下发企业知识库空间配置；OIDC 发现文档增加端点 URL 合法性校验；托管插件市场上传的 SVG 图标接入安全清洗校验；协议层与安全策略引擎补齐 ReDoS 交错量词回溯检测及单调收紧合并规则。

### 升级兼容性说明

本版本协议版本由 `PROTOCOL_VERSION = 12` 升级至 `13`，新增增量数据库迁移 **Migration 34**（`used_device_proofs` 设备证明防重放表）与 **Migration 35**（`kb_spaces.min_incremental_revision`、`kb_documents`/`kb_folders` 增量修订列 `change_revision`、`kb_folders.deleted_at` 与 `kb_document_search` 全文检索索引表，兼容 PostgreSQL GIN 与 SQLite FTS5）。启动迁移阶段仅回填既有文档元数据索引，正文全文索引由留存任务在启动后及每小时后台分批提取补齐（每批 50 篇）；PostgreSQL 多实例部署须确保数据库连接支持会话级咨询锁与 `LISTEN/NOTIFY`（若使用 PgBouncer 须避免事务池模式）。企业部署请按标准顺序先升级管理服务端至 `console-v2.2.0`，再升级桌面客户端至 `v2.2.0`；存量 `v2.1.3` 及更早桌面客户端连接本版本服务端时，服务端将通过 `ComposeCapabilities` 自动裁剪 `mac-x64` 与 `linux-x64` 运行时包字段（并对协议 `< 8` 的旧端裁剪 `cua` 字段）且保留 `/v1/knowledge/spaces/:spaceId/manifest` 全量接口向下兼容。

## [2.1.3] - 2026-12-26

### 改进

- **管理控制台与服务端页面无障碍与移动端体验优化**：加深浅色链接色与表单/描边控件边界对比度至 WCAG AA 标准；为服务端直出登录与改密页补齐常驻字段标签并居中移动端切换项；统一优化 767px 窄屏触控高度、16px 输入字号及宽数据表水平滚动边缘提示；将概览页首次引导主操作「使用场景模板」提升至页头右上角，并将提示条与初始化向导边框统一为 1px 状态描边。
- **服务端停机与多实例缓存一致性加固**：PostgreSQL 多实例部署下收到修订通知时联动失效本地租户与安全策略缓存，避免备实例长期持有旧策略；服务优雅停机调整为先关闭 HTTP 监听并等待在途请求与身份变更任务完成后再停止目录同步，并对重复 `SIGINT`/`SIGTERM` 停机信号做防重入保护。

### 错误修复

- **修复管理控制台交互状态机缺陷**：为首屏 `/admin/api/me` 非 401 启动异常提供错误提示与刷新重试页面，避免永久停留在加载动画；防止未保存表单关闭或离开路由时重复叠开确认弹窗；修复插件市场输入主镜像源首字符立即失焦及「再加载 20 个」双击重复拉取；修复品牌白标连续选图或恢复默认时的异步覆盖竞态，以及知识空间取消选择上传文件后目标目录残留。
- **修复服务端登录流、OIDC 测试与封禁插件清理遗留问题**：切换至密码登录时同步清理同一登录流记录上残留的 OIDC/IdP 状态列；吊销会话保留首次吊销原因不被重复调用覆盖；OIDC 连通性测试同步重置 JWKS 缓存以即时感知 `jwks_uri` 变更；封禁托管插件时同步清理已上传的托管安装包数据避免孤儿记录残留。

### 升级兼容性说明

本版本保持协议版本 `PROTOCOL_VERSION = 12`，无新增数据库迁移，升级不改动既有数据卷。存量 `v2.1.0` 及更早桌面客户端可继续正常连接；桌面客户端同步发布 `v2.1.3`，本版本未改动两端协议，两端可按任意顺序升级。

## [2.1.2] - 2026-12-25

### 新功能

- **跨资产场景包关联弹窗**：Skill 库、MCP 库与模型与网关页面支持直接打开「关联场景包」弹窗，一次性勾选或取消多个活跃场景包的关联配置；提交时携带 `baseVersion` 防止并发覆盖，解除默认模型关联时同步清理失效默认模型字段。
- **外观模式切换与移动端抽屉导航**：控制台顶栏新增浅色、深色与跟随系统三种外观模式切换并持久化保存；窄屏设备支持侧滑抽屉导航并优化工具栏与卡片响应式布局。

### 改进

- **管理控制台信息架构收敛**：左侧导航重组为概览、工作区、组织与终端、安全与合规、系统五个分组；能力中心整合 Skill 库、MCP 库与插件市场三栏页签；设备与分发整合已接入设备、员工接入与客户端/运行时包视图（原系统设置中的托管 Agent 运行时包迁入「客户端与运行时」）；安全防护拆分为概览与命中、云端防泄漏、客户端规则与访问与治理四页签；成员详情页新增「安全策略」页签，场景包详情页顶部新增版本、覆盖范围、设备同步与安全级别摘要条，场景模板页支持关键词搜索与分类筛选。
- **插件来源与镜像设置抽屉整合**：插件市场将插件来源与 npm 镜像源设置整合至侧边抽屉，独立跟踪未保存草稿并在修改后实时刷新数据，保留 `#/market/sources` 与 `#/market/settings` 路由访问。
- **服务端登录页品牌展示与术语统一**：服务端客户端登录页与强制改密页接入企业自定义品牌名称与 Logo；统一控制台与服务端直出页面的中英文业务术语。

### 升级兼容性说明

本版本保持协议版本 `PROTOCOL_VERSION = 12`，无新增数据库迁移，升级不改动既有数据卷。存量 `v2.1.0` 及更早桌面客户端可继续正常连接；桌面客户端同步发布 `v2.1.2`，本版本未改动两端协议，两端可按任意顺序升级。

## [2.1.1] - 2026-12-25

### 改进

- **管理控制台知识空间类型筛选与只读展示**：管理控制台「知识库」空间列表新增按空间类型（全部 / 部门空间 / 项目空间）筛选控件，空间「设置」页补充只读「空间类型」字段并标注创建后不可更改。
- **开源许可证与镜像元信息更新**：自本版本起采用 DSMatrix 开源许可证（基于 Apache-2.0 附加商业条款，详见仓库 `LICENSE` 与 `LICENSE.zh.md`），单一组织在保留 DSMatrix 品牌与 Logo 的前提下可免费内部私有化部署且不限人数，白标替换、多租户或 OEM 转售及商业模块须另行获取商业授权，既有已发布版本的授权不受影响；同步更新控制台关于弹窗、下载门户页脚以及服务端容器镜像的许可标签与内置许可证文件。

### 升级兼容性说明

本版本保持协议版本 `PROTOCOL_VERSION = 12`，无新增数据库迁移，升级不改动既有数据卷。存量 `v2.1.0` 及更早桌面客户端可继续正常连接；桌面客户端同步发布 `v2.1.1`，本版本未改动两端协议，两端可按任意顺序升级。

## [2.1.0] - 2026-12-24

### 新功能

#### 身份与安全

- **服务端网关硬 DLP（模型网关与远程 MCP 代理）**：在内置直连网关 `/llm/v1/*`（`chat/completions`、`responses`、`completions`、`embeddings`）与远程 MCP 代理 `/mcp/:id` 入站链路实现实时敏感信息检测、加盐 HMAC 脱敏占位符（`[REDACTED:<ruleId>:<hmac8>]`）与请求阻断；支持 13 条高置信内置凭据规则、1 条低置信启发式规则（仅审计）、公开示例排除与企业自定义正则规则（保存前执行 ReDoS 与误报冒烟校验）；阻断模式下对历史对话中的既有敏感内容自动就地脱敏放行，对并行工具返回块与 MCP 批量请求（Batch）执行整批阻断，审计模式支持 60 秒聚合去重；新增租户独立加密存储的脱敏指纹 HMAC 密钥及在线轮换接口，并支持通过 `DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS=1` 应急降级为仅审计模式。
- **管理控制台「安全护栏」专页（`#/security`）**：新增独立安全治理页面与三员分立权限约束（仅安全保密管理员 `secadmin` 与传统 `admin` 可修改策略与轮换 HMAC 密钥，系统管理员 `sysadmin` 与安全审计员 `auditor` 只读查看，审计员可查看统计）；提供近 7 天网关防泄漏脱敏聚合命中统计、一键添加忽略模式、网关硬 DLP 配置与部门/成员分级覆盖、实时样本模拟测试器（不写审计）、租户默认端侧护栏基线（含安全档位联动预设、端侧本地 DLP 开关与动作、MITRE ATT&CK 命令分类、可选 `wsl`/`osascript` 强化、`web_fetch` 出站域名/明文 HTTP 策略、非托管 MCP 开关与运行时锁定）及成员最终生效策略排查器。

#### 知识库

- **部门空间与项目空间双模型隔离**：新建知识空间支持选择不可变更的「部门空间」或「项目空间」类型；项目空间严格仅支持显式成员池授权（拒绝全员与部门动态规则，返回 `400 kb_project_space_user_only`）且禁止被场景包引用（返回 `400 kb_project_space_profile_forbidden`，场景包知识库选择器自动过滤项目空间）。
- **文件夹管理与分享人授权下放客户端**：新增显式目录表 `kb_folders` 及客户端文件夹创建、重命名、删除（含非空保护与递归删除）、空间成员查询与文件夹分享人配置接口；指定文件夹分享人时强校验目标用户属于当前空间有效成员池（非空间成员返回 `403 kb_target_not_space_member`）。管理控制台移除目录与文档级权限编辑入口（非空 `pathPrefix` 写请求返回 `400 kb_folder_perms_client_managed`），在空间权限页提供「文件夹分享人授权（只读）」表格供查账核对；后台移出空间成员时自动级联吊销其残留的文件夹分享人记录。
- **投稿预览、下载与本人撤回接口**：新增客户端知识库投稿预览（`GET /v1/knowledge/submissions/:id/preview`）、下载（`GET /v1/knowledge/submissions/:id/download`）与本人撤回（`DELETE /v1/knowledge/submissions/:id`）接口，控制台投稿审核弹窗同步新增「预览内容」与「下载原文件」操作；新增员工本人撤回待审核 Skill 投稿接口（`DELETE /v1/skills/submissions/:id`）。

#### 场景包与分发

- **场景包能力域治理与安全档位集成**：场景包「工具权限」页升级为 7 大能力域整组禁用（`tools.denyCapabilities`）、5 组快捷模板（禁用命令行与代码执行时显式提示对离线 Python 办公技能的影响）、租户安全档位引用（`securityProfile`：`relaxed`/`standard`/`strict`，多场景包叠加取最严档位与工具禁用并集）以及动态 MCP 工具名（`mcp__<server>__<tool>`，支持最长 128 字符）校验。

### 改进

- **统一服务端页面鲸鱼 3×3 点阵品牌图标层次**：将服务端直出的登录与提示页面默认品牌图标由统一实心点阵调整为斜对角三档透明度（`0.38` / `0.72` / `1`），与管理控制台 `logo.svg` 及桌面端应用图标保持一致。
- **审计日志扩展安全护栏与网关防泄漏分类**：新增 13 项高风险安全审计动作（涵盖 `gateway.dlp.*`、`security.policy.*`、`client.security.blocked`/`redacted`/`detected`/`prompted`/`queue_dropped`），在控制台「审计日志」中提供对应筛选分组，并在 `/v1/audit` 入口对端侧上报明细字段执行严格标量白名单校验。

### 错误修复

- **修复插件市场「从来源挑选插件」弹窗列表空白（#52）**：在控制台 `openDialog()` 中引入挂载完成后的 `onMount` 回调并将 `browseDialog()` 首屏查询移至挂载后执行，修复因在弹窗挂载进 DOM 前触发 `list.isConnected` 检查导致首屏请求被静默跳过、弹窗长期空白的问题。

### 安全加固

- **数据库迁移 Migration 32、33 与协议 v12 能力协商**：新增增量数据库迁移 **Migration 32**（创建 `tenant_security_policies` 策略表并追加 `audit_events_action_at` 复合索引）与 **Migration 33**（为 `kb_spaces` 新增 `space_type` 列并创建 `kb_folders` 显式目录表，兼容 SQLite 与 PostgreSQL）；协议版本升级至 `PROTOCOL_VERSION = 12`，通过 `ComposeCapabilities` 自动向旧版桌面客户端裁剪新增安全字段、非传统工具名及 `spaceType`/`isManager` 字段，避免旧端校验失败。

### 升级兼容性说明

本版本将协议版本由 `PROTOCOL_VERSION = 10` 升级至 `12`，新增增量数据库迁移 **Migration 32**（`tenant_security_policies` 表与 `audit_events_action_at` 索引）与 **Migration 33**（`kb_spaces.space_type` 列默认填充 `'department'`，并新建 `kb_folders` 表，兼容 SQLite 与 PostgreSQL，启动时自动执行，不改动既有数据卷）。存量 `v2.0.10` 及更早桌面客户端可继续正常连接（服务端自动按协议能力裁剪 `security`、`mcpPolicy`、非传统工具名及 `spaceType`/`isManager`）；服务端网关硬 DLP 对所有经由内置直连网关的存量与新版客户端立即生效，端侧统一安全护栏、PTC/权限锁定、非托管 MCP 禁止、客户端文件夹治理与分享人授权以及投稿预览与撤回能力需同步升级桌面客户端至 `v2.1.0` 及以上版本（建议先升级管理服务端，再升级桌面客户端）。新增可选环境变量 `DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS`（默认关闭，设为 `1` 时将网关 DLP 临时降级为仅审计模式并记录高风险审计事件）。

感谢 @mmmrt 反馈并定位插件市场挑选弹窗 DOM 挂载时序问题（#52）。

## [2.0.10] - 2026-12-23

### 改进

- **细粒度设备签名与会话状态错误码**：服务端在验证设备签名有效后再区分时钟偏差返回 `401 clock_skew`（附带 `serverTime`）与 `401 invalid_device_proof`，并将设备会话错配、密码重置、邮箱变更、刷新令牌复用与账号停用分别映射为 `session_device_mismatch`、`password_reset`、`email_changed`、`refresh_reused` 与 `403 user_disabled`；重置密码或变更邮箱撤销会话时保留离线已吊销设备的 `device_revoked` 原因。
- **控制台弹窗与抽屉加宽**：全面调宽管理控制台弹窗与抽屉尺寸（标准弹窗增至 `740px`、宽弹窗增至 `1080px`、紧凑弹窗增至 `520px`、普通抽屉增至 `680px`、宽抽屉修复优先级并增至 `980px`），同步放宽多文件编辑左侧目录栏与 Skill 审核代码预览区高度，提升大屏信息展示密度。
- **控制台多标签页会话同步**：在任一管理控制台标签页退出登录、修改自身密码或收到 `401` 会话失效响应时，通过浏览器存储事件联动其他已打开标签页清理界面状态并跳转登录页。

### 安全加固

- **网关密钥强制校验活跃客户端会话**：即使关闭静默超时开关，模型网关与 MCP 代理在鉴权单设备 `sk-dsmatrix-*` 密钥时仍强制校验关联客户端会话处于活跃状态，已吊销会话立即拒绝并返回 `401 session_expired`（静默超时仍返回 `session_idle_expired`）。
- **刷新令牌复用联动吊销与唤醒**：检测到已轮换刷新令牌被重复使用时，立即撤销对应设备的模型网关密钥、知识库设备令牌与 Skill 设备令牌并主动唤醒长轮询监听。

### 错误修复

- **修复超额上传 `413` 响应触发连接重置**：服务端在返回 `413` 错误前于有界上限（`2 MB` / `500 ms`）内排空在途请求体，超限时再设置 `Connection: close` 并在响应完成后断开连接，避免在 Windows 等环境下因立即销毁未读套接字引发客户端收到 `ECONNRESET` 而丢失 `413` JSON 错误详情。
- **修复 Skill 投稿审核与批量导入界面字面 `null`/`false` 渲染**：过滤文件切换标题栏、批量导入摘要区与工具栏中 `replaceChildren` 的空值项，消除非脚本文件标题旁显示 `null` 或无忽略文件、无非 Skill 子目录、无新增/冲突项时显示 `false` 的缺陷。
- **修复控制台文件导出与下载的 `401` 异常处理**：审计日志、用量报表、知识库文档、企业加入配置、企业 CA 与客户端安装包下载统一接入 `401` 鉴权跳转与防重复点击保护，避免会话过期后直接导航至原始 JSON 错误页或重复弹出错误提示。

### 升级兼容性说明

本版本保持协议版本 `PROTOCOL_VERSION = 10`，无新增数据库迁移。`v2.0.9` 及更早桌面客户端可继续正常连接，收到新增细分 `401` 错误码时仍按通用重新登录流程处理（旧版桌面端在时钟偏差超过 5 分钟时仍会触发重新登录）；升级桌面客户端至 `v2.0.10` 及以上版本后可启用时钟偏差一键重试与细分原因提示，建议先升级管理服务端再升级桌面客户端。

## [2.0.9] - 2026-12-23

升级兼容性说明：本版本将协议版本由 `PROTOCOL_VERSION = 9` 升级至 `10`（通过 `ComposeCapabilities.skillBlobs` 能力门控向下兼容，连接 `v2.0.0`–`v2.0.8` 桌面客户端时自动回退下发内联 Skill 内容，无需同步强制升级存量客户端），新增增量数据库迁移 **Migration 30**（`market_skills` 内容哈希与文件名列、`kb_documents` 复合索引、`gateway_usage.cost_micros` 列及 `user_attributes` 索引表）与 **Migration 31**（`tenants` 下载门户开关与并发/限速覆写列；兼容 SQLite 与 PostgreSQL，升级不改动既有数据卷，启动时自动执行）。启用内容寻址 Skill 包分发时，须先升级管理服务端至 `console-v2.0.9`，再升级桌面客户端至 `v2.0.9` 及以上版本。服务端新增下载流控与高并发保护可选环境变量（均设安全默认值，不修改既有 `docker-compose.yml` 即可生效）。

### 新功能

- **客户端下载门户与下载流控**：新增数据库迁移 **Migration 31**（向 `tenants` 表追加下载门户开关、接入指引开关及并发/限速覆写字段，兼容 SQLite 与 PostgreSQL，不改动客户端协议版本）；控制台「设备与接入 → 客户端更新」新增默认关闭的「客户端下载门户」配置面板，开启后员工可免登录访问 `/download`（双栏分屏样式、按系统识别推荐、展示各平台矢量 Logo 与可折叠 SHA-256 校验值、一键复制加入地址与中英切换）及稳定平台别名 `/download/latest/:platform`；「员工接入」通知模板在门户已开启且存在发布版本时自动填入内网门户地址。
- **安装包断点续传、隔离与动态限速**：`/v1/client-updates/files/:sha256/:filename` 新增 HTTP `Range` 断点续传（`206` / `416`）、并发上限保护（`503` + `Retry-After`）与单连接/总带宽令牌桶限速，限流策略支持控制台实时热调整并同步作用于下载门户与应用内自动更新（默认环境变量 `DSMATRIX_CLIENT_DOWNLOAD_MAX_CONCURRENT=16`、`DSMATRIX_CLIENT_DOWNLOAD_RATE_LIMIT_MBPS=0`、`DSMATRIX_CLIENT_DOWNLOAD_TOTAL_RATE_LIMIT_MBPS=0`）；免登录下载仅开放当前 `published` 版本资产，草稿与历史归档包改为通过管理员鉴权端点 `/admin/api/client-updates/releases/:version/assets/:platform/download` 下载。
- **协议 v10 内容寻址 Skill 包分发**：新增数据库迁移 **Migration 30**（`market_skills` 表追加 `files_sha256`、`file_names` 列，同步追加 `kb_documents` 索引、`gateway_usage.cost_micros` 与 `user_attributes` 属性索引表）；面向协议 v10 客户端下发 Skill 内容摘要并经按需鉴权端点分发完整文件包，同时对齐 6 MB UTF-8 Skill 大小上限。
- **MCP 弹窗内嵌 JSON 导入**：新建 MCP 服务弹窗内置 `mcpServers` JSON 粘贴导入区，兼容 Claude Desktop / Cursor 格式及代码块围栏、支持多服务切换预览、一键批量导入、`streamable_http` 别名识别、不支持传输方式（如旧版 SSE）告警与未完整导入字段提示，并统一场景包与 MCP 库错误文案。

### 改进

- **大规模部署分页、内存缓冲与监听并发保护**：服务端扩展列表分页与流式审计导出、属性查询索引化、增量模型网关与 MCP 分块缓冲预算、长轮询监听并发上限（新增可选环境变量 `DSMATRIX_GATEWAY_MAX_TOTAL_CONCURRENT`、`DSMATRIX_GATEWAY_MAX_TOTAL_BUFFER_MB`、`DSMATRIX_MCP_MAX_SSE_TOTAL`、`DSMATRIX_WATCH_MAX_CONCURRENT`、`DSMATRIX_WATCH_POLL_INTERVAL_MS`）以及支持回滚保护的知识库 Blob GC；控制台同步补充列表分页与输入长度护栏。
- **控制台界面基元统一**：全控制台对齐统一设计令牌与 `0.5px` 描边规范，引入标准 `Switch` 开关、设置行、卡片复选框、`Pill` 筛选芯片、骨架屏、顶部居中深色 `Toast`、半透明菜单浮层与全局自定义 `Tooltip`，并同步服务端直出页面与宿主令牌样式。

### 错误修复

- **设备令牌提前轮换与监听唤醒**：知识库与 Skill 设备令牌改为到期前 24 小时提前轮换，并在设备密钥或设备令牌临期以及 `expires_at` 为空时主动唤醒 `/v1/watch`，避免设备端出现凭据失效窗口。

## [2.0.8] - 2026-12-22

升级兼容性说明：本版本保持协议版本 `PROTOCOL_VERSION = 9`，新增增量数据库迁移 **Migration 28**（`skill_device_tokens` 表）与 **Migration 29**（18 项常用查询索引，迁移事务内自动关闭单语句超时限制；兼容 SQLite 与 PostgreSQL，升级不改动既有数据卷，启动时自动执行）。既有 `v2.0.0`–`v2.0.6` 桌面客户端可继续正常连接；启用脚本型 Skill 多文件投稿（2 MB / 200 文件）与 `/company-skill` 对话内投稿时，须先升级管理服务端至 `console-v2.0.8`，再升级桌面客户端至 `v2.0.8` 及以上版本。PostgreSQL 连接池新增环境变量 `DSMATRIX_DB_STATEMENT_TIMEOUT_MS`（默认 `60000` 毫秒，设为 `0` 关闭），无需修改既有 `docker-compose.yml` 即可按默认值生效。

### 新功能

- **脚本型 Skill 投稿令牌与校验加固**：新增数据库迁移 **Migration 28**（`skill_device_tokens` 表，兼容 SQLite 与 PostgreSQL），经现有 `DesiredState.credentials` 下发最小权限设备令牌 `DSMATRIX_SKILL_TOKEN`（仅限访问 `GET /v1/skills`、`GET/POST /v1/skills/submissions`，保持 `PROTOCOL_VERSION = 9`）；投稿接口请求体上限提升至 3 MB（对齐协议 2 MB 文本 / 200 文件上限），并增加敏感文件与硬编码密钥兜底阻断校验。
- **控制台多文件脚本审稿视图**：员工投稿审稿弹窗升级为多文件树与只读源码预览器，突出标记脚本文件并展示语言与静态风险特征（网络请求、子进程、环境变量读取、文件写入），同名覆盖时显示文件级变更统计，并支持一键下载 `.zip` 压缩包供离线安全审计。

### 改进

- **数据库索引与连接池语句超时保护**：新增数据库迁移 **Migration 29**（补充令牌、会话、审计、权限与设备状态 18 项常用查询索引，启动迁移事务内自动关闭单语句超时限制）；PostgreSQL 连接池新增环境变量 `DSMATRIX_DB_STATEMENT_TIMEOUT_MS`（默认 `60000` 毫秒，设为 `0` 关闭）以防止慢查询占满连接池，SQLite 行为不变。
- **服务端流式处理、队列上限与并发去重加固**：插件 `.tgz` 解包、HTTP 上传与知识库大文件上传改为有界缓冲流式处理；审计写入队列增加容量上限并将审计链校验改为分页执行；期望状态编排与监听唤醒合并去重，防止定时留存清理任务并发重叠执行。
- **控制台请求超时取消与页面渲染优化**：管理接口请求统一加入超时与路由切换中止控制，缓存场景包解析器与日期/数字格式化实例，切换路由时自动清理浮动层，消除成员、用量、审计与知识库页面的冗余数据拉取。

## [2.0.7] - 2026-12-21

升级兼容性说明：本版本保持协议版本 `PROTOCOL_VERSION = 9` 与既有 `enrollment.json` / `DesiredState` 结构不变，新增增量数据库迁移 **Migration 27**（向 `kb_spaces`、`users`、`tenants` 追加 6 个含安全默认值的列，兼容 SQLite 与 PostgreSQL；升级不改动既有数据卷，启动时自动执行）。既有 `v2.0.0`–`v2.0.5` 客户端可继续正常连接并解析更新清单；内网 HTTP 签名更新、应用内企业 CA 信任与单文件维护权限上传需搭配桌面客户端 `v2.0.6` 及以上版本使用（须先升级服务端，再升级客户端）。若跳过 `console-v2.0.6` 从 `console-v2.0.5` 直接升级，PostgreSQL 容器镜像已将 `DSMATRIX_KNOWLEDGE_DIR` 默认指向 `/data/knowledge-blobs`，原有容器若曾将知识库文件写入相对路径 `./data/knowledge-blobs`，升级前须先迁移目录或显式保持原环境变量。未启用三员分立且未配置知识库空间管理员（`manage`）权限时可直接回滚至 `console-v2.0.6`；若已启用上述能力，回滚前须先在数据库中将 `sysadmin` / `secadmin` 还原为 `admin` 并清理 `kb_permissions` 中的 `manage` 记录。

### 新功能

#### 知识库

- **单空间配额与自动过期留存策略**：支持为知识空间配置独立存储配额（`quota_bytes`，上传阶段按并发预占计算）与文档自动过期天数（`retention_days`，范围 1–3650，`NULL` 或 `0` 保持永久保留）；后台清理任务按更新时间软删除过期文档、同步删除精确路径权限并写入 `kb.document.expired` 审计。
- **单文件级 ACL 与委派空间管理**：知识库权限规则支持精确至单文件级 `path_prefix`，文档移动、重命名或删除时联动维护对应权限记录；新增空间管理员（`manage`）委派权限与成员自助创建知识空间开关（`can_create_kb_space`）、每人创建上限（`kb_max_spaces_per_creator`，默认 `10`）及跨部门授权控制开关（`kb_space_manager_cross_dept`，默认关闭），受委派成员可登录仅展示「知识库」模块的受限控制台。
- **外挂盘 / NAS 存储卷余量监控**：服务端通过 `statfs` 读取 `DSMATRIX_KNOWLEDGE_DIR` 所在挂载卷容量并在控制台展示，可用空间低于 10% 或 1 GB 时提示告警。

#### 身份与安全

- **可选三员分立治理模式**：新增组织级开关 `three_admin_mode`（默认关闭，沿用既有单管理员模式），支持将管理员职责拆分为系统管理员（`sysadmin`）、安全保密管理员（`secadmin`）与安全审计员（`auditor`）；开启前校验无残留活跃 `admin` 且三类角色各至少 1 名活跃成员；通讯录同步防误删校验适配三类角色；应急命令扩展为 `recover-admin <成员ID> [admin|sysadmin|secadmin]`（三员分立模式下默认恢复 `sysadmin`）。

#### 场景包与分发

- **更新清单 Ed25519 签名与企业 CA 下发接口**：`GET /v1/client-updates/dsmatrix-latest.json` 自动附带 `server`、`organizationId`、`revision`、`issuedAt` 与组织 Ed25519 `signature` 字段（兼容旧端忽略未知字段）；新增环境变量 `DSMATRIX_TLS_CA_FILE`（启动时校验 PEM 格式、证书数量上限 16、大小上限 256 KiB、当前有效期及 CA 或自签名属性，校验失败终止启动）、签名 CA 分发端点 `GET /v1/tls-ca` 及管理员下载接口 `GET /admin/api/tls-ca.pem`，并扩展 `GET /admin/api/join-address` 与 `GET /admin/api/client-updates` 的传输状态元数据。

### 改进

#### 网关与模型

- **流式网关计量口径与 MCP 代理超时背压加固**：内置模型网关将已产生输出的中断（`stream_interrupted`）和上游超时（`upstream_timeout`）流式请求计入 Token 与费用配额统计，上游 SSE 缺少 `usage` 字段时按流式输出字节估算 Token（升级后配额与费用汇总可能较 `console-v2.0.6` 偏高）；MCP 代理网关补齐流式空闲超时、背压 `drain` 等待与迭代器清理。

#### 知识库

- **临时文件与孤儿 Blob 清理收敛**：上传中断残留临时文件（`.tmp-*`）的孤儿清理宽限期由 24 小时调整为 1 小时（与 Blob GC 宽限期对齐）；Blob 与磁盘孤儿文件 GC 改为单条事务复核后删除，消除并发上传与清理竞态。

#### 控制台界面

- **治理、知识库与内网传输提示完善**：「客户端更新」页在内网 HTTP 托管源下提示 `v2.0.6+` 签名更新支持、存量 `<= v2.0.5` 客户端台数及过渡方案；「员工接入」页在配置 `DSMATRIX_TLS_CA_FILE` 时展示自助加入免导系统 CA 说明并提供 MDM `ca.pem` 下载入口；场景包「客户端更新源」字段在填入非回环 `http://` 地址时给出提醒；「知识库」「成员与组织」「员工接入」同步新增空间配额/留存期/单文件权限/存储卷余量条、三员分立切换向导与受限空间管理员导航视图。

### 安全加固

- **特权账号跨身份源认领隔离**：已绑定任一外部身份源的非普通成员账号（`admin`、`sysadmin`、`secadmin`、`auditor`）禁止经其他身份源按邮箱或属性自动认领，拒绝时返回 `identity_conflict` 并写入 `privileged_cross_provider_claim` 审计。
- **管理员应急密码范围收紧**：`passwordLoginMode` 设为 `admins_only` 时仅放行 `admin`、`sysadmin`、`secadmin` 使用本地密码登录控制台，拒绝 `auditor` 与委托空间管理员使用密码登录。
- **三员分立职责隔离与高危审计扩展**：修改成员邮箱、敏感扩展属性及强制触发通讯录同步收归安全保密管理员权限（返回 `security_role_required`）；开启三员分立后安全保密管理员不可读取全局知识库内容及待审核计数，审计日志仅对安全审计员开放；将 `organization.three_admin_updated`、`kb.permissions.updated`、`kb.delegation.updated` 纳入高危审计筛选。

## [2.0.6] - 2026-12-21

本版本为管理控制台与服务端的独立维护发布，桌面客户端保持 `v2.0.5`（协议版本 `PROTOCOL_VERSION = 9`，无新增数据库迁移）。既有部署直接拉取新镜像并重启服务端即可生效，无需修改已有 `docker-compose.yml` 或升级桌面客户端。

### 错误修复

- **知识库存储目录默认配置与权限诊断**：在 `apps/server/Dockerfile` 与 `deploy/docker-compose.yml` 中补齐 `DSMATRIX_KNOWLEDGE_DIR=/data/knowledge-blobs`（并在镜像 `ENV` 中同步声明 `DSMATRIX_RUNTIME_PACKS_DIR` 与 `DSMATRIX_CLIENT_RELEASES_DIR`），修复 PostgreSQL / Docker Compose 部署下默认路径回落至只读容器目录导致上传文档返回 HTTP 500 的问题；存储目录遇到 `EACCES`、`EPERM` 或 `EROFS` 时输出包含目录路径的诊断日志并返回 `kb_storage_unwritable` 错误码及对应控制台提示。

## [2.0.5] - 2026-12-20

本版本为自 `console-v2.0.3` 升级的正式发布（原 `console-v2.0.4` 已撤回），配套桌面客户端 `v2.0.5`（协议版本 `PROTOCOL_VERSION = 9`，包含数据库迁移 Migration 25–26）。跨版本升级须先升级管理服务端，再升级桌面客户端；升级不改动既有数据卷，启动时自动执行增量迁移。

### 新功能

- **企业知识库服务端（协议 v9）**：新增知识空间、文档、目录授权、员工共享审核与设备级访问令牌数据模型（Migration 25–26，均含 `tenant_id`），文档正文存储于磁盘内容寻址存储（`knowledge-blobs/<tenant>/<sha256>`），支持租户存储配额、单文件上限、去重占用统计与延迟孤儿 GC；客户端接口 `/v1/knowledge/*` 使用独立 `kb-dsmatrix-*` 令牌鉴权，管理接口 `/admin/api/kb/*` 的全部变更写入哈希链审计。
- **目录级授权与场景包联动**：授权规则以 `path_prefix` 表达作用域并按完整目录段边界匹配，支持向全员、部门及子部门、成员或场景包授予空间或子目录的只读与维护权限；场景包 `knowledgeLibrary` 可同时引用整个空间与指定子目录，期望状态按用户实际授权过滤空间清单。
- **控制台「知识库」页面**：提供知识空间创建与设置、目录树浏览与筛选、新建 / 重命名 / 移动目录（同步更新目录授权与场景包引用）、文件与文件夹拖拽上传、安全在线预览、目录专项权限配置与员工共享审核。

### 改进

- **控制台更新说明 Markdown 渲染与预览**：复用共享安全 DOM Markdown 渲染器，「客户端更新」页面支持渲染版本更新说明，上传安装包与编辑更新说明弹窗新增「编辑 / 预览」切换，并补全标签关联与知识库 Markdown 标题字号层级。
- **控制台登录页与界面对齐**：登录与初始化页面新增产品能力介绍、密码显示切换与返回入口，统一控制台组件样式与 `--dsw-*` 设计令牌。

## [2.0.3] - 2026-12-19

- **设备认证与重放防护性能优化**：`usedProofs` 改为按插入顺序从队头清理，配合 10 秒周期清理与 `200_000` 上限满容返回 HTTP `429`；缓存设备公钥并按 30 秒节流更新 `devices.last_seen_at`；设备证明同时兼容新版带 nonce 三段式与旧版两段式格式（企业部署须先升级服务端，再升级桌面客户端）；`signDocument` 支持复用缓存的 `KeyObject` 与 `keyId`。
- **并发写入冲突消除与优雅停机**：`device_keys` 签发改为单飞去重与原子 `ON CONFLICT DO UPDATE`；审计哈希链引入 PostgreSQL 租户级 `pg_advisory_xact_lock` 与 `READ COMMITTED` 批处理队列（支持入队预序列化与单条故障隔离），停机流程依次等待 `retention`、`metering` 与 `audit` 队列排空后关闭数据库连接；`recoverAdmin` 改用 `retryTransaction`。
- **流式网关热路径与数据库连接池优化**：静态路由改用 `Map` $O(1)$ 查找；新增 2 秒 TTL 低频元数据缓存（`tenant`、`departments`、`profileSnapshot`、`models`、有界非空 `upstreamTargets`、`quotas`、`allowedModels`）与写路径即时失效；合并网关鉴权为单次 3 表 JOIN，优化惰性空闲定时器、`Buffer[]` 滑动尾缓冲、`readReply` 提前终止及 `localDay` 边界缓存；`gateway_requests` 与 `gateway_usage` 接入微批合并提交队列与单条故障隔离；新增 `DSMATRIX_DB_POOL_MAX`（默认 `25`）并经 Migration 24 删除冗余的 `gateway_requests_time` 与 `mcp_requests_time` 索引。
- **OIDC 未验证邮箱审计修复**：仅在拒绝未关联用户时记录 `login.email_unverified` 并返回专用错误文案。

## [2.0.2] - 2026-12-19

- **服务端登录与改密页面品牌与样式对齐**：将服务端浏览器登录、改密与提示页面的品牌图标切换为 DSMatrix `3×3` 点阵鲸鱼标识，统一按钮、字号、圆角、边框与错误提示色彩 Token，并移除表单布局中的内联 `style` 属性。

## [2.0.1] - 2026-12-18

- **管理控制台新增「关于 DSMatrix」弹窗**：顶部用户菜单新增「关于 DSMatrix」入口，展示当前服务端版本、产品简介、Apache-2.0 开源声明及 GitHub 仓库链接，并同步补齐英文词典与页面元描述。
- **服务端与镜像元数据更新**：更新 `@dsmatrix/server`、`@dsmatrix/console` 包描述信息，并为 `apps/server/Dockerfile` 补充标准 OCI 镜像标签（`org.opencontainers.image.*`）。

## [2.0.0] - 2026-12-18

本版本为从 `console-v1.9.1` 演进至今的 `2.0.0` 正式发布（整合 `2.0.0-rc.1`–`2.0.0-rc.2` 全部能力），并与桌面客户端同步进入 `2.0.0` 版本线。

- **DSMatrix 品牌升级、Logo 焕新与离线迁移（破坏性变更，不向后兼容 1.x）**：服务端与控制台包名升级至 `@dsmatrix/server` / `@dsmatrix/console`，容器镜像切换为 `ghcr.io/bruc3van/dsmatrix-server`（发布 `2.0.0` 与 `latest` 标签），环境变量切换为 `DSMATRIX_*`，加密盐轮换为 `dsmatrix-server` 并新增启动解密校验（检测到未迁移旧库密文时拒绝启动）；控制台更新为新版 `3×3` 圆角点阵鲸鱼矢量 Logo，控制台标题、加入引导与服务端登录/错误页面文案统一使用 `DSMatrix`。新增离线迁移工具 `apps/server/src/migrate-legacy.ts`，支持单事务重加密凭据与签名私钥、改写旧引用、吊销旧设备会话与网关 Key、清理旧版安装包与运行时包，并在 SQLite 模式下自动重命名 `dsh-server.sqlite` 为 `dsmatrix-server.sqlite`。
- **场景包插件分发策略与内置托管源精确匹配（协议 v8）**：支持 `exact`（锁定版本必装）、`min`（最低版本必装）、`seed`（首次预装）与 `manual`（工作台按需安装）四种插件策略；服务端新增 `GET /v1/plugins` 下发接口与 `GET /admin/api/market` 托管版本清单（`hostedVersions`），市场目录写操作即时失效缓存并在场景包下发编排中按精确版本匹配托管源；控制台场景包插件页支持策略切换、非托管私有源精确版本告警与 Git/Tarball 规范展示，并配套客户端 `2.0.0` 同步旧版数据后按组织策略与托管镜像源重新对齐。
- **Skill 文件夹批量导入与 YAML 块级解析**：新增 `POST /admin/api/skills/batch` 接口；控制台 Skill 库支持本地文件夹批量扫描导入，自动过滤 `.git`、`node_modules` 等目录，支持多行 YAML frontmatter 块级标量解析、同名冲突提示与分片上传。
- **MCP 按场景包隔离下发与并发创建加固**：MCP 库新增 `profile`（仅场景包绑定）分发模式，同步接口、MCP 代理鉴权与管理后台补齐来源场景包标识与筛选；`PUT /admin/api/mcps/:id` 新增 `createOnly` 原子创建选项，避免 PostgreSQL `SERIALIZABLE` 并发 upsert 冲突。
- **流式网关、CSP 安全与控制台主题加固**：模型网关流式代理增加空闲超时、迭代器清理与背压中断处理并与 HTTP `requestTimeout` 解耦；控制台清除全部内联样式以满足零内联样式 CSP 约束并同步 `tokens.css` 暗色主题选择器；`signInSummary` 新增 `bootstrapOpen` 字段以准确区分初始令牌激活状态。

## [2.0.0-rc.2] - 2026-12-17

- **发布流水线与预发布基线同步**：修复 `release-console` 校验工作流检出仓库时缺失子模块（`submodules: true`）导致协议与桌面相关校验缺少依赖的问题；配套客户端 `v0.14.0-rc.12` 预发布基线，支持企业客户端同步旧版个人/企业历史数据后按组织策略与托管镜像源重新对齐。

## [2.0.0-rc.1] - 2026-12-17

- **DSMatrix 品牌升级与离线迁移（破坏性变更，不向后兼容 1.x）**：服务端与控制台包名升级至 `@dsmatrix/server` / `@dsmatrix/console`，容器镜像切换为 `ghcr.io/bruc3van/dsmatrix-server`，环境变量切换为 `DSMATRIX_*`，加密盐轮换为 `dsmatrix-server` 并新增启动解密校验（检测到未迁移旧库密文时拒绝启动）；新增离线迁移工具 `apps/server/src/migrate-legacy.ts`（单事务重加密凭据与签名私钥、改写旧引用、吊销旧设备会话与网关 Key、清理旧版安装包与运行时包，并在 SQLite 模式下自动重命名 `dsh-server.sqlite` 为 `dsmatrix-server.sqlite`）。
- **场景包插件分发策略与托管源精确匹配（协议 v8）**：支持 `exact`（锁定版本必装）、`min`（最低版本必装）、`seed`（首次预装）与 `manual`（工作台按需安装）四种插件策略；新增 `GET /v1/plugins` 接口与 `GET /admin/api/market` 托管版本清单（`hostedVersions`），市场目录写操作即时失效缓存，并在场景包下发编排中按精确版本匹配托管源；控制台场景包插件页支持策略切换与非托管私有源精确版本告警。
- **Skill 文件夹批量导入**：新增 `POST /admin/api/skills/batch` 接口；控制台 Skill 库支持本地文件夹批量扫描导入，自动过滤 `.git`、`node_modules` 等目录，支持多行 YAML frontmatter 块级标量解析、同名冲突提示与分片上传。
- **MCP 按场景包隔离下发与并发创建加固**：MCP 库新增 `profile`（仅场景包绑定）分发模式，同步接口、MCP 代理鉴权与管理后台补齐来源场景包标识与筛选；`PUT /admin/api/mcps/:id` 新增 `createOnly` 原子创建选项，避免 PostgreSQL `SERIALIZABLE` 并发 upsert 冲突。
- **流式网关、CSP 安全与控制台主题加固**：模型网关流式代理增加空闲超时、迭代器清理与背压中断处理并与 HTTP `requestTimeout` 解耦；控制台清除内联样式以满足零内联样式约束并同步 `tokens.css` 暗色主题选择器；`signInSummary` 新增 `bootstrapOpen` 字段以准确区分初始令牌激活状态。

## [1.9.1] - 2026-12-13

- **控制台登录与概览渲染修复**：修复开启 `DSH_DEV_LOGIN=1` 后登录控制台触发 `canWrite is not defined` 的错误（改为 `ctx.canWrite()`），并补齐概览页 `callout` 导入以修复初始令牌会话下存在活跃设备时的渲染异常；在浏览器登录回归测试中增加 `DSH_DEV_LOGIN=1` 横幅与 `pageerror` 零异常断言。

## [1.9.0] - 2026-12-13

- **零配置初始化与单页控制台登录**：服务端只需配置 `DSH_BOOTSTRAP_TOKEN` 即可启动；控制台提供三步初始化向导（配置正式登录方式、创建管理员、验证正式登录），支持在单页登录界面使用初始令牌、企业 SSO、账号密码或评估邮箱登录，密码错误内联展示且不残留脏登录流程，强制改密页支持一键返回登录。
- **三态账号密码登录策略与 SSO 防锁死强化**：新增「关闭 / 仅管理员应急 / 全员启用」组织级密码策略（数据库迁移 21）与 SSO 可用性证明指纹记录（数据库迁移 22）；初始令牌关闭后，移除最后密码应急通道前必须存在至少一名活跃管理员已通过当前 SSO 配置完成真实登录验证；OIDC「测试连接」增加 `issuer` 与 `jwks_uri` 安全校验；`DSH_DEV_LOGIN=1` 不再绕过防锁死保护；概览页强化 `bootstrap` 到正式管理员的交接闭环并在已有员工设备在线时给出安全提醒。
- **CSV 批量导入一次性随机初始密码**：支持 `POST /admin/api/users/import?generatePasswords=1` 仅为新导入成员生成高强度随机初始密码并强制首登改密；导入完成后弹出防误关一次性分发清单，支持防公式注入的 CSV 导出与一键复制。
- **员工 Skill 团队共建审核流**：新增数据库迁移 23（`skill_submissions` 表）与员工投稿/管理员审核接口（单人 pending 上限 10 条、审批与上架单事务原子提交、同名 Skill 覆盖前显式确认）；控制台「Skill 库」新增「员工投稿审核」视图，支持预览 `SKILL.md`、选择分发方式上架或填写说明驳回；`skillsForClient()` 同步下发员工生效场景包引用的 `profile` 级 Skill 与来源场景包名称。
- **员工自助接口与审计合规增强**：新增设备证明鉴权的 `GET /v1/me/overview` 与 `POST /v1/me/devices/:id/revoke` 接口（记入 `device.self_revoked` 审计日志）；控制台顶栏常驻「只读 · 审计员」徽标并对只读角色隐藏写导向入口；审计日志新增关键词搜索、来源筛选、自定义日期区间、「高危与异常」与「端侧工具拦截」快捷筛选，以及受跨站下载保护的 CSV（防公式注入）与 JSON（含哈希链校验摘要）合规导出。
- **安全加固与回归覆盖**：加固跨受众登录流隔离、全量 JSON 对象体校验与全量英文词典同步；新增真实 Chromium 控制台登录回归与全角色工作流端到端校验（`check:role-workflows`）。

## [1.8.2] - 2026-12-12

- **场景包默认 Agent Python 运行时策略对齐**：搭配桌面客户端 `v0.12.2`，更新场景包「Agent 运行环境 → Python 运行时策略」的默认选项顺序与中英文说明文案，将未显式指定策略时的默认行为调整为自动模式（优先使用本机 Python 3.10+，缺少时自动使用内置运行时），管理员仍可按需选择强制使用内置运行时。

## [1.8.1] - 2026-12-12

- **登录表单同源策略修复**：将登录与改密页面的 `Referrer-Policy` 调整为 `same-origin`，使浏览器在提交登录表单 POST 请求时正常携带 `Origin` 头，修复严格同源校验下的表单登录失败问题。
- **评估登录与初始令牌解耦**：评估邮箱登录（`DSH_DEV_LOGIN`）不再关闭初始管理员令牌（`bootstrap_closed_at`），仅正式登录方式（企业 SSO 或账号密码）首次管理员登录后关闭初始令牌，并同步更新控制台登录页中英文提示文案。

## [1.8.0] - 2026-12-12

- **单人同时在线设备数量管控**：在「设备与接入 → 员工接入」新增设备数量上限配置（默认 1 台，支持设为 1–100 台或不限制），超限策略支持「踢出最旧设备（标记为 `evicted`）」或「拒绝新设备登录」，同设备重新登录自动复用。
- **静默超时自动退出**：新增组织级静默超时开关与时长配置（15–1440 分钟，默认 120 分钟），仅用户交互、客户端活跃心跳或模型/MCP 业务请求刷新活跃时间，后台轮询不续期，超时后客户端与控制台会话自动失效。
- **独立账号密码登录与密码策略**：支持通过 `DSH_PASSWORD_LOGIN=1` 或控制台「成员与组织 → 登录与通讯录」启用账号密码登录（可独立部署或作为企业 SSO 兜底，通讯录同步成员可按需设密）；采用 `scrypt` 哈希存储与恒定时间校验，强制 8–128 位含英文字母与数字，连续输错 5 次自动锁定 15 分钟并支持管理员一键解锁，支持初始/重置密码首次登录强制修改及成员与管理员自助改密。
- **数据库迁移与验证**：新增数据库迁移 20（租户安全策略、会话设备绑定与活跃时间、用户本地密码与锁定状态字段），新增 `check:security` 集成测试覆盖全部安全管控流程。

## [1.7.0] - 2026-12-11

- **客户端版本托管**：在设备管理中新增「客户端更新」，支持录入更新说明、按平台上传安装包、查看 SHA-256 与覆盖情况、发布和撤回版本。服务端按摘要存储安装包，提供更新清单和流式下载，记录上传、发布及策略变更审计，并协调同摘要文件的并发写入和清理。
- **组织升级策略（协议 v7）**：支持服务端托管与 GitHub Releases 两种更新源，可配置自动检查、强制升级和最低客户端版本。控制台展示旧协议设备数量，服务端向旧版客户端下发兼容字段。完整的强制升级流程需要桌面端 `v0.11.0` 或更高版本。
- **部署与存储**：数据库迁移 19 增加组织更新策略、版本和安装包元数据。Docker Compose 新增 `server-data` 持久卷，保存 Agent 运行时包和桌面安装包。已有部署如在其他目录存放运行时包，升级时应把存储路径指向现有数据，或先迁移文件。安装包上传默认上限为 `512 MiB`，可配置至 `2048 MiB`。
- **控制台交互**：调整场景包运行时来源与托管包配置；模型和 MCP 用量页增加状态筛选并修正时间显示。操作通知移至右上角，区分成功、错误、警告和信息，并支持手动关闭。

## [1.6.0] - 2026-12-11

- **Agent 离线运行时策略与内网包托管（协议 v6）**：搭配桌面客户端 `v0.10.0`，场景包支持配置 Python 运行时模式（`bundled` / `local-first`）及平台级包哈希/托管地址；服务端新增 `/admin/api/runtime-packs` 上传管理与 `/api/runtime-packs` 认证流式下载接口（带 SHA-256 与签名校验），新增数据库 Migration 18 记录终端运行时状态并在「设备」列表展示。
- **向下兼容与控制台修复**：协议升级至 v6 并自动对旧版客户端裁剪新增字段；修复下发说明面板在贴边容器内的内边距样式。

## [1.5.1] - 2026-12-09

- **模型能力与 DSH 客户端严格对齐（协议 v5）**：控制台「模型管理」移除客户端不识别的能力标签（编程/快速/长上下文），对齐 `@deepseek-ai/dsh-llm-pi-ai` 字段为「上下文窗口（Token）」「最大输出 Token 数」「输入类型（文本/图片）」与「推理等级」映射编辑器；新增数据库 Migration 17 自动回填历史 `vision`/`reasoning` 标签，协议升级至 v5 并对 v4 及以下旧客户端自动裁剪不兼容字段。
- **模型目录与上游变更实时生效**：下发 `DesiredState` 时从模型目录实时同步名称（含跨服务商重名消歧）、上下文、最大输出与能力配置，无需重新保存场景包；新增模型或修改服务商名称自动递增配置修订，且仅在 `DSH_GATEWAY=direct` 模式下启用目录覆盖。
- **MCP 同步一致性与控制台修复**：修复多场景包合并遗漏 `mcpLibrary` 的问题；已停用 MCP 不再出现在员工列表与下发配置中，阻止新订阅（`409 mcp_disabled`）同时允许退订并在控制台与选型弹窗展示「已停用」徽标；修复场景包分配弹窗异常与默认模型下拉名称同步问题。

## [1.5.0] - 2026-12-09

- **场景模板与 Skill 库单源互通**：19 套部门及办公 IM 场景模板全部改为通过 `spec.skillLibrary` 引用 Skill 库条目，创建时原子导入缺失的预置 Skill，在 Skill 库更新后自动联动同步到所有绑定场景包；支持在场景包详情页搜索引用 Skill 库、并将旧版内嵌 Skill 一键「转入 Skill 库」。
- **70 个纯开源预置 Skill 库与官方 IM CLI 套件**：全部采用来自固定 commit 上游仓库的开源 Skill（仅允许 `MIT` / `Apache-2.0` 协议并保留原始 `LICENSE` 与钉钉 `NOTICE`），新增飞书官方 `larksuite/cli`（11 个）、钉钉官方 `dingtalk-workspace-cli / dws`（9 个）、企业微信官方 `wecom-cli`（9 个）以及 `skills.sh` 规范仓库（41 个）；IM 联动包默认不自动勾选并在存在受控工具限制时实时给出并集冲突提醒。
- **内网 npm 镜像源与 `.tgz` 插件托管**：支持在插件市场直接上传 `.tgz` 插件包并由服务端内置只读 npm 源托管，支持组织默认与场景包级内部 npm 镜像及备用镜像源配置。
- **可配置 OIDC 声明映射与 MCP 代理身份头透传**：支持自定义 OIDC `scopes`、声明映射与扩展属性，并在远程 Streamable HTTP MCP 服务端代理时按模板注入防篡改身份 HTTP Header。
- **预置预览、性能优化与文档完善**：`GET /admin/api/preset-skills/:id?preview=1` 返回轻量 `SKILL.md` 预览与文件名清单并启用 gzip 压缩，Skill 列表读取按租户配置修订号共享缓存，完善错误映射、YAML 块级简介解析与跨平台 `.gitattributes` `-text` 防护。

## [1.4.0] - 2026-12-06

- **部门场景包模板**：内置 4 类共 16 套面向中国内地常见部门的中文模板，支持按组织树匹配部门、选择工具策略和配置模型。
- **组织品牌配置**：「品牌与个性化」支持配置组织名称、应用标题、工作台入口名称和 Logo，并在控制台预览。桌面客户端 `v0.9.0` 支持在线同步这些配置。
- **管理流程与报表修复**：修复首次初始化时管理员令牌表单无法提交的问题，改进场景包与 Skill 管理、审计查询及用量报表。

## [1.3.0] - 2026-12-03

- **内置办公安全核心包**：服务端随包内置 Anthropic 官方 Word、Excel、PowerPoint、PDF Skill（固定上游提交并附带许可证与 SHA-256 清单）；控制台可查看状态并一键启用缺失项，seed 永不覆盖同名自定义 Skill。
- **seed 事务与并发加固**：启用过程在同一事务中写入 Skill、配置修订与审计事件，使用 insert-only 冲突语义；并发或重复启用不会覆盖已有内容，也不会留下部分写入。
- **状态识别与性能优化**：内置 Skill 的文件、标题、描述和分发方式任一变化都会准确标记为同名自定义；desired-state 缓存按配置修订清理，大型 Skill 内容在同一修订内跨成员共享，并对大型 desired-state 响应启用 gzip。

## [1.2.0] - 2026-12-03

- **场景包管理与协作加固**：支持场景包软归档与恢复（保留历史版本与审计关联，已归档包禁止修改、绑定与下发）；保存场景包增加 `baseVersion` 乐观锁防止多人并发覆盖，支持未保存草稿本地暂存；同租户活跃场景包名称支持大小写不敏感查重。
- **Skill 库与个人模式组织策略**：Skill 库支持「仅场景包下发」并在场景包中按引用挂载（库更新后自动联动），同时双向展示设为全员自动下发的 Skill；新增组织级「个人模式策略」开关，控制已接入设备是否允许员工在客户端切换回个人模式。
- **成员、权限与通讯录导入保护**：放开非通讯录托管成员在控制台修改邮箱，修改后立即注销该成员的桌面端与控制台会话；禁止管理员停用或降级自己，以及任何导致在职管理员归零的变更；CSV 导入已有成员时空白列保持原值不虚增更新计数，改进导入预览并增加管理员降级二次确认。
- **模型网关、计量与额度增强**：修复流式 SSE 在收到 `[DONE]` / `response.completed` / 全量 RPC 响应后客户端先断连被误记为 `stream_interrupted` 的问题；模型目录停用/启用区分审计动作并即时触发配置修订更新、下发过滤已停用模型，禁止删除仍在场景包或回退配置中使用的模型，未在目录登记的模型返回 `400 model_not_in_catalog`；网关 429 超限返回结构化 `error.quota` 与格式化重置时间，并新增客户端 `/v1/quotas` 查询接口。
- **安全、版本命名与体验打磨**：插件市场索引 URL 改为 24 小时轮换的短期时间桶签名令牌（拒绝旧版永久令牌）；`GET /v1/discovery` 提前返回组织公钥指纹，新增 `/v1/devices/current/leave` 记录主动离开设备状态；全员配置版本号统一命名为「配置修订」（`rN`）并在设备页区分展示已分配场景包版本（`vN`）；首屏未登录态改为读取 `/admin/api/bootstrap` 避免初始 401 报错；补充数据库连接目标脱敏日志、路由切换自动关弹窗、表格省略截断与多处中英文文案打磨。

## [1.1.0] - 2026-12-02

- **远程 Streamable HTTP MCP 网关代理**：MCP 库支持为远程 Streamable HTTP MCP 开启「经内置网关代理」，服务端加密保存上游 URL（含查询参数密钥）与 Headers，下发给员工端时自动改写为 `/mcp/<mcpId>` + 个人设备网关 Key（`DSH_ORG_GATEWAY_KEY`），真实 Token 永不离开服务端；支持 JSON / SSE 流式响应与 `Mcp-Session-Id` 透传。
- **MCP 实时权限校验与调用次数额度**：新建 `/mcp/:id` 代理入口，按成员在职状态、设备有效性与实时 MCP 权限（全员 / 自选已订阅 / 命中场景包）鉴权；额度体系扩展支持按「全部代理 MCP」或指定 MCP 设置每分钟 / 每 5 小时 / 每天 / 每周 / 每月调用次数上限（全公司 / 部门含子部门 / 人均默认 / 指定成员），仅对 `tools/call` 计数，超限时向模型返回明确提示且与 LLM 额度互不干扰。
- **MCP 用量分析与明细导出**：新增 `mcp_requests` 计量表（含过期数据保留清理）与控制台「用量与额度 → MCP 用量」视图，支持按时间范围、组织架构与 MCP 筛选，展示调用总量 / 成功率 / 平均及 P50 / P95 耗时、每日趋势、按 MCP / 工具 / 成员 / 部门分布排行、失败 / 拦截明细及 UTF-8 CSV 导出。
- **组织目录树与成员详情重构**：新增可展开组织目录树选择器（组织 → 部门 → 子部门 → 成员），升级「成员与组织」为左树右表布局，重构成员详情页与网关模型发现配置流程。
- **控制台视觉层级与概览页重构**：重构概览页（健康检查、配置生效率、近 14 天趋势、工作区能力与近期变更），优化 Cloudflare 风格画布/卡片层次与表单校验；修复个人模式设备统计、场景包与 MCP 表单渲染问题。
- **版本独立与发布解耦**：服务端与控制台采用独立版本号（`apps/server/package.json`，初始独立发布 `console-v1.1.0`）与独立更新日志，`/admin/api/me`、`/healthz` 与控制台菜单展示服务端版本，与桌面客户端发布解耦。

## [1.0.0] - 2026-12-01

- 首个开源企业管理服务端与控制台版本基线（此前随桌面客户端 `0.7.0`–`0.8.1` 一并维护）：包含场景包配置下发与版本回滚、内置 OpenAI 兼容模型网关与费用 / Token / 请求额度、公司插件市场 / Skill 库 / MCP 库、飞书 / 钉钉 / 企业微信通讯录同步与 OIDC SSO、单设备网关 Key 管理与防篡改链式审计日志。
