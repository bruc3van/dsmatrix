# 统一 IM 会话调度网关、扫码建连与多渠道 Agent 协同技术方案

- 日期：2026-12-29
- 状态：待实施（基于代码基线与平台/社区协议调研定型）
- 基线版本：`v2.3.0-rc.5` / `console-v2.3.0-rc.5`（当前提交 `7c226d9`，`PROTOCOL_VERSION = 18`、`Migration 40`；本方案保持 `PROTOCOL_VERSION = 18` 不变，增量演进至 `Migration 41`）
- 关联文档：[统一执行节点、Web 工作台与自主任务调度技术设计](unified-execution-and-automation-design.md)、[托管工作区弹性档位治理、Agent 自主升档与池化隔离浏览器技术方案](workspace-tier-and-browser-pool-design-2026-12-28.md)、[企业安全护栏与网关防泄漏技术设计](security-guardrails-design.md)、[统一前端与 UI 设计规范](ui-design-guide.md)、[ADR-0003](adr/0003-signatures-and-device-proof.md)、[ADR-0004](adr/0004-hard-and-soft-controls.md)、[ADR-0005](adr/0005-portable-storage-tenant-id.md)

---

## 一、背景、现状诊断与方案选型

### 1.1 现网实现短板剖析

现网控制面已具备基础 IM 回调网关（`apps/server/src/im-gateway.ts`）、路由处理（`apps/server/src/app.ts` `/v1/im/:provider/webhook`）与管理台绑定页面（`apps/console/src/page-im-bindings.ts`）。结合真实企业落地场景，现行设计存在五项结构性短板：

1. **多类不同粒度场景混用于同一静态绑定表**：`im_channel_bindings` 同时承载个人云端工作区（`web_workspace`）、个人电脑节点（`computer_node`）与企业级受管定时任务（`service_job`）。面向全员的个人私聊入口与面向运维群的任务告警在授权主体、生命周期与维护频率上差异显著，由系统管理员逐人手工维护静态绑定记录难以在百人以上组织推广。
2. **未复用已有企业身份映射，手工录入会话 ID 成本过高**：服务端在飞书、钉钉、企业微信身份源同步与 SSO 登录阶段已将成员平台标识写入 `external_identities` 与 `users.external_id`（飞书 `union_id`、钉钉 `unionId`、企业微信 `userid`）。现行 IM 网关绕开了这套身份体系，要求管理员查询并粘贴平台底层 `chat_id` / `conversationId`；飞书回调解析仅提取 `open_id` 与 `user_id`，未关联 `union_id`。
3. **单次无上下文执行，IM 窗口缺少对话闭环**：每条入站消息均新建无 `dsh_session_id` 的独立 `TaskRun`，后续消息无法延续上文；`onRunTerminal` 回推的卡片仅包含状态、耗时、输出文件数量与 `/app/` 链接，缺少 Agent 回复正文，用户阅读结果与追问均须切回 Web 工作台。
4. **群聊代理越权风险与审批回调前后端断层**：`apps/server/src/app.ts` 仅在 `binding.external_user_id !== null` 时校验发件人，将未限制发件人的群聊绑定至某成员的 `web_workspace` 或 `computer_node` 时，群内任意成员均可借用该关联成员的身份与凭据执行任务。同时，审批卡片按钮回调强制要求 `binding.external_user_id !== null`，而控制台新增/编辑弹窗未提供 `externalUserId` 输入项，导致控制台创建的绑定在点击飞书审批卡片按钮时触发 `403` 拒绝。
5. **公网 Webhook 与环境变量强依赖**：Webhook 校验密钥与回推凭据完全依赖环境变量（修改须重启服务端），且要求管理服务端暴露公网 HTTPS 回调端点，与私有化内网部署诉求冲突。

### 1.2 生态与社区封装包调研结论

围绕国内四大主流 IM 平台（微信、企业微信、飞书、钉钉）的接入供给现状如下：

1. **厂商官方插件供给**：
   - 钉钉官方（`DingTalk-Real-AI/dsh-dingtalk`）与腾讯 QQ 官方（`tencent-connect/dsh-qqbot`）已发布面向单机 DeepSeek Harness 的官方入站对话插件，支持 Stream/官方长连接、流式卡片与诊断自检，但均绑定单机在线进程运行。
   - 微信与企业微信尚未发布专门的官方 DSH 插件；腾讯微信团队（`@tencent-weixin/openclaw-weixin`）与企业微信官方（`@wecom/wecom-openclaw-plugin`）面向 OpenClaw 生态开放了扫码建连与长连接通道。
   - 飞书、钉钉、企业微信的通用办公 CLI（`@larksuite/cli`、`dws`、`@wecom/cli`）已由上游 `upstream/deepseek-harness/packages/connector/*` 封装为出站应用连接器，用于 Agent 读写文档、日程与资料。
2. **上游实验包与社区高星插件技术验证**：
   - 上游 `upstream/deepseek-harness/packages/experimental/im-bundle` 内置了 Cordis 插件化扫码架构（`im-connector-lark` 基于飞书 `app/registration` 设备流扫码 + WebSocket 长连接，`im-connector-qq` 基于 QQ 扫码绑定），受限于单进程独占 `$DSH_HOME` 且进程退出即断连，仅适用于常驻单机。
   - 社区代表性多渠道插件（`xmanrui/dsh-im`、`MichengAI/dsh-im-connect`、`gtaifu/dsh-wechat-bridge`、`PGZXB/dsh-feishu`、`amlyczz/dsh-lark-link`、`sliverp/DeepSeek-harness-dingtalk`）均已验证：**四大平台面向 AI 机器人开放的底层通道本身为简洁的官方 HTTP / WebSocket 协议，可在零 OpenClaw 运行时依赖的前提下直接调用**，同时沉淀了账号级隔离控制器、即时受理回执、流式卡片更新、短码与按钮双轨审批、持久 Outbox 重试队列与 `doctor` 自检等成熟实践。

### 1.3 四种候选方案横向对比与选型

| 维度 | 方案 A：延续现行 Webhook + 静态绑定表 | 方案 B：工作区容器内嵌上游 `im-bundle` / 社区单机插件 | 方案 C：独立进程实现 OpenClaw SDK 兼容垫片加载外部插件 | 方案 D（选定）：`packages/im-adapters` 原生官方协议适配器 + 常驻隔离服务 `packages/im-gateway` |
| --- | --- | --- | --- | --- |
| **内网私有化支持** | 需暴露公网 HTTPS 回调域名与 TLS | 主动出站长连接，免公网域名 | 主动出站长连接，免公网域名 | 主动出站长连接，免公网域名；同时保留原生 Webhook 回退 |
| **休眠唤醒与虚拟桌面升档** | 支持 | 容器休眠或切档即断开长连接，无法唤醒 | 支持（独立常驻） | 支持（常驻网关与休眠工作区物理分离） |
| **扫码建连与四平台覆盖** | 无扫码，无微信通道 | 缺微信/企微/钉钉统一企业治理 | 覆盖四平台，支持扫码 | 覆盖微信 iLink、企微 AI Bot、飞书、钉钉四平台官方协议与扫码 |
| **依赖与升级稳定性** | 零外部框架依赖 | 受单进程与上游实验 API 约束 | 强依赖 `openclaw/plugin-sdk` 内部子路径，存在上游 API 漂移风险 | 仅依赖四大平台官方稳定 HTTP/WSS 协议，代码薄、完全可控、可审计 |
| **企业合规（DLP/审计/离职断连）** | 集中可控 | 凭据落盘本地，绕过控制面审计与 DLP | 需在垫片层二次拦截凭据与外发 | 凭据集中加密存控制面 DB，全量出站经控制面硬 DLP 与哈希链审计，离职即时断连 |
| **个人桌面端复用能力** | 无 | 仅限单机 | 桌面端承载垫片较重 | 纯 Node `packages/im-adapters` 可由个人模式薄 Cordis 插件直接复用 |

**选型结论**：采用 **方案 D**。将协议层抽离为纯 Node 包 `packages/im-adapters`，在企业模式下由独立常驻伴生服务 `packages/im-gateway` 托管长连接与扫码流程，入站标准化事件统一汇入 `apps/server` 现有控制面，完整复用 `web_workspaces` 按需唤醒、两阶段 `virtual_desktop` 升档、审批中心、限时 HTML5 noVNC 接管、硬 DLP 与哈希链审计。

### 1.4 取舍原则与范围边界

1. **聚焦「IM 会话窗口调度 Agent」**：本方案专职承担通过 IM 聊天窗口发起、续跑、审批与监控 DSMatrix Agent 任务；读取或修改 IM 内部文档、日程、网盘等数据操作继续归属端侧应用连接器（`@deepseek-ai/dsh-feishu`、`@deepseek-ai/dsh-dingtalk`、`@deepseek-ai/dsh-wecom`），两套体系凭据与职责完全独立。
2. **聚焦四家官方协议通道**：仅纳入具备官方开放协议的 4 个核心渠道（微信 iLink、企业微信 AI Bot WSS、飞书 WSS+CardKit、钉钉 Stream+AI Card）及既有 Webhook 兜底；剔除基于非官方逆向、桌面 Hook 或高封号风险的通道（如 OneBot/NapCat Hook、非官方 Web 协议、AppleScript 操控客户端）。
3. **坚持企业权限不可旁路**：剔除社区单机插件中允许在聊天窗自由切换工作目录（`/cd`）、修改上游模型密钥（`/key`）或越权切换未授权模型的指令；IM 窗口发起的所有运行严格服从控制面 `composeForRun` 场景包交集裁剪、安全护栏与配额规则。
4. **零上游补丁与零协议破坏**：保持 `upstream/deepseek-harness` 只读子模块策略（`upstream-patches/` 新增补丁数为 `0`），不扩展 `DesiredState` 闭世界结构，`PROTOCOL_VERSION` 维持 `18`，数据库增量顺延至 `Migration 41`。

---

## 二、总体架构、隔离网络与双账号作用域

### 2.1 总体架构图

```mermaid
flowchart TB
  subgraph IM["外部 IM 平台 (免公网 Webhook)"]
    WX["微信<br/>iLink HTTP 长轮询"]
    WC["企业微信<br/>AI Bot WSS 长连接"]
    FS["飞书<br/>设备流扫码 + WSS + CardKit"]
    DT["钉钉<br/>Stream WSS + AI Card"]
  end

  subgraph Adapters["共享纯 Node 适配器包: packages/im-adapters"]
    IF["统一 ImTransportAdapter 契约<br/>(QR / connect / stream / approval / health)"]
    A1["weixin-ilink"]
    A2["wecom-aibot"]
    A3["feishu-ws"]
    A4["dingtalk-stream"]
    IF --- A1
    IF --- A2
    IF --- A3
    IF --- A4
  end

  subgraph Gateway["企业常驻伴生服务: packages/im-gateway (端口 8093, dsmatrix-im-net)"]
    POOL["账号隔离控制器池<br/>(独立连接 / 游标 / 心跳 / 退避重连)"]
    OUTBOX["出站渲染、Markdown 分片与重试队列"]
    POOL --- IF
    OUTBOX --- IF
  end

  subgraph CP["现有控制平面: apps/server + apps/console"]
    BUS["内部 IM 调度总线 (/internal/im/*) + 原生 Webhook 兜底"]
    STORE["im_channel_accounts / im_chat_sessions / im_bind_codes (Migration 41)"]
    GOV["身份映射 / 审批中心 / 限时 noVNC / 硬 DLP / 哈希链审计"]
    EXEC_API["TaskRun 调度 / 工作区唤醒 / 两阶段 virtual_desktop 升档"]
    BUS --> STORE
    BUS --> GOV
    BUS --> EXEC_API
  end

  subgraph Exec["现有执行平面"]
    WEB["轻量 web 容器 (2 vCPU / 2 GiB + browser-pool)"]
    VD["虚拟桌面容器 (virtual_desktop + cua-driver + noVNC)"]
    NODE["物理电脑节点 (computer_node) / 无头 Runner 池 (service_job)"]
  end

  subgraph Personal["个人桌面模式 (Phase 3 复用)"]
    DESK["可选 Cordis 插件挂载 packages/im-adapters<br/>直连本机 dsh 会话"]
  end

  IM <-->|"出站长连接 / 扫码建连"| Adapters
  Gateway <-->|"内部 Bearer 鉴权 HTTP (dsmatrix-im-net)"| BUS
  EXEC_API --> WEB
  WEB -->|"Agent 自主升档 (共享 /data/workspace 卷)"| VD
  EXEC_API --> NODE
  Adapters -.->|"同一套协议代码复用"| Personal
```

### 2.2 网络平面与安全隔离边界

对齐 `deploy/docker-compose.yml` 现有容器隔离体系（`orchestrator` 端口 `8091`、`browser-pool` 端口 `8092`），新增可选 Compose profile `im` 与隔离服务 `im-gateway`：

1. **独立双节点桥接网络（`dsmatrix-im-net`）**：
   - 在 `deploy/docker-compose.yml` 与 `deploy/offline/compose.yaml` 中新增标准桥接网络 `dsmatrix-im-net`（仅连接 `server` 与 `im-gateway`，不映射宿主机端口）。
   - `im-gateway` **不接入** `dsmatrix-backend-net`（物理隔绝 PostgreSQL 与 LiteLLM），**不接入** `dsmatrix-exec-net`（隔绝所有员工工作区容器与无头 Runner），**不接入** `dsmatrix-app-net`（隔绝编排器）。
   - 容器运行时遵循最小权限配置：`read_only: true`（仅挂载受限 `tmpfs: /tmp`）、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、非 root 运行用户与 `pids_limit: 256`。
2. **双向鉴权与凭据托管**：
   - `server` 与 `im-gateway` 之间统一采用 `Authorization: Bearer <DSMATRIX_IM_GATEWAY_TOKEN>`（长度 ≥ 32 字节）双向鉴权。
   - 所有 IM 渠道敏感凭据（`bot_token`、`Bot Secret`、`AppSecret`、`ClientSecret`）由 `apps/server` 经 `sealer` 加密存储于数据库 `im_channel_accounts.config_sealed`；`im-gateway` 无本地持久化凭据文件，仅在内存中为活跃账号持有解密后的瞬态凭据，账号停用、解绑或成员离职时立即调用 `disconnect()` 释放连接并擦除内存引用。
3. **单活连接归属保障**：
   - `apps/server` 支持多副本水平扩展；`im-gateway` 默认以单副本运行（或通过租户级数据库租约锁保证同一 `account_id` 仅由单一网关实例持有长连接），规避企业微信与飞书对同机器人多连接互踢问题。

### 2.3 双账号作用域模型

| 维度 | 组织级统一渠道账号（`scope = 'tenant'`） | 个人专属渠道账号（`scope = 'user'`） |
| --- | --- | --- |
| **适用平台** | 企业微信（AI Bot）、飞书（企业机器人）、钉钉（企业机器人） | 微信（iLink 个人号），以及租户显式放行的个人独立机器人 |
| **配置与扫码主体** | 系统管理员（控制台「IM 渠道」页） | 员工本人（Web 工作台 `/app/` 或桌面客户端「企业工作台 → IM 渠道」） |
| **接入方式** | 管理员扫码一键创建/授权或填入应用凭据，一次接入全员共享 | 员工在工作台扫描二维码完成个人授权，凭据归属 `owner_user_id` |
| **入站发件人映射** | 单聊经 `external_identities` 自动匹配在职成员（未接通讯录时通过一次性绑定码关联）；群聊按白名单鉴权 | 该 `account_id` 唯一绑定 `owner_user_id`，入站消息直接归属该成员本人 |
| **支持路由目标** | 员工个人 `web_workspace` / `computer_node`（单聊）；企业 `service_job` 与白名单 `computer_node`（群聊） | 仅路由至 `owner_user_id` 本人的 `web_workspace`（可自动升档 `virtual_desktop`） |
| **离职/停用回收** | 随成员 `offboard(userId)` 拒绝该成员入站路由并清理会话映射 | 随成员 `offboard(userId)` 立即吊销账号、通知网关断连并销毁加密凭据 |

### 2.4 四大平台原生协议能力矩阵

| 平台 | 扫码 / 建连方式 | 长连接接收机制 | 出站与流式呈现 | 审批与提问交互 | 关键协议约束 |
| --- | --- | --- | --- | --- | --- |
| **微信（`weixin`）** | `GET https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3` + `GET /ilink/bot/get_qrcode_status`（`wait` → `scaned` → `confirmed` 拿 `bot_token` 与 `ilink_bot_id`） | `POST /ilink/bot/getupdates`（35 秒 HTTP 长轮询，持久化 `get_updates_buf` 游标） | `POST /ilink/bot/sendtyping` 输入态提示；`POST /ilink/bot/sendmessage` 清洗 Markdown 后按字节分片发送 | 短码指令回复（`/approve <code>`、`/reject <code>`、`/answer <code> <文本>`）+ 限时 noVNC 链接 | 出站 `sendmessage` 须原样回传最新入站 `context_token`；请求头携带 `AuthorizationType: ilink_bot_token` 与 `Authorization: Bearer <bot_token>` |
| **企业微信（`wecom`）** | 企业微信智能机器人（API 长连接模式）获取 `Bot ID` + `Secret`，支持扫码快捷引导与手工录入双入口 | `wss://openws.work.weixin.qq.com`，建连后发 `aibot_subscribe` 鉴权，每 30 秒 `ping`/`pong` 保活，接收 `aibot_msg_callback` 与 `aibot_event_callback` | `aibot_respond_msg`（`finish: false -> true` 原生流式更新）；`aibot_send_msg` 主动推告警与模板卡片 | 模板卡片按钮事件（`aibot_event_callback`）+ 短码双轨；限时 noVNC 链接 | 单机器人同一时刻仅允许一个有效长连接，重复订阅将踢出旧连接；发件人 `userid` 直接对齐身份源 `external_identities` |
| **飞书（`feishu`）** | 官方设备流 `POST https://accounts.feishu.cn/oauth/v1/app/registration`（`action=begin/poll` 扫码一键创建应用并拿 `AppID` / `AppSecret`），同时支持复用已有自建应用 | 官方 WebSocket 长连接接收 `im.message.receive_v1` 与 `card.action.trigger` | 入站添加处理中 Reaction；CardKit / Interactive 卡片原地流式刷新 | 交互卡片按钮回调（`card.action.trigger`）+ 短码双轨；限时 noVNC 链接 | 回调同步提取 `sender.sender_id.union_id` 对齐身份源，提取 `chat_type` 区分 `p2p` 单聊与 `group` 群聊 |
| **钉钉（`dingtalk`）** | 开放平台应用凭据（`Client ID` + `Client Secret`）与扫码引导配置 | 官方 Stream WebSocket 长连接（`dingtalk-stream` 协议 + 心跳重连） | AI Card 动态流式更新（创建失败时自动降级 Markdown/文本） | AI Card 回调 / 短码双轨；限时 noVNC 链接 | 回调携带 `senderStaffId`，须经 `topapi/v2/user/get` 映射至身份源 `unionId` 并做带 TTL 的内存缓存 |

---

## 三、核心用户使用动线

### 3.1 动线一：管理员一次接入与策略治理

1. **前置身份同步**：管理员在「身份源」页（`apps/console/src/page-identity.ts`）接入企业微信、飞书或钉钉身份源并完成通讯录同步（如「迪思矩阵科技有限公司」组织架构同步），成员平台标识自动写入 `external_identities`。
2. **渠道可视化接入**：管理员进入控制台「IM 渠道」页（改造自 `apps/console/src/page-im-bindings.ts`），选择目标平台：
   - 飞书支持点击「扫码一键创建机器人」，用飞书 App 扫描页面二维码完成授权并自动回填凭据；
   - 企业微信支持引导开启智能机器人长连接模式并填入 `Bot ID` + `Secret`（或走扫码快捷授权）；
   - 钉钉支持一键复用身份源 `Client ID` / `Client Secret` 开启 Stream 长连接；
   - 微信无需管理员配置应用密钥，管理员仅需决定是否启用该渠道及开放给哪些场景包。
3. **一键自检（`doctor`）**：保存后服务端加密落库并下发 `im-gateway` 建立长连接，页面展示实时连接状态与 `doctor` 检查项（凭据校验、所需权限/事件订阅完整性、心跳延迟、最近错误码）。
4. **场景包授权**：管理员在「场景包 → 工具与安全」中配置 `ProfileSpec.im` 三态策略（个人私聊开关、个人微信扫码绑定开关、回复正文脱敏模式），并与 `ProfileSpec.workspace` 的云端工作区与虚拟桌面自动升档开关联动生效。全员无须逐人建立静态绑定记录。

### 3.2 动线二：员工私聊零绑定多轮对话 → 轻量 Web → 自动拉起虚拟桌面

```mermaid
sequenceDiagram
  participant User as 员工 (微信/企微/飞书/钉钉私聊)
  participant GW as packages/im-gateway
  participant Server as 控制面 (apps/server)
  participant Web as 轻量 web 容器
  participant VD as 虚拟桌面容器 (virtual_desktop)

  User->>GW: 1. 私聊发送指令
  GW->>Server: 2. POST /internal/im/inbound (标准事件 + accountId)
  Note over Server: 幂等去重 -> 解析活跃成员 -> 校验云端工作区策略<br/>查 im_chat_sessions 获取当前 dsh_session_id
  Server->>GW: 3. 发送即时受理回执 (Typing / Reaction / 首帧进度卡片)
  Server->>Web: 4. 唤醒休眠 web 容器并派发 TaskRun (续跑或新会话)
  Note over Web: 日常问答/代码/文档在 web 执行；网页访问走 browser-pool
  Web->>Server: 5. 遇桌面 GUI / 登录需求，调用 dsmatrix_escalate_virtual_desktop
  Server->>GW: 6. 刷新进度提示：正在升级至云端虚拟桌面
  Server->>VD: 7. 两阶段移交：同卷 (/data/workspace) 替换容器并派发 escalation_resume
  Note over VD: 主 Host 就绪后在原 dsh_session_id 加载 cua-driver-mcp 续跑
  VD->>Server: 8. 触发高危工具审批或 request_human_takeover
  Server->>GW: 9. 私聊推送审批卡片/短码或限时 HTML5 noVNC 接管链接
  User->>GW: 10. 点击审批按钮 / 回复短码 / 浏览器完成登录并恢复
  GW->>Server: 11. 校验本人身份 -> 推进审批或切断 VNC 隧道
  VD->>Server: 12. 本轮完成，ledger 事件与产物入库
  Server->>GW: 13. 提取最终答复 -> 硬 DLP 脱敏 -> 回推正文与 /app/ 链接
  GW-->>User: 14. 在 IM 聊天窗呈现完整答复与跨端入口
```

具体交互细则：

1. **零配置开聊与工作台扫码绑定**：
   - 使用企业微信、飞书、钉钉的员工直接私聊企业机器人即开始对话；仅使用账密/OIDC 登录的租户，员工在 Web/桌面工作台点击「绑定企业 IM」生成一次性 6 位绑定码，私聊机器人发送 `/bind <code>` 完成账号绑定。
   - 使用个人微信的员工在 Web 工作台（`/app/`）或桌面客户端打开「企业工作台 → IM 渠道」，点击「扫码绑定微信」，用手机微信扫描界面渲染的本地 SVG 二维码并确认，即由常驻 `im-gateway` 托管其 iLink 长轮询连接。
2. **多轮上下文与受控斜杠命令**：
   - 首轮运行捕获 `dsh_session_id` 后写回 `im_chat_sessions`；同一私聊（或飞书话题串）的后续消息自动携带 `dsh_session_id`，经 `device-executor.ts` 的 `dispatchHostRun` 在在线 Web Host 的 `SessionController` 内延续上下文。
   - 当该成员工作区尚有任务在途时，新发消息自动进入 `queued` 队列按 FIFO 顺序执行，并回报排队提示。
   - 内建 4 条只读或生命周期控制命令：`/new`（清空映射开启新会话）、`/stop`（中止当前会话在途运行）、`/status`（展示当前工作区档位 `web`/`virtual_desktop`、活跃任务与排队数）、`/web`（返回 `/app/` 工作台直达链接）。
3. **自动拉起虚拟桌面与审批/接管闭环**：
   - 任务触发完整桌面 GUI 或第三方站点人工登录需求时，直接复用已实现的 `POST /v1/workspace/escalate` 两阶段移交链路，将父运行置为 `handed_off`（抑制误报失败通知），同卷原地切换至 `virtual_desktop` 容器并在原 `dsh_session_id` 上无损续跑。
   - 审批与 `ask_user_question` 支持双轨回复：飞书与企业微信支持卡片按钮点击，全部平台（含微信）均支持发送 `/approve <code>`、`/reject <code>`、`/answer <code> <回复内容>`；遇到验证码或登录时向本人私聊推送限时鉴权 HTML5 noVNC 链接，人工恢复或超时后立即切断 VNC 隧道并写入哈希链审计。
4. **回复正文回推、跨端切入与成本回收**：
   - 每轮结束后，服务端在 `onRunTerminal` 提取本轮最终助手文本答复，经 `redactText` 执行服务端 DLP 脱敏后按 `replyBodyMode` 回推原 IM 会话（超长正文截断并附输出文件数量与 `/app/` 全文链接）。
   - IM 触发的会话与 Web 工作台共享 `<deviceDshHome>/sessions` 目录，员工随时可点卡片链接进入 Web 工作台接管同一会话、查看工具步骤流或下载产物文件。
   - 静默超过 `vdIdleDemoteMinutes` 无 GUI/VNC 活动后，虚拟桌面自动降档回轻量 `web`；工作区持续闲置后休眠归零，持久卷与 `im_chat_sessions` 映射保持完整。

### 3.3 动线三：团队群聊与企业定时任务（服务账号）受控联动

1. **作用域严格收敛**：控制台「群聊与任务绑定」仅关联组织级账号（`scope = 'tenant'`），允许绑定两类目标：
   - **企业定时任务（`service_job`，服务账号执行）**：群内接收失败或终态告警通知（遵循 `scheduled_jobs.notify_policy`）；授权成员可在群内 `@机器人` 按需手动触发该定时任务（消息正文可作为附加执行上下文或沿用任务默认提示词）。
   - **受控专职电脑节点（`computer_node`）**：必须配置非空的允许触发成员列表（`allowed_user_ids_json`）或部门列表（`allowed_dept_ids_json`）。
   - **硬性阻断规则**：接口保存校验层与入站路由层双重禁止将无发件人白名单的群聊绑定至个人 `web_workspace` 或 `computer_node`。
2. **零手填 ID 绑定动线**：
   - **方式 A（群内一次性配对码，全平台通用）**：管理员在控制台创建绑定目标并点击「生成群绑定码」（10 分钟有效、单次消费），将企业机器人拉进目标群后由管理员发送 `@机器人 /bind <code>`。服务端核验发件人身份对应具有 `canManageSystem` 权限的在职管理员后，自动记录该群 `external_chat_id` 并回执绑定成功。
   - **方式 B（群列表直选，飞书优先支持）**：控制台调用 `GET /admin/api/im-channels/:accountId/chats`，利用平台凭据拉取机器人已加入群的名称与 `chat_id` 供管理员下拉选择。

### 3.4 动线四：与端侧应用连接器及个人桌面模式的协作边界

1. **端侧应用连接器**：员工在桌面端或 Web 工作台需要让 Agent 主动操作个人飞书文档、钉钉日程、企微资料时，继续使用上游 `@deepseek-ai/dsh-feishu`、`@deepseek-ai/dsh-dingtalk`、`@deepseek-ai/dsh-wecom` 插件，与本方案的 IM 入站调度网关零耦合。
2. **个人桌面模式复用（Phase 3）**：个人模式（`~/.dsmatrix/dsh`）下无管理服务端时，可将 `packages/im-adapters` 封装为轻量标准 Cordis 插件供桌面客户端按需加载，直接驱动本机常驻 `dsh` 会话，与企业模式共用同一套四平台原生协议代码。

---

## 四、协议扩展、三态策略与数据模型（`PROTOCOL_VERSION = 18`、`Migration 41`）

### 4.1 协议类型与场景包三态策略（`packages/protocol`）

1. **平台枚举扩展**：在 `packages/protocol/src/automation.ts` 中将 `IM_PROVIDERS` 扩展为：
   ```ts
   export const IM_PROVIDERS = ['feishu', 'dingtalk', 'wecom', 'weixin'] as const
   export type ImProvider = typeof IM_PROVIDERS[number]

   export const IM_ACCOUNT_SCOPES = ['tenant', 'user'] as const
   export type ImAccountScope = typeof IM_ACCOUNT_SCOPES[number]

   export const IM_TRANSPORT_MODES = ['plugin_gateway', 'webhook'] as const
   export type ImTransportMode = typeof IM_TRANSPORT_MODES[number]

   export const IM_REPLY_BODY_MODES = ['summary', 'status_only'] as const
   export type ImReplyBodyMode = typeof IM_REPLY_BODY_MODES[number]
   ```
   `IM_PROVIDERS` 仅用于服务端与控制台 REST 契约，不进入 `DesiredState`，因此 **`PROTOCOL_VERSION` 保持 `18` 不变**，存量 `v18` 桌面端与托管容器无需协议升级。
2. **场景包三态策略（`ProfileSpec.im`）**：仿照 `ProfileSpec.workspace` 在 `packages/protocol/src/profile.ts` 中独立于 `PROFILE_KEYS` 实现校验与纯代数合并：
   ```ts
   export type ImCapabilityPolicyMode = 'enabled' | 'disabled'

   export interface ProfileImPolicySpec {
     /** 是否允许成员通过企业 IM 私聊调度个人云端工作区：'disabled' 强制禁止 > 'enabled' 允许 > undefined 继承 */
     personalDmMode?: ImCapabilityPolicyMode
     /** 是否允许成员在工作台扫码绑定个人微信（iLink）：'disabled' 强制禁止 > 'enabled' 允许 > undefined 继承（默认不开启） */
     personalWeixinMode?: ImCapabilityPolicyMode
     /** IM 终态卡片正文策略：'status_only' 严格优先于 'summary' */
     replyBodyMode?: ImReplyBodyMode
   }
   ```
   - `mergeProfiles` 单调合并规则：
     - `personalDmMode` 与 `personalWeixinMode` 按严格度 `'disabled' (2) > 'enabled' (1) > undefined (0)` 取最大值；
     - `replyBodyMode` 按严格度 `'status_only' (2) > 'summary' (1) > undefined (0)` 取最大值（均未声明时服务端回退至租户默认配置）；
     - 服务端 `composer.effectiveImPolicy(person)` 在编排器未启用或 `cloudExecutionEnabled === false` 时自动将个人私聊云端调度收窄为 `false`，在未配置 `DSMATRIX_IM_GATEWAY_URL` 时自动将 `personalWeixinEnabled` 收窄为 `false`。
   - 端侧工作台通过调用 `GET /v1/im/personal` 获取当前成员生效的个人 IM 权限、已绑定渠道账号列表与在线状态。

### 4.2 数据库增量迁移（`apps/server/src/migrations.ts` — Migration 41）

遵循 [ADR-0005](adr/0005-portable-storage-tenant-id.md)，全部语句采用 PostgreSQL 与 SQLite 可移植子集：

```sql
-- Migration 41: 统一 IM 渠道账号、多轮会话映射、一次性绑定码与群发件人白名单
CREATE TABLE IF NOT EXISTS im_channel_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  provider TEXT NOT NULL,                      -- 'feishu' | 'dingtalk' | 'wecom' | 'weixin'
  scope TEXT NOT NULL,                         -- 'tenant' | 'user'
  owner_user_id TEXT,                          -- scope='user' 时必填（归属自然人 user_id）；scope='tenant' 时为 NULL
  label TEXT NOT NULL,
  transport_mode TEXT NOT NULL,                -- 'plugin_gateway' | 'webhook'
  external_bot_id TEXT,                        -- 平台侧 Bot ID / AppID / ilink_bot_id（用于回显与防重复绑定）
  config_sealed TEXT NOT NULL,                 -- apps/server sealer 加密后的渠道凭据与非敏感参数 JSON
  cursor_json TEXT,                            -- 持久化同步游标（如微信 get_updates_buf）
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'disconnected', -- 'connected' | 'connecting' | 'disconnected' | 'error'
  last_connected_at BIGINT,
  last_error TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS im_channel_accounts_tenant_scope
  ON im_channel_accounts (tenant_id, scope, provider, enabled);
CREATE UNIQUE INDEX IF NOT EXISTS im_channel_accounts_user_provider
  ON im_channel_accounts (tenant_id, owner_user_id, provider)
  WHERE owner_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS im_chat_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  external_chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',          -- 无话题串时统一填空字符串，保障唯一索引在双引擎一致生效
  user_id TEXT NOT NULL,
  device_id TEXT,
  dsh_session_id TEXT,                         -- 首轮启动捕获后回写；/new 指令置为 NULL 开启新会话
  last_run_id TEXT,
  active_card_msg_id TEXT,                     -- 飞书/企微/钉钉当前在途进度卡片 ID
  platform_context_json TEXT,                  -- 平台回传上下文（如微信 context_token）
  platform_context_updated_at BIGINT,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS im_chat_sessions_route
  ON im_chat_sessions (tenant_id, account_id, external_chat_id, thread_id);
CREATE INDEX IF NOT EXISTS im_chat_sessions_user
  ON im_chat_sessions (tenant_id, user_id, updated_at);

CREATE TABLE IF NOT EXISTS im_bind_codes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,                     -- SHA-256 哈希，不存明文配对码
  kind TEXT NOT NULL,                          -- 'group_binding' | 'personal_identity'
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  target_kind TEXT,                            -- 'service_job' | 'computer_node'（group_binding 时必填）
  target_user_id TEXT,
  target_job_id TEXT,
  target_device_id TEXT,
  allowed_user_ids_json TEXT,
  allowed_dept_ids_json TEXT,
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  consumed_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS im_bind_codes_hash
  ON im_bind_codes (code_hash);
CREATE INDEX IF NOT EXISTS im_bind_codes_tenant_exp
  ON im_bind_codes (tenant_id, expires_at);

ALTER TABLE im_channel_bindings ADD COLUMN account_id TEXT;
ALTER TABLE im_channel_bindings ADD COLUMN allowed_user_ids_json TEXT;
ALTER TABLE im_channel_bindings ADD COLUMN allowed_dept_ids_json TEXT;

ALTER TABLE task_runs ADD COLUMN im_account_id TEXT;
ALTER TABLE task_runs ADD COLUMN im_thread_id TEXT;
```

说明：`im_channel_accounts_user_provider` 部分唯一索引在 PostgreSQL 16 与 SQLite 3.8+ 均原生受支持，确保单成员同一平台至多绑定一个个人专属账号；`im_chat_sessions.thread_id` 采用空字符串默认值替代 `NULL`，确保 PostgreSQL 与 SQLite 下唯一约束语义完全一致。

### 4.3 新增环境变量与部署编排

| 环境变量 | 所属服务 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `DSMATRIX_IM_GATEWAY_URL` | `server` | 空（未启用长连接网关） | 内部网关地址（如 `http://im-gateway:8093`） |
| `DSMATRIX_IM_GATEWAY_TOKEN` | `server` / `im-gateway` | 空（启用时必填，≥ 32 字节） | `server` 与 `im-gateway` 双向内部 Bearer 鉴权密钥 |
| `DSMATRIX_IM_GATEWAY_PORT` | `im-gateway` | `8093` | `im-gateway` 内部监听端口 |
| `DSMATRIX_IM_GATEWAY_HOST` | `im-gateway` | `0.0.0.0` | `im-gateway` 容器内监听地址 |
| `DSMATRIX_IM_SERVER_CALLBACK_URL` | `im-gateway` | `http://server:8080` | `im-gateway` 向 `server` 投递入站事件与状态的内网地址 |
| `DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS` | `server` / `im-gateway` | `100` | 单租户/单网关允许同时活跃的个人扫码渠道账号上限（防微信单出口 IP 频控） |
| `DSMATRIX_IM_GATEWAY_IMAGE` | Compose / K8s | `dsmatrix-im-gateway:latest` | `deploy/Dockerfile.im-gateway` 构建产物镜像名 |

- **Docker Compose（`deploy/docker-compose.yml`）**：新增 `im-gateway` 服务（`profiles: ["im"]`），挂载于独立双节点网段 `dsmatrix-im-net`（`server` 同步加入 `dsmatrix-im-net`）；启用 `im` Profile 时执行 `docker compose --profile web --profile browser --profile im up -d`。
- **Kubernetes 清单（`deploy/k8s/`）**：提供单副本 `Deployment`（`replicas: 1`，`strategy: Recreate` 避免滚动更新双活互踢）与配套 `NetworkPolicy`（入站仅放行 `server` Pod 访问 `8093` 端口；出站仅放行 `server:8080`、DNS `53` 与公网 `443` 端口，封锁 RFC1918 与集群内部服务网段）。

---

## 五、`packages/im-adapters` 与 `packages/im-gateway` 核心契约

### 5.1 统一适配器契约（`packages/im-adapters`）

`packages/im-adapters` 为纯 Node ESM 包（零 `electron`、零 `apps/server`、零数据库依赖），导出统一接口与四个平台适配器：

```ts
export type ImAdapterProvider = 'weixin' | 'wecom' | 'feishu' | 'dingtalk'

export interface ImAdapterCapabilities {
  readonly qrProvision: boolean
  readonly streamingEdit: boolean
  readonly interactiveButtons: boolean
  readonly typingIndicator: boolean
  readonly listGroups: boolean
  readonly maxTextBytes: number
}

export interface QrBindSession {
  readonly qrId: string
  readonly qrContent: string       // 二维码原始 URL 或票据文本，前端以本地 SVG 渲染
  readonly userCode?: string
  readonly expiresAt: number
}

export type QrBindPollResult =
  | { readonly status: 'pending' | 'scanned' }
  | { readonly status: 'expired' | 'denied'; readonly reason?: string }
  | {
      readonly status: 'confirmed'
      readonly credentials: Record<string, string>
      readonly externalBotId?: string
      readonly externalOwnerId?: string
      readonly meta?: Record<string, string>
    }

export interface NormalizedInboundEvent {
  readonly provider: ImAdapterProvider
  readonly accountId: string
  readonly kind: 'message' | 'card_action'
  readonly chatType: 'p2p' | 'group'
  readonly externalChatId: string
  readonly threadId: string
  readonly externalUserId: string
  readonly externalUnionId?: string
  readonly externalStaffId?: string
  readonly messageId: string
  readonly text: string
  readonly mentionedBot: boolean
  readonly platformContext?: Record<string, string> // 如微信 { contextToken }
  readonly cardAction?: {
    readonly approvalId: string
    readonly action: 'approve' | 'deny' | 'resume' | 'cancel' | 'answer'
    readonly note?: string
  }
  readonly occurredAt: number
}

export interface OutboundTarget {
  readonly externalChatId: string
  readonly threadId?: string
  readonly replyToMessageId?: string
  readonly platformContext?: Record<string, string>
}

export interface AccountConnection {
  sendAck(target: OutboundTarget): Promise<{ handleId?: string }>
  updateStream?(target: OutboundTarget, handleId: string, markdown: string, done: boolean): Promise<boolean>
  sendMessage(target: OutboundTarget, payload: {
    readonly title?: string
    readonly markdown: string
    readonly actionUrl?: string
    readonly buttons?: ReadonlyArray<{ readonly label: string; readonly style: 'primary' | 'danger' | 'default'; readonly value: Record<string, string> }>
  }): Promise<{ ok: boolean; messageId?: string; retryable?: boolean; errorCode?: string }>
  listGroups?(): Promise<ReadonlyArray<{ readonly chatId: string; readonly name: string }>>
  disconnect(): Promise<void>
}

export interface ImTransportAdapter {
  readonly id: ImAdapterProvider
  readonly capabilities: ImAdapterCapabilities
  startQrBind?(opts: { readonly label?: string; readonly product?: string }): Promise<QrBindSession>
  pollQrBind?(qrId: string): Promise<QrBindPollResult>
  connect(account: {
    readonly accountId: string
    readonly credentials: Record<string, string>
    readonly cursor?: Record<string, string>
  }, handlers: {
    onInbound(event: NormalizedInboundEvent): Promise<void>
    onCursor(cursor: Record<string, string>): void
    onStatus(status: 'connecting' | 'connected' | 'disconnected' | 'error', detail?: string): void
  }): Promise<AccountConnection>
  healthCheck(credentials: Record<string, string>): Promise<{
    readonly status: 'ready' | 'incomplete' | 'error'
    readonly issues: ReadonlyArray<{ readonly code: string; readonly message: string; readonly fixUrl?: string }>
  }>
}
```

### 5.2 网关内部可靠性机制（`packages/im-gateway`）

1. **账号隔离控制器池（`AccountPoolManager`）**：
   - 每个 `accountId` 持有独立的 `AbortController`、连接状态机、指数退避重连器（初始 2 秒、上限 60 秒、含随机抖动）与心跳定时器。
   - 收到凭据失效或平台明确踢线错误（如企微密钥无效、微信 `bot_token` 失效）时自动停止重试，通过 `POST /internal/im/account-status` 将账号标记为 `'error'` 并记录可读诊断原因，避免无效重试风暴。
2. **出站渲染与 Outbox 重试**：
   - 内置平台感知的 `formatMarkdownForProvider` 工具：对纯文本/弱 Markdown 平台（微信 iLink）剥离复杂表格与不支持语法，并按 `capabilities.maxTextBytes` 按自然段落切块顺序发送；
   - 网络瞬断或平台限流（`429` / `5xx`）时进入有界内存重试队列（最多重试 3 次，指数退避）；当微信 `sendmessage` 明确返回 `context_token` 失效错误时停止重试并通知控制面标记该回复待补发。
3. **游标节流回写**：微信 `getupdates` 游标（`get_updates_buf`）在收到新批次后按 5 秒节流回调 `POST /internal/im/account-cursor` 写入 `im_channel_accounts.cursor_json`，网关重启后从上次游标续拉，防止漏消息或重放历史消息。

### 5.3 控制面与 `im-gateway` 内部 HTTP 契约

全部内部请求强制校验 `Authorization: Bearer <DSMATRIX_IM_GATEWAY_TOKEN>`：

| 方向 | 端点 | 职责 |
| --- | --- | --- |
| `server` → `im-gateway` | `GET /gateway/health` | 探活与各平台适配器版本、当前活跃账号数统计 |
| `server` → `im-gateway` | `POST /gateway/qr/start` | 启动指定平台扫码会话，返回 `{ qrId, qrContent, userCode?, expiresAt }` |
| `server` → `im-gateway` | `GET /gateway/qr/poll/:qrId` | 轮询扫码结果；`confirmed` 时返回加密传输的 `credentials` 与 `externalBotId` / `externalOwnerId` |
| `server` → `im-gateway` | `POST /gateway/accounts/:id/start` | 下发单个活跃账号的解密凭据与上次游标，启动长连接 |
| `server` → `im-gateway` | `POST /gateway/accounts/:id/stop` | 立即断开指定账号连接并擦除内存凭据 |
| `server` → `im-gateway` | `POST /gateway/accounts/:id/check` | 执行 `adapter.healthCheck` 返回 `doctor` 就绪报告 |
| `server` → `im-gateway` | `GET /gateway/accounts/:id/groups` | 调用 `conn.listGroups()` 拉取机器人已加入群列表 |
| `server` → `im-gateway` | `POST /gateway/outbound/ack` / `stream` / `message` | 发送即时受理回执、刷新流式进度卡片或发送终态/审批/接管消息 |
| `im-gateway` → `server` | `GET /internal/im/bootstrap-accounts` | `im-gateway` 冷启动时拉取全部 `enabled = 1` 且 `transport_mode = 'plugin_gateway'` 的活跃账号并恢复连接 |
| `im-gateway` → `server` | `POST /internal/im/inbound` | 投递规范化的入站消息或卡片按钮回调事件 |
| `im-gateway` → `server` | `POST /internal/im/account-status` / `account-cursor` | 上报账号连接状态跃迁、最近错误与微信增量游标 |

---

## 六、控制面调度引擎、正文脱敏与安全治理（`apps/server`）

### 6.1 入站总路由状态机（`POST /internal/im/inbound`）

1. **鉴权与幂等去重**：校验 `DSMATRIX_IM_GATEWAY_TOKEN`；基于既有 `im_webhook_dedup` 表按 `(tenant_id, provider, account_id + ':' + messageId)` 执行原子防重放（10 分钟窗口）。
2. **账号与发件人身份解析**：
   - 加载 `im_channel_accounts` 确认 `enabled = 1`；
   - `scope === 'user'`：直接取 `owner_user_id` 对应自然人成员，校验 `status === 'active'` 及 `effectiveImPolicy.personalWeixinEnabled === true`；
   - `scope === 'tenant'`：
     - 先处理一次性绑定指令 `/bind <code>`（核验 `im_bind_codes` 哈希、有效期与未消费状态）：`personal_identity` 写入外部身份映射，`group_binding` 核验发件人为在职 `canManageSystem` 管理员后自动创建或更新 `im_channel_bindings`；
     - 其余请求按 `external_identities` 定位活跃自然人成员（飞书按 `union_id`，企业微信按 `userid`，钉钉按 `staffId -> unionId` 映射缓存）。
3. **短码审批与卡片按钮回调优先拦截**：
   - 收到 `kind === 'card_action'` 或匹配 `/approve <code>`、`/reject <code>`、`/answer <code> <内容>`（短码取 `approval_requests.id` 后 6 位或唯一短码，限定仅匹配当前用户待决审批）：严格校验操作人即合法审批人（`resolvePersonApprovalActor`），调用 `approvalStore.decideApproval` 完成放行/拒绝/回答，并记录 `approval.decided_via_im` 哈希链审计。
4. **内建控制命令解析**：
   - 单聊中命中 `/new`：清空 `im_chat_sessions.dsh_session_id` 与 `active_card_msg_id` 并回执「已开启新会话」；
   - 命中 `/stop`：取消 `im_chat_sessions.last_run_id` 对应的活跃运行（若已 `handed_off` 则级联取消子运行）；
   - 命中 `/status`：返回当前工作区档位（`轻量 Web` / `虚拟桌面` / `休眠中`）、活跃运行状态与排队任务数；
   - 命中 `/web`：返回 `${publicUrl}/app/` 链接。
5. **路由分发与多轮续跑**：
   - **单聊（`chatType === 'p2p'`）**：校验 `effectiveWorkspacePolicy.cloudExecutionEnabled` 与 `effectiveImPolicy.personalDmEnabled`；读取 `im_chat_sessions` 获取已有 `dsh_session_id`（首次为空），更新 `platform_context_json`（如微信最新 `context_token`）；在事务内创建 `TaskRun`（写入 `im_provider`、`im_chat_id`、`im_account_id`、`im_thread_id`、`dsh_session_id`），自动按 `defaultKind` 建区或唤醒休眠容器。
   - **群聊（`chatType === 'group'`）**：仅处理 `@机器人` 提及消息（`mentionedBot === true`）；按 `(account_id, external_chat_id)` 匹配 `im_channel_bindings`，强制校验发件人属于 `allowed_user_ids_json` 或 `allowed_dept_ids_json`（对 `service_job` 若两者均为空则允许全部在职同步成员触发；对 `computer_node` 强制至少配置一项白名单）；命中 `service_job` 时调用 `automationStore.enqueueRunForJob`，命中 `computer_node` 时调用 `automationStore.createMemberRun`。

### 6.2 回复正文提取、双向硬 DLP 与隐私隔离

1. **最终答复提取**：在 `onRunTerminal` 中，若运行状态为 `'succeeded'` 且配置允许回推正文（`replyBodyMode === 'summary'`），查询 `task_run_events`（`WHERE tenant_id = $1 AND run_id = $2 AND channel = 'ledger'`）按 `seq DESC` 定位最后一轮助手文本输出事件，提取纯文本正文；若本轮仅有交付物无正文则回退为交付物清单摘要。
2. **强制硬 DLP 脱敏**：所有通过 `im-gateway` 发出的进度提示、回复正文、错误摘要与审批原因，均在 `apps/server` 侧先经过既有 `redactText`（复用 `@dsmatrix/security-policy` 高置信度 DLP 规则）脱敏后再发出，禁止 `im-gateway` 直接读取未脱敏事件。
3. **个人隐私边界**：延续既有三员分立与个人任务隐私边界，员工通过个人 IM 或企业 IM 私聊发起的任务归属 `account_kind = 'human'`，控制台 `/admin/api/runs` 对其他管理员隐藏其 `prompt`、事件明细与回复正文；管理员审计仅记录元数据（触发渠道、状态、耗时、拦截次数与接管记录）。

### 6.3 离职级联与三员分立权限映射

1. **`offboard(userId)` 全链路联动**：成员在控制台被手动停用或通讯录同步标记离职时，`offboard(userId)` 在既有吊销步骤之外同步执行：
   - 查询该成员所有 `im_channel_accounts`（`scope = 'user'`），置 `enabled = 0, status = 'disconnected', config_sealed = ''`；
   - 异步通知 `im-gateway` 调用 `POST /gateway/accounts/:id/stop` 立即断开长连接并擦除内存凭据；
   - 清理该成员的 `im_chat_sessions` 与未消费 `im_bind_codes`，停用关联 `im_channel_bindings`；
   - 写入 `im_account.revoked_on_offboard` 哈希链审计。
2. **三员分立权限矩阵**：
   - **系统管理员（`canManageSystem`）**：配置组织级 IM 渠道账号、执行扫码建连与 `doctor` 检查、管理群聊绑定与生成群绑定码；
   - **安全管理员（`canManageSecurity`）**：配置场景包 `ProfileSpec.im` 策略（含个人微信开放范围与 `replyBodyMode`）、紧急吊销任意异常渠道账号（含强制断开个人微信账号）；
   - **审计员（`auditor`）**：只读查看渠道账号脱敏状态与全量 IM 调度/审批/接管审计日志，禁止发起扫码、创建绑定或查看个人会话正文。

---

## 七、管理控制台与员工工作台界面设计

全部前端改造严格遵循 [docs/ui-design-guide.md](ui-design-guide.md) 规范（`--dsw-*` 语义令牌、`0.5px` 中性描边、圆角阶梯、`@media (hover: hover)`、功能字重 `<= 500`、`zh`/`en` 双语、`style-src 'self'` CSP 零内联 `style` 属性），演示及占位示例企业名统一使用「迪思矩阵科技有限公司」。

### 7.1 管理控制台（`apps/console`）

1. **「IM 渠道」页（重构 `apps/console/src/page-im-bindings.ts`）**：划分为三个清晰分节：
   - **分节一：渠道接入与状态**：
     - 展示企业微信、飞书、钉钉、微信四张渠道卡片，带连接状态只读 `Tag`（`已连接` / `未配置` / `连接异常`）与模式 `Tag`（`长连接网关` / `Webhook 回退`）；
     - 飞书/企微/钉钉提供「扫码接入」与「配置凭据」R28 弹窗（二维码由本地轻量 SVG 生成器渲染至容器，无外部图片请求；展示轮询状态与重试按钮），以及行内「诊断检查（`doctor`）」操作和立即生效的启用 `Switch`（36×20）；
     - 微信卡片展示当前已绑定个人账号总数与 `DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS` 配额占用，支持安全管理员查看已绑定成员清单并一键强制断连吊销。
   - **分节二：群聊与任务绑定**：
     - 「新增群绑定」弹窗提供两种绑定方式：选定组织级渠道账号后，支持「下拉选择机器人所在群」（飞书等支持列表拉取的平台）或「生成一次性群绑定码」（展示 10 分钟倒计时与一键复制 `@机器人 /bind <code>` 指引）；
     - 目标类型收敛为「企业定时任务（`service_job`）」与「受控电脑节点（`computer_node`）」两项；选择 `computer_node` 时必填「允许触发成员 / 部门」白名单；
     - 移除原有的纯手工原始会话 ID 必填体验（仅在「高级 / Webhook 模式」下折叠保留手工录入兜底）。
   - **分节三：Webhook 兼容入口（折叠区）**：保留既有 `/v1/im/:provider/webhook` 地址展示与密钥配置状态，面向未启用 `im-gateway` 的部署环境。
2. **「场景包 → 工具与安全」页（`apps/console/src/page-profiles.ts`）**：
   - 新增「IM 会话调度」待保存表单区（与「托管工作区与浏览器」并列）：
     - 企业 IM 私聊调度云端工作区：3 项 `SegmentedControl`（`默认不开启` / `允许` / `禁止`）；
     - 允许成员扫码绑定个人微信：3 项 `SegmentedControl`（`默认不开启` / `允许` / `禁止`）；
     - IM 回复正文策略：2 项 `SegmentedControl`（`脱敏正文摘要` / `仅状态与链接`）。

### 7.2 员工工作台（`src/workbench-plugin/client`）

- 在桌面客户端与 Web 工作台的「企业工作台」侧栏扩展「IM 渠道」区块（与「执行与审批」联动）：
  - **企业 IM 状态区**：展示本组织已连通的企业微信/飞书/钉钉机器人状态；已自动匹配身份源时展示「已就绪，可直接私聊机器人」提示；未自动匹配时提供「生成个人绑定码」按钮（一次性 `/bind <code>`）。
  - **个人微信扫码绑定区**（仅当 `GET /v1/im/personal` 返回 `personalWeixinEnabled === true` 时渲染）：
    - 未绑定态：展示「扫码绑定微信」按钮，点击打开 R28 弹窗，调用 `POST /v1/im/personal/weixin/qr/start` 获取 `qrContent` 并在前端以本地 SVG 绘制二维码，轮询 `GET /v1/im/personal/weixin/qr/poll/:qrId` 实时展示 `待扫码` → `已扫码，请在手机确认` → `绑定成功`；
    - 已绑定态：展示连接状态只读 `Tag`、最近活跃时间、默认路由目标说明（个人云端工作区，自动按需升档虚拟桌面）以及带警告图标的「解除绑定」危险确认按钮。

---

## 八、涉及模块清单、分期交付计划、升级兼容与验收标准

### 8.1 涉及模块清单

| 模块 / 路径 | 变更内容 |
| --- | --- |
| `packages/im-adapters`（新建） | 纯 Node 统一 `ImTransportAdapter` 契约、微信 iLink / 企微 AI Bot WSS / 飞书 WSS+CardKit / 钉钉 Stream+AI Card 四平台原生适配器、Markdown 分片清洗器、短码解析器 |
| `packages/im-gateway`（新建） & `deploy/Dockerfile.im-gateway` | 常驻独立伴生网关服务（端口 `8093`）、`AccountPoolManager` 账号隔离池、出站 Outbox 重试队列、内部鉴权 HTTP API 与非 root 只读容器镜像 |
| `packages/protocol` | `IM_PROVIDERS` 增加 `'weixin'`、`ImAccountScope`/`ImTransportMode`/`ImReplyBodyMode`、`ProfileImPolicySpec` 独立校验与 `mergeProfiles` 纯代数合并（维持 `PROTOCOL_VERSION = 18`） |
| `apps/server` | Migration 41、`config.ts` 新增 `imGateway` 配置、`composer.effectiveImPolicy`、`/internal/im/*` 内部总线、`/admin/api/im-channels/*`、`/v1/im/personal/*`、多轮 `im_chat_sessions` 路由、内建命令与短码审批、`onRunTerminal` 正文提取与硬 DLP 脱敏、`offboard` 级联吊销与三员分立权限校验 |
| `apps/console` | 重构 `page-im-bindings.ts`（扫码建连、`doctor` 自检、群配对码与白名单）、`page-profiles.ts` 新增 `ProfileSpec.im` 三态 `SegmentedControl` 与双语文案 |
| `src/workbench-plugin` | Host 经本地控制桥转发 `/v1/im/personal/*`；Client 新增「IM 渠道」卡片与本地 SVG 扫码弹窗（兼容桌面端与 Web 工作台） |
| `deploy/` & `scripts/` | `deploy/docker-compose.yml` 与 `deploy/offline/compose.yaml` 新增 `im` Profile 与 `dsmatrix-im-net`、`deploy/k8s/` 新增单活 Deployment 与 NetworkPolicy；`scripts/check-architecture-boundaries.mjs` 与 `tsconfig.json` 纳入 `packages/im-adapters` 与 `packages/im-gateway` 纯 Node 边界校验 |

### 8.2 三阶段交付计划

| 阶段 | 交付内容 | 阶段目标 |
| --- | --- | --- |
| **Phase 1：骨架 + 微信 iLink + 企微 AI Bot + 全链路闭环** | 1. 新建 `packages/im-adapters`（契约 + `weixin-ilink` + `wecom-aibot`）与 `packages/im-gateway`（含 `Dockerfile.im-gateway` 与 `dsmatrix-im-net`）；<br>2. 落地 Migration 41、`ProfileSpec.im` 与 `apps/server` `/internal/im/inbound`、多轮续聊、内建命令、短码审批、`onRunTerminal` 脱敏正文回推及 `offboard` 吊销；<br>3. 控制台企微长连接面板与员工工作台个人微信扫码弹窗。 | 员工在工作台扫码绑定微信或在企微私聊机器人，发消息自动唤醒休眠 `web` 容器多轮对话，按需自动升档 `virtual_desktop`，完成短码/按钮审批与限时 noVNC 接管并在 IM 收到脱敏正文回复。 |
| **Phase 2：飞书 + 钉钉 + 群聊配对治理** | 1. `packages/im-adapters` 新增 `feishu-ws`（设备流扫码 + WSS + CardKit 流式卡片 + 按钮回调 + `union_id`）与 `dingtalk-stream`（Stream WSS + AI Card + `staffId -> unionId` 缓存映射）；<br>2. 控制台补齐飞书扫码建机器人、群列表下拉直选、全平台 `@机器人 /bind <code>` 群配对码、`doctor` 自检与群白名单强校验；<br>3. 保留既有 Webhook 模式兼容。 | 四大主流国内 IM 全部支持免公网 Webhook 长连接；群聊绑定彻底消除手填 ID 与无鉴权越权代理；企业定时任务告警与按需群触发闭环完备。 |
| **Phase 3：受控媒体互传与个人桌面端复用** | 1. 支持 IM 入站图片与文档经 `apps/server` 大小限制与 DLP 检查后投递至工作区，按策略回传交付文件；<br>2. 基于 `packages/im-adapters` 提供桌面客户端个人模式可选 Cordis 插件封装。 | 打通图片/文档双向流转，个人模式与企业模式共享同一套四平台原生协议适配器。 |

### 8.3 跨版本升级兼容性与灰度回退

1. **升级顺序**：先升级 `apps/server` 与 `apps/console` 完成 Migration 41 在线迁移，按需通过 `--profile im` 启用 `im-gateway` 服务；桌面客户端按常规版本窗口独立升级即可，无强制同步升级依赖（`PROTOCOL_VERSION` 维持 `18`）。
2. **存量兼容与降级**：
   - 未配置 `DSMATRIX_IM_GATEWAY_URL` 时，既有 `/v1/im/:provider/webhook` 路由与存量 `im_channel_bindings` 记录保持原样可用，控制台与工作台自动隐藏个人微信扫码与长连接面板；
   - 既有无 `account_id` 的存量 `im_channel_bindings` 在升级后归属 `webhook` 通道继续生效，管理员可按需平滑迁移至长连接账号。

### 8.4 端到端集成验收标准（禁用 Mock）

遵循仓库测试红线，全部验收均在真实 SQLite 与 PostgreSQL 双数据库、真实 `packages/im-gateway` 子进程、本地真实 HTTP/WSS 协议桩（模拟微信 iLink、企微 AI Bot WS、飞书设备流与 WS、钉钉 Stream）、真实上游 Loader 与 Playwright 浏览器下执行：

1. **架构边界与静态门禁**：`pnpm run typecheck`、`pnpm run lint`、`pnpm run check:architecture`（校验 `packages/im-adapters` 与 `packages/im-gateway` 零 `electron` 与零 `apps/server` 耦合）、`pnpm run check:console-tokens`、`pnpm run check:console` 与 `pnpm run check:empty-catch` 全量通过。
2. **协议、策略与迁移双引擎验收**：验证 `ProfileSpec.im` 三态叠加优先级与 `compose` 环境裁剪；验证 Migration 41 在 SQLite 与 PostgreSQL 均幂等执行且 `im_channel_accounts_user_provider`、`im_chat_sessions_route` 唯一约束行为一致。
3. **扫码建连、长连接隔离与离职吊销验收**：
   - 本地微信 iLink 与飞书设备流 HTTP 桩验证二维码生成、状态轮询（`pending` → `scanned` → `confirmed` / `expired`）、凭据 `sealer` 加密入库、网关重启后经 `/internal/im/bootstrap-accounts` 自动恢复连接；
   - 模拟单个账号连接异常与踢线，验证其他账号零受影响且错误状态准确回写控制台；
   - 触发 `offboard(userId)` 验证 `im-gateway` 即时调用 `disconnect()` 切断对应长连接、清空会话映射并拒绝后续消息。
4. **多轮续聊、虚拟桌面升档、审批与 DLP 验收**：
   - 验证私聊首条消息唤醒休眠 `web` 容器，第二条消息携带已捕获 `dsh_session_id` 在主 Host 延续上下文，`/new` 重置会话、`/stop` 级联中止在途运行、并发消息 FIFO 排队；
   - 验证从 IM 触发需桌面 GUI 任务时，经两阶段移交切换至 `virtual_desktop`、推送升档提示、抑制父运行失败通知、新容器无损续跑原会话；
   - 验证卡片按钮回调与 `/approve <code>` / `/reject <code>` 短码审批强身份核验（越权用户返回拒绝），限时 noVNC 接管链接仅推给合法审批人，任务终态提取的回复正文经硬 DLP 脱敏后准确回推原会话（敏感凭据被精确替换），`replyBodyMode === 'status_only'` 时不泄露正文；
   - 验证群聊 `@机器人 /bind <code>` 仅放行系统管理员、配对码单次消费防重放，未配置发件人白名单的群绑定个人目标在接口与路由层双拦截，授权群成员触发 `service_job` 与终态告警回推完整闭环。
5. **前端 Playwright 验收**：使用精确角色与语义选择器验证管理控制台「IM 渠道」扫码弹窗、`doctor` 状态展示、群配对码生成与场景包三态控件，以及员工工作台个人微信扫码绑定与解绑流程（遵守 `style-src 'self'` CSP，零控制台报错）。

---

## 九、前提条件、运维约束与工程风险

1. **企业微信单连接互斥约束**：企业微信智能机器人同一时刻仅允许单一有效 `aibot_subscribe` WebSocket 连接，重复建连会踢出先前的连接。生产部署 `packages/im-gateway` 时须保持单活部署（Docker Compose 单实例或 Kubernetes `replicas: 1` 配合 `Recreate` 策略），后续若扩展多副本分片须引入数据库行级租约锁分配 `account_id`。
2. **微信 iLink `context_token` 时效性与单出口 IP 并发风控**：微信出站 `sendmessage` 强制要求回传入站携带的 `context_token`，若长耗时任务（如多步骤虚拟桌面执行）在执行结束时该令牌已过期，出站队列停止重试并标记待补发，待用户发送任意消息续签令牌后推送或由用户在 Web 工作台 `/app/` 查看完整结果。同时，微信 iLink 属于个人扫码通道，单公网出口 IP 承载过多并发长轮询账号可能触发平台频控，须通过 `DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS` 配额与场景包三态开关按需开放，并对 `getupdates` 强制实施指数退避与熔断告警。
3. **身份源映射前提**：企业微信、飞书、钉钉单聊免绑定自动路由依赖对应平台身份源已完成通讯录同步或成员已完成一次 SSO 登录以写入 `external_identities`（未配置身份源的纯账密租户改用一次性 `/bind <code>` 绑定个人身份）。飞书同一企业主体自建应用间 `union_id` 一致，若机器人应用与身份源应用分属不同开发者主体则须复用同一自建应用；钉钉机器人回调中的 `senderStaffId` 须经 `topapi/v2/user/get` 映射为 `unionId` 并配置内存 TTL 缓存（需保证应用具备对应通讯录只读权限）。
4. **休眠唤醒与容器切档耗时特征**：休眠工作区冷启动以及 `web` 原地切换为 `virtual_desktop` 均存在数秒至十余秒的容器启停间隔；IM 端交互按受理回执、阶段卡片刷新与轮次结果推进，大体积产物下载与逐字流式交互通过卡片附带的 `/app/` 链接在 Web 工作台承接。
5. **平台底层协议演进维护边界**：四家 IM 平台的开放协议（尤其微信 iLink 与企微智能机器人长连接）可能随厂商版本迭代微调字段或错误码。所有协议细节严格收敛在 `packages/im-adapters` 内部，通过版本化的协议桩集成测试套件与 `doctor` 健康探针提前暴露兼容变化，保障 `apps/server` 与前端业务层零侵入。
