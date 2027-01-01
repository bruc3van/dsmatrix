# 统一 IM 会话调度网关、扫码建连与多渠道 Agent 协同技术方案

- 日期：2026-12-29（最近同步：2027-01-01）
- 状态：已实施（已在 `v2.3.0` 完整落地：`packages/im-adapters`、`packages/im-gateway`、`apps/server/src/im/` 与独立镜像 `dsmatrix-im-gateway`，全链路运行非 root `10001:10001`）
- `v2.3.0` 实际落地增量：除初版 `Migration 41` 外，陆续补充 `Migration 42–44` 与 `Migration 46–47`（`im_webhook_dedup` 异步状态、`im_session_queue` 重试与 `im_queue_item_id`、`im_chat_sessions.sender_subject`/`session_version`、`task_runs.im_reply_handle_json`、`im_outbound_deliveries.chat_type`、`run_input_attachments`）；新增多题交互询问 `user_question` 往返闭环（`apps/server/src/im/question-reply.ts`、`packages/protocol/src/user-questions.ts`）、入站图片与 11 类白名单办公/文本附件（`inbound-attachments.ts`、`inbound-media.ts`、`ooxml-validate.ts`），以及私有化 IM 端点 DNS 校验与 IP 钉扎防 SSRF（`packages/im-adapters/src/endpoint-guard.ts`）。
- 关联文档：[统一执行节点、Web 工作台与自主任务调度技术设计](unified-execution-and-automation-design.md)、[托管工作区弹性档位与浏览器池增量归档](workspace-tier-and-browser-pool-design-2026-12-28.md)、[企业安全护栏与网关防泄漏技术设计](security-guardrails-design.md)、[统一前端与 UI 设计规范](../ui-design-guide.md)、[ADR-0002](../adr/0002-desired-state-reconciliation.md)、[ADR-0003](../adr/0003-signatures-and-device-proof.md)、[ADR-0004](../adr/0004-hard-and-soft-controls.md)、[ADR-0005](../adr/0005-portable-storage-tenant-id.md)

---

## 一、背景、现状诊断与方案选型

### 1.1 现网实现短板剖析

现网控制面已具备基础 IM 回调网关（`apps/server/src/im-gateway.ts`）、路由处理（`apps/server/src/app.ts` `/v1/im/:provider/webhook`）与管理台绑定页面（`apps/console/src/page-im-bindings.ts`）。结合企业落地场景与源码核查，现行实现存在五项结构性短板：

1. **多类不同粒度场景混用于同一静态绑定表**：`im_channel_bindings` 同时承载个人云端工作区（`web_workspace`）、个人电脑节点（`computer_node`）与企业级受管定时任务（`service_job`）。面向全员的个人私聊入口与面向运维群的任务告警在授权主体、生命周期与维护频率上差异显著，由系统管理员逐人手工维护静态绑定记录难以在百人以上组织推广。
2. **未复用已有企业身份映射，手工录入会话 ID 成本过高**：服务端在飞书、钉钉、企业微信身份源同步与 SSO 登录阶段已将成员平台标识写入 `external_identities` 与 `users.external_id`（飞书 `union_id`、钉钉 `unionId`、企业微信 `userid`）。现行 IM 网关绕开了这套身份体系，要求管理员查询并粘贴平台底层 `chat_id` / `conversationId`；飞书回调解析仅提取 `open_id` 与 `user_id`，未关联 `union_id`。
3. **单次无上下文执行，IM 窗口缺少对话闭环**：每条入站消息均新建无 `dsh_session_id` 的独立 `TaskRun`，后续消息无法延续上文；`onRunTerminal` 回推的卡片仅包含状态、耗时、输出文件数量与 `/app/` 链接，缺少 Agent 回复正文，用户阅读结果与追问均须切回 Web 工作台；同时无头 Runner 审批路由（`POST /v1/runner/approvals`）尚未接入任何 IM 通知。
4. **群聊代理越权风险、DLP 规则缺失与审批回调断层**：`apps/server/src/app.ts` 仅在 `binding.external_user_id !== null` 时校验发件人，将未限制发件人的群聊绑定至某成员的 `web_workspace` 或 `computer_node` 时，群内任意成员均可借用该关联成员的身份与凭据执行任务。审批卡片按钮回调强制要求 `binding.external_user_id !== null`，而控制台新增/编辑弹窗未提供 `externalUserId` 输入项，导致控制台创建的绑定在点击飞书审批卡片按钮时触发 `403` 拒绝。此外，`imGateway.redactText` 当前仅加载内建高置信度规则，未接入 `approvalStore.redactText` 使用的租户自定义 DLP 规则引擎。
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

| 维度 | 方案 A：延续现行 Webhook + 静态绑定表 | 方案 B：工作区容器内嵌上游 `im-bundle` / 社区单机插件 | 方案 C：独立进程实现 OpenClaw SDK 兼容垫片加载外部插件 | 方案 D（选定）：`packages/im-adapters` 无状态驱动层 + `packages/im-gateway` 隔离传输面 + `apps/server/src/im/` 唯一控制面 |
| --- | --- | --- | --- | --- |
| **内网私有化支持** | 需暴露公网 HTTPS 回调域名与 TLS | 主动出站长连接，免公网域名 | 主动出站长连接，免公网域名 | 主动出站长连接，免公网域名；支持代理/CA 与 `endpoints` 覆盖；原生 Webhook 归一回退 |
| **休眠唤醒与虚拟桌面升档** | 支持 | 容器休眠或切档即断开长连接，无法唤醒 | 支持（独立常驻） | 支持（常驻网关与休眠工作区物理分离，会话级串行队列不阻断升档） |
| **扫码建连与四平台覆盖** | 无扫码，无微信通道 | 缺微信/企微/钉钉统一企业治理 | 覆盖四平台，支持扫码 | 覆盖微信 iLink、企微 AI Bot、飞书（含 Lark）、钉钉四平台官方协议与扫码 |
| **依赖与升级稳定性** | 零外部框架依赖 | 受单进程与上游实验 API 约束 | 强依赖 `openclaw/plugin-sdk` 内部子路径，存在上游 API 漂移风险 | 仅依赖四大平台官方稳定 HTTP/WSS 协议，驱动能力元数据化、代码薄、可审计 |
| **企业合规（DLP/审计/离职断连）** | 集中可控（缺租户自定义 DLP） | 凭据落盘本地，绕过控制面审计与 DLP | 需在垫片层二次拦截凭据与外发 | 凭据集中加密存控制面 DB，出站统一经完整 DLP 与持久 Outbox，期望态对账保证离职必断连 |
| **个人桌面端复用能力** | 无 | 仅限单机 | 桌面端承载垫片较重 | 纯 Node `packages/im-adapters` 可由个人模式薄 Cordis 插件直接复用 |

**选型结论**：采用 **方案 D**。将协议驱动抽离为纯 Node 无状态包 `packages/im-adapters`，在企业模式下由独立常驻传输面服务 `packages/im-gateway` 按期望态对账（[ADR-0002](../adr/0002-desired-state-reconciliation.md)）与租约托管长连接和扫码流程；同时消除与控制面既有文件名的混淆，将原 `apps/server/src/im-gateway.ts` 重构为 `apps/server/src/im/{store,identity,webhooks,dispatch,outbound}.ts`，将长连接入站与原生 `/v1/im/:provider/webhook` 归一到同一控制面调度引擎 `dispatch.ts`，避免维护两套并行调度栈。

### 1.4 取舍原则与范围边界

1. **聚焦「IM 会话窗口调度 Agent」**：本方案专职承担通过 IM 聊天窗口发起、续跑、审批与监控 DSMatrix Agent 任务；读取或修改 IM 内部文档、日程、网盘等数据操作继续归属端侧应用连接器（`@deepseek-ai/dsh-feishu`、`@deepseek-ai/dsh-dingtalk`、`@deepseek-ai/dsh-wecom`），两套体系凭据与职责完全独立。
2. **聚焦四家官方协议通道**：仅纳入具备官方开放协议的 4 个核心渠道（微信 iLink、企业微信 AI Bot WSS、飞书含 Lark WSS+CardKit、钉钉 Stream+AI Card）及既有 Webhook 兜底；剔除基于非官方逆向、桌面 Hook 或高封号风险的通道（如 OneBot/NapCat Hook、非官方 Web 协议、AppleScript 操控客户端）。
3. **坚持企业权限不可旁路**：剔除社区单机插件中允许在聊天窗自由切换工作目录（`/cd`）、修改上游模型密钥（`/key`）或越权切换未授权模型的指令；IM 窗口发起的所有运行严格服从控制面 `composeForRun` 场景包交集裁剪、安全护栏、完整 DLP 与配额规则；IM 侧身份绑定写入独立表 `im_user_links`，不污染企业 SSO 与通讯录同步权威表 `external_identities`。
4. **零上游补丁与零协议破坏**：保持 `upstream/deepseek-harness` 只读子模块策略（`upstream-patches/` 新增补丁数为 `0`），不扩展 `DesiredState` 闭世界结构，`PROTOCOL_VERSION` 维持 `18`，数据库增量顺延至单一 `Migration 41`。

---

## 二、总体架构、隔离网络与四层职责边界

### 2.1 总体架构图

```mermaid
flowchart TB
  subgraph Channels["外部 IM 平台（长连接 / Webhook）"]
    IM["微信 iLink / 企微 AI Bot / 飞书（含 Lark） / 钉钉 / 未来渠道"]
  end

  subgraph L1["层 1：packages/im-adapters（纯 Node 无状态驱动层）"]
    DRV["ImChannelDriver 注册表（capabilities / provision / connect / deliver / doctor）"]
    NET["出站代理与证书透传（HTTPS_PROXY / NO_PROXY / NODE_EXTRA_CA_CERTS / endpoints）"]
    DRV --- NET
  end

  subgraph L2["层 2：packages/im-gateway（隔离常驻传输面，8093，dsmatrix-im-net）"]
    REC["期望态对账与租约分片池（20s reconcile + wake 唤醒）"]
    DEL["出站投递执行器（ReplyHandle 路由 / 主动推送降级）"]
    REC --- DRV
    DEL --- DRV
  end

  subgraph L3["层 3：apps/server/src/im/（唯一控制面调度与合规中枢）"]
    WH["webhooks.ts（验签解密归一至 CanonicalInboundEvent）"]
    ENG["dispatch.ts + identity.ts（唯一入站状态机 / im_user_links / im_session_queue）"]
    OUT["outbound.ts（完整 DLP 脱敏 / im_outbound_deliveries 持久 Outbox）"]
    STORE["store.ts（Migration 41 双库存储层）"]
    WH --> ENG
    ENG --> OUT
    ENG --- STORE
    OUT --- STORE
  end

  subgraph L4["层 4：执行面与双端前端"]
    RUN["TaskRun / Web 与 virtual_desktop 升档 / Runner（complete 上报 assistantReplyText）"]
    UI["apps/console + workbench-plugin + UserControlBridge（Web / Desktop）"]
  end

  IM <-->|"出站长连接 / 扫码建连"| L2
  IM -->|"Webhook 回退"| WH
  L2 <-->|"内部 Bearer 鉴权 HTTP（reconcile / inbound / status / deliver）"| L3
  ENG <--> RUN
  OUT <--> RUN
  L3 <--> UI
```

### 2.2 四层职责与边界约束

| 层级 | 包 / 目录 | 职责 | 严禁越界事项 |
| --- | --- | --- | --- |
| **驱动层** | `packages/im-adapters` | 封装各平台协议建连、入站标准化、按 `ImChannelCapabilities` 降级渲染与 `doctor` 检查；支持 `HTTPS_PROXY`/`NO_PROXY`/`NODE_EXTRA_CA_CERTS` 与可选 `endpoints` 覆盖。 | 禁止依赖 `electron`、`apps/server`、数据库、`@deepseek-ai/*`；不持有业务路由与持久化状态。 |
| **传输网关层** | `packages/im-gateway` | 托管长连接账号与短生命周期扫码会话；按期望态对账与租约管理连接启停；执行单次出站投递并返回精确结果码（`sent` / `retryable` / `context_expired` / `permanent_error`）。 | 禁止直连 DB、LiteLLM 与工作区容器；禁止落盘凭据；不保存业务排队或审批决策逻辑。 |
| **控制面调度层** | `apps/server/src/im/`（替代原 `im-gateway.ts`） | 唯一入站调度引擎（同时承接长连接与 Webhook）；`im_user_links` 身份解析与三员门禁；`im_session_queue` 串行队列；全量审批/接管/升档/终态通知编排；完整 DLP 脱敏；持久 Outbox 与审计。 | 禁止将未脱敏文本送出至网关；禁止 IM 绑定写回 IdP 权威表 `external_identities`。 |
| **执行面与前端** | `packages/protocol`、`packages/runner`、`packages/enterprise-host-plugin`、`src/pro`、`src/workbench-plugin`、`apps/console` | 执行面在 `complete()` 显式上报本轮纯文本摘要 `assistantReplyText`；双端 `UserControlBridge` 统一转发 `/v1/im/personal/*`；控制台与工作台按驱动能力元数据与三态策略渲染。 | 禁止修改 `upstream/deepseek-harness` 补丁；禁止扩展 `DesiredState` 闭世界字段；禁止 HTML 内联 `style`。 |

### 2.3 网络平面、安全隔离与私有化代理支持

对齐 `deploy/docker-compose.yml` 现有容器隔离体系（`orchestrator` 端口 `8091`、`browser-pool` 端口 `8092`），新增可选 Compose profile `im` 与隔离服务 `im-gateway`：

1. **独立双节点桥接网络（`dsmatrix-im-net`）**：
   - 在 `deploy/docker-compose.yml` 与 `deploy/offline/compose.yaml` 中新增标准桥接网络 `dsmatrix-im-net`（仅连接 `server` 与 `im-gateway`，不映射宿主机端口）。
   - `im-gateway` 不接入 `dsmatrix-backend-net`（物理隔绝 PostgreSQL 与 LiteLLM），不接入 `dsmatrix-exec-net`（隔绝工作区容器与无头 Runner），不接入 `dsmatrix-app-net`（隔绝编排器）。
   - 容器运行时遵循最小权限配置：`read_only: true`（仅挂载受限 `tmpfs: /tmp`）、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、非 root 运行用户与 `pids_limit: 256`。
2. **双向鉴权与凭据托管**：
   - `server` 与 `im-gateway` 之间统一采用 `Authorization: Bearer <DSMATRIX_IM_GATEWAY_TOKEN>`（长度 ≥ 32 字节）双向鉴权。
   - 所有 IM 渠道敏感凭据（`bot_token`、`Bot Secret`、`AppSecret`、`ClientSecret`）由 `apps/server` 经 `sealer` 加密存储于数据库 `im_channel_accounts.config_sealed`；`im-gateway` 无本地持久化凭据文件，仅在内存中为已认领租约的活跃账号持有解密后的瞬态凭据，账号停用、解绑、租约失活或成员离职时立即调用 `disconnect()` 释放连接并擦除内存引用。
3. **期望态对账与租约分片保障**：
   - `apps/server` 支持多副本水平扩展；`im-gateway` 通过 `im_channel_accounts` 上的 `pool_tag`、`revision`、`lease_owner`、`lease_expires_at` 实现单活租约认领与续租。默认单副本运行即可规避企微/飞书多连接互踢；后续若按多出口 IP 池横向扩容，仅需增配部署副本与 `DSMATRIX_IM_GATEWAY_POOL_TAG`。
4. **出站代理、自定义根 CA 与私有化端点**：
   - `packages/im-adapters` 内置统一 HTTP/WSS 传输层，读取 `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY`、`NODE_EXTRA_CA_CERTS`（容器环境可挂载 `DSMATRIX_TLS_CA_FILE` 并映射至 `NODE_EXTRA_CA_CERTS`）；
   - 账号配置支持可选 `endpoints` 覆盖（如私有化飞书/钉钉/企微域名、Lark 国际版域名与本地协议桩测试地址）。

### 2.4 双账号作用域模型

| 维度 | 组织级统一渠道账号（`scope = 'tenant'`） | 个人专属渠道账号（`scope = 'user'`） |
| --- | --- | --- |
| **适用平台** | 企业微信（AI Bot）、飞书/Lark（企业机器人）、钉钉（企业机器人） | 微信（iLink 个人号），以及租户显式放行的个人独立机器人 |
| **配置与扫码主体** | 系统管理员（控制台「IM 渠道」页） | 员工本人（Web 工作台 `/app/` 或桌面客户端「企业工作台 → IM 渠道」） |
| **接入方式** | 管理员复用身份源应用凭据、填入应用凭据或扫码创建授权，一次接入全员共享 | 员工在工作台扫描二维码完成个人授权，凭据归属 `owner_user_id` |
| **入站发件人映射** | 单聊优先查 `im_user_links`，未命中只读查 `external_identities`（未接通讯录时通过一次性 `/bind <code>` 写 `im_user_links`）；群聊按白名单鉴权 | 该 `account_id` 唯一绑定 `owner_user_id`，入站消息直接归属该成员本人 |
| **支持路由目标** | 员工个人 `web_workspace` / `computer_node`（单聊）；企业 `service_job` 与白名单 `computer_node`（群聊） | 仅路由至 `owner_user_id` 本人的 `web_workspace`（可自动升档 `virtual_desktop`） |
| **离职/停用回收** | 随成员 `offboard(userId)` 拒绝该成员入站路由并清理 `im_chat_sessions`、`im_session_queue`、`im_user_links` | 随成员 `offboard(userId)` 立即置 `revoked_at`、递增 `revision`、擦除 `config_sealed` 并触发对账断连；重绑分配新 `account_id` |

### 2.5 四大平台原生协议能力矩阵

| 平台 | 扫码 / 建连方式 | 长连接接收机制 | 出站与流式呈现 | 审批与提问交互 | 关键协议约束 |
| --- | --- | --- | --- | --- | --- |
| **微信（`weixin`）** | `GET https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3` + `GET /ilink/bot/get_qrcode_status`（`wait` → `scaned` → `confirmed` 拿 `bot_token` 与 `ilink_bot_id`） | `POST /ilink/bot/getupdates`（35 秒 HTTP 长轮询，持久化 `get_updates_buf` 游标） | `POST /ilink/bot/sendtyping` 输入态提示；`POST /ilink/bot/sendmessage` 清洗 Markdown 后按字节分片发送 | 全动作短码（`/approve`、`/reject`、`/answer`、`/resume`、`/cancel`）+ 认证 noVNC 链接 | 出站 `sendmessage` 须原样回传对应 `replyHandle`（`context_token`），失效时返回 `context_expired` 由持久 Outbox 转 `waiting_context`；请求头携带 `AuthorizationType: ilink_bot_token` 与 `Authorization: Bearer <bot_token>` |
| **企业微信（`wecom`）** | 企业微信智能机器人（API 长连接模式）获取 `Bot ID` + `Secret`，支持扫码快捷引导与手工录入双入口 | `wss://openws.work.weixin.qq.com`，建连后发 `aibot_subscribe` 鉴权，每 30 秒 `ping`/`pong` 保活，接收 `aibot_msg_callback` 与 `aibot_event_callback` | `aibot_respond_msg`（绑定入站 `headers.req_id`，`stream.content` 每次发送全量累计文本，`finish: false -> true`）；`req_id` 失效或无入站帧时自动切换 `aibot_send_msg` 主动推送 | 模板卡片按钮事件（`aibot_event_callback`）+ 全动作短码双轨；认证 noVNC 链接 | 单机器人同一时刻仅允许一个有效长连接，重复订阅踢出旧连接（由 DB 租约保障单活）；发件人 `userid` 直接对齐身份源 `external_identities` |
| **飞书 / Lark（`feishu`）** | **双入口**：优先支持「复用已有飞书/Lark 身份源应用凭据」；同时支持官方设备流 `POST /oauth/v1/app/registration`（`action=begin/poll`），并依据 `tenant_brand` 自动识别并切至 `feishu` 或 `lark` 域名 | 官方 WebSocket 长连接接收 `im.message.receive_v1` 与 `card.action.trigger` | 入站添加处理中 Reaction；CardKit / Interactive 卡片原地流式刷新 | 交互卡片按钮回调（`card.action.trigger`）+ 全动作短码双轨；认证 noVNC 链接 | 上游 `app/registration` 使用 `archetype=PersonalAgent` 且 `createOnly=true`（每次创建新应用），企业部署推荐优先复用同一主体自建应用以保证 `union_id` 一致；回调提取 `sender.sender_id.union_id` 与 `chat_type`（`p2p`/`group`） |
| **钉钉（`dingtalk`）** | 开放平台应用凭据（`Client ID` + `Client Secret`），支持一键复用身份源凭据与引导配置 | 官方 Stream WebSocket 长连接（`dingtalk-stream` 协议 + 心跳重连） | 有时效的 `sessionWebhook` 快速回复 + AI Card 动态流式更新（创建失败或过期自动降级开放平台主动消息接口） | AI Card 回调 / 全动作短码双轨；认证 noVNC 链接 | 回调优先读取 `senderUnionId`，缺失时回退 `topapi/v2/user/get` 将 `senderStaffId` 映射至 `unionId` 并写入 `im_user_links` 缓存 |

---

## 三、核心用户使用动线

### 3.1 动线一：管理员一次接入与策略治理

1. **前置身份同步**：管理员在「身份源」页（`apps/console/src/page-identity.ts`）接入企业微信、飞书或钉钉身份源并完成通讯录同步（如「迪思矩阵科技有限公司」组织架构同步），成员平台标识自动写入 `external_identities`。
2. **渠道可视化接入**：管理员进入控制台「IM 渠道」页（重构自 `apps/console/src/page-im-bindings.ts`），选择目标平台：
   - 飞书/Lark 推荐选择「复用身份源应用凭据」（保证 `union_id` 主体一致与免新建应用），也可选择「扫码一键创建机器人」（基于 `app/registration` 设备流，自动识别 `feishu`/`lark` 品牌）；
   - 企业微信引导开启智能机器人长连接模式并填入 `Bot ID` + `Secret`（或走扫码快捷授权）；
   - 钉钉支持一键复用身份源 `Client ID` / `Client Secret` 开启 Stream 长连接；
   - 微信无需管理员配置应用密钥，管理员仅需决定是否启用该渠道及开放给哪些场景包。
3. **期望态下发与一键自检（`doctor`）**：保存后服务端加密落库、递增 `revision` 并向 `im-gateway` 发送非阻塞 `/gateway/wake` 唤醒（即使唤醒丢失，20 秒内周期对账仍强制收敛）。页面展示实时连接状态、租约归属与 `doctor` 检查项（凭据校验、所需权限/事件订阅完整性、心跳延迟、最近错误码）。
4. **场景包三态授权**：管理员在「场景包 → 工具与安全」中配置 `ProfileSpec.im` 全部 3 项三态策略（个人私聊开关、个人微信扫码绑定开关、回复正文策略，每项均保留「默认/继承」选项），并与 `ProfileSpec.workspace` 策略联动生效。

### 3.2 动线二：员工私聊零绑定多轮对话 → 轻量 Web → 自动拉起虚拟桌面

```mermaid
sequenceDiagram
  participant User as 员工（微信/企微/飞书/钉钉私聊）
  participant GW as packages/im-gateway
  participant Server as "控制面（apps/server/src/im）"
  participant Web as 轻量 web 容器
  participant VD as "虚拟桌面容器（virtual_desktop）"

  User->>GW: 1. 私聊发送指令
  GW->>Server: 2. POST /internal/im/inbound（CanonicalInboundEvent）
  Note over Server: 幂等去重 -> 解析活跃自然人成员 -> 角色/策略门禁<br/>锁 im_chat_sessions；在途则写入 im_session_queue，空闲则创建 TaskRun
  Server->>GW: 3. POST /gateway/deliver（即时受理回执 / 首帧进度卡片）
  Server->>Web: 4. 唤醒休眠 web 容器并派发 TaskRun（续跑或新会话）
  Note over Web: 日常问答/代码/文档在 web 执行；网页访问走 browser-pool
  Web->>Server: 5. 遇桌面 GUI / 登录需求，调用 POST /v1/workspace/escalate
  Note over Server: task_runs 无排队阻塞；复制 im_account_id/im_thread_id/im_session_id<br/>原子切换 im_chat_sessions.active_run_id = resumeRunId
  Server->>GW: 6. POST /gateway/deliver（刷新进度：正在升级至云端虚拟桌面）
  Server->>VD: 7. 两阶段移交：同卷（/data/workspace）替换容器并派发 escalation_resume
  Note over VD: 主 Host 就绪后在原 dsh_session_id 加载 cua-driver-mcp 续跑
  VD->>Server: 8. 触发高危工具审批或 request_human_takeover
  Server->>GW: 9. 经完整 DLP + Outbox 私聊推送审批卡片/短码或认证 noVNC 链接
  User->>GW: 10. 点击审批按钮 / 回复短码 / 登录企业 Web 后打开 noVNC 恢复
  GW->>Server: 11. 校验本人身份 -> 推进审批或切断 VNC 隧道
  VD->>Server: 12. complete() 显式上报 assistantReplyText（端侧基础脱敏，上限 16 KiB）
  Server->>GW: 13. 二次完整 DLP -> 写 Outbox -> 投递正文与 /app/ 链接
  Note over Server: 事务更新 dsh_session_id / 清空 active_run_id / 出队 im_session_queue
  GW-->>User: 14. 在 IM 聊天窗呈现完整答复与跨端入口
```

具体交互细则：

1. **零配置开聊与工作台扫码绑定**：
   - 使用企业微信、飞书、钉钉的员工直接私聊企业机器人即可对话；仅使用账密/OIDC 登录的租户，员工在 Web/桌面工作台点击「绑定企业 IM」生成一次性 6 位绑定码，私聊机器人发送 `/bind <code>` 完成身份关联（仅写入 `im_user_links`）。
   - 使用个人微信的员工在 Web 工作台（`/app/`）或桌面客户端打开「企业工作台 → IM 渠道」，点击「扫码绑定微信」，用手机微信扫描界面渲染的纯 DOM SVG 二维码并确认，即由常驻 `im-gateway` 托管其 iLink 长轮询连接。
2. **多轮上下文、串行排队与受控斜杠命令**：
   - 同一 `im_chat_sessions` 同时至多存在 1 个活跃 `TaskRun`（`active_run_id`）。
   - 首轮运行完成时捕获 `dsh_session_id` 并写回 `im_chat_sessions`；后续消息自动携带 `dsh_session_id` 延续上下文。若用户在 Web 端删除了该会话或工作区设备已重建（`session_catalog` 查无有效记录或 `device_id` 不一致），控制面自动清空旧 `dsh_session_id` 开启新会话并在回执中注明。
   - 在途期间的新消息写入 `im_session_queue`（每会话上限 10 条，FIFO 顺序），**不提前写入 `task_runs`**，避免并发会话分裂及阻断正在执行的任务升档 `virtual_desktop`；上一轮终态后由控制面原子出队并派发下一轮。
   - 内建 4 条控制命令：`/new`（清空映射开启新会话）、`/stop`（级联中止 `active_run_id` 及 `handed_off` 子链，并清空该会话 `im_session_queue`）、`/status`（展示当前工作区档位、活跃任务与排队数）、`/web`（返回 `/app/` 工作台直达链接）。
3. **自动拉起虚拟桌面与审批/接管闭环**：
   - 触发桌面 GUI 或登录需求时复用 `POST /v1/workspace/escalate` 两阶段移交链路：父运行置为 `handed_off`（抑制误报失败通知），同卷原地切换至 `virtual_desktop` 容器并在原 `dsh_session_id` 上无损续跑。
   - 审批与接管支持双轨回复：飞书与企微支持卡片按钮点击，全部平台（含微信）均支持全动作短码：`/approve <code>`、`/reject <code>`、`/answer <code> <回复内容>`、`/resume <code>`、`/cancel <code>`。
   - 遇到验证码或登录时向合法审批人私聊推送标准受保护 noVNC 地址（`${publicBase}/v1/computer-nodes/${deviceId}/vnc?approvalId=${approvalId}`），浏览器打开时校验企业 Web 登录态与 `canAccessTakeoverVnc` 权限，不在聊天记录中写入免登 `ticket`。
4. **回复正文回推、跨端切入与成本回收**：
   - 执行面在 `complete()` 上报 `assistantReplyText` 后，`onRunTerminal` 经完整 DLP 脱敏并按 `replyBodyMode` 写入持久 Outbox 回推原 IM 会话（超长正文截断并附输出文件数量与 `/app/` 全文链接；微信 `context_token` 失效时转为 `waiting_context` 待续签补发）。
   - IM 触发的会话与 Web 工作台共享 `<deviceDshHome>/sessions` 目录，员工随时可点链接在 Web 工作台接管同一会话。
   - 静默超过 `vdIdleDemoteMinutes` 后虚拟桌面自动降档回轻量 `web`；工作区持续闲置后休眠归零，持久卷与 `im_chat_sessions` 映射保持完整。

### 3.3 动线三：团队群聊与企业定时任务（服务账号）受控联动

1. **作用域严格收敛**：控制台「群聊与任务绑定」仅关联组织级账号（`scope = 'tenant'`），允许绑定两类目标：
   - **企业定时任务（`service_job`，服务账号执行）**：群内接收告警与执行结果通知。定时调度触发的运行遵循 `scheduled_jobs.notify_policy`；群内 `@机器人` 手动触发的运行（`trigger_kind === 'im'`）在终态时无论成功或失败均向触发群回推结果。
   - **受控专职电脑节点（`computer_node`）**：必须配置非空的允许触发成员列表（`allowed_user_ids_json`）或部门列表（`allowed_dept_ids_json`）。
   - **硬性阻断规则**：接口保存校验层与入站路由层双重禁止将无发件人白名单的群聊绑定至个人 `web_workspace` 或 `computer_node`。
   - **防提示词注入约束**：`im_channel_bindings.allow_prompt_override` 默认为 `0`，群触发 `service_job` 固定沿用 `job.prompt`；仅当管理员显式开启 `allow_prompt_override = 1` 时，才将发件人群消息正文封装在显式边界内作为附加执行上下文传入。
2. **零手填 ID 绑定动线**：
   - **方式 A（群内一次性配对码，全平台通用）**：管理员在控制台创建绑定目标并点击「生成群绑定码」（10 分钟有效、单次消费），将企业机器人拉进目标群后由管理员发送 `@机器人 /bind <code>`。服务端核验发件人对应具有 `canManageSystem` 权限的在职自然人管理员后，自动记录该群 `external_chat_id` 并回执绑定成功。
   - **方式 B（群列表直选，支持 `listGroups` 的平台优先）**：控制台调用 `GET /admin/api/im-channels/:accountId/chats`，利用平台凭据拉取机器人已加入群的名称与 `chat_id` 供管理员下拉选择。

### 3.4 动线四：与端侧应用连接器及个人桌面模式的协作边界

1. **端侧应用连接器**：员工主动操作个人飞书文档、钉钉日程、企微资料时继续使用上游 `@deepseek-ai/dsh-feishu`、`@deepseek-ai/dsh-dingtalk`、`@deepseek-ai/dsh-wecom` 插件，与本方案 IM 入站调度网关零耦合。
2. **个人桌面模式复用（后续可选增量）**：个人模式（`~/.dsmatrix/dsh`）无管理服务端时，可将纯 Node `packages/im-adapters` 封装为轻量标准 Cordis 插件供桌面客户端按需加载，直接驱动本机常驻 `dsh` 会话。

---

## 四、协议扩展、三态策略与数据模型（`PROTOCOL_VERSION = 18`、`Migration 41`）

### 4.1 协议类型与场景包三态策略（`packages/protocol`）

1. **平台与运行契约扩展**（`packages/protocol/src/automation.ts`）：
   ```ts
   export const IM_PROVIDERS = ['feishu', 'dingtalk', 'wecom', 'weixin'] as const
   export type ImProvider = typeof IM_PROVIDERS[number]

   export const IM_ACCOUNT_SCOPES = ['tenant', 'user'] as const
   export type ImAccountScope = typeof IM_ACCOUNT_SCOPES[number]

   export const IM_TRANSPORT_MODES = ['plugin_gateway', 'webhook'] as const
   export type ImTransportMode = typeof IM_TRANSPORT_MODES[number]

   export const IM_REPLY_BODY_MODES = ['summary', 'status_only'] as const
   export type ImReplyBodyMode = typeof IM_REPLY_BODY_MODES[number]

   export interface RunnerCompleteRequest {
     dshSessionId?: string
     exitCode: number | null
     exitSignal: string | null
     timedOut: boolean
     cancelled: boolean
     finalReason?: string
     errorSummary?: string
     /** 本轮最终助手回复纯文本摘要（端侧基础脱敏并限长 16 KiB，服务端二次经完整 DLP 脱敏） */
     assistantReplyText?: string
   }
   ```
   上述枚举与可选字段不进入 `DesiredState` 闭世界结构，**`PROTOCOL_VERSION` 维持 `18` 不变**。`assistantReplyText` 由 `packages/enterprise-host-plugin/src/host-session-runner.ts` 与 `packages/runner/src/device-executor.ts` 在监听本轮 `assistant/message` 事件时直接从 `message.content` 的 `text` 块抽取并随 `complete()` 同步提交，规避 `task_run_events` 异步刷盘时序问题及 60 KB `clampEventPayload` 截断导致正文丢失。
2. **场景包三态策略（`ProfileSpec.im`）**：仿照 `ProfileSpec.workspace` 在 `packages/protocol/src/profile.ts` 中独立于 `PROFILE_KEYS` 实现校验与纯代数合并：
   ```ts
   export type ImCapabilityPolicyMode = 'enabled' | 'disabled'

   export interface ProfileImPolicySpec {
     /** 成员经企业 IM 私聊调度个人云端工作区：'disabled' > 'enabled' > undefined（继承） */
     personalDmMode?: ImCapabilityPolicyMode
     /** 成员在工作台扫码绑定个人微信（iLink）：'disabled' > 'enabled' > undefined（默认不开启） */
     personalWeixinMode?: ImCapabilityPolicyMode
     /** IM 终态卡片正文策略：'status_only' > 'summary' > undefined（继承租户默认） */
     replyBodyMode?: ImReplyBodyMode
   }
   ```
   - `mergeProfiles` 单调合并规则：
     - `personalDmMode` 与 `personalWeixinMode` 按严格度 `'disabled' (2) > 'enabled' (1) > undefined (0)` 取最大值；
     - `replyBodyMode` 按严格度 `'status_only' (2) > 'summary' (1) > undefined (0)` 取最大值（均未声明时服务端回退至租户默认配置）；
     - 服务端 `composer.effectiveImPolicy(person)` 在编排器未启用或 `cloudExecutionEnabled === false` 时将个人私聊云端调度收窄为 `false`，在未配置 `DSMATRIX_IM_GATEWAY_URL` 时将 `personalWeixinEnabled` 收窄为 `false`。
   - 端侧工作台通过 `GET /v1/im/personal` 获取当前成员生效的个人 IM 权限、已绑定渠道账号列表与在线状态。

### 4.2 数据库增量迁移（`apps/server/src/migrations.ts` — Migration 41）

遵循 [ADR-0005](../adr/0005-portable-storage-tenant-id.md)，全部语句采用 PostgreSQL 与 SQLite 可移植子集：

```sql
-- Migration 41: 统一 IM 渠道账号与租约、独立身份映射、串行会话队列、持久 Outbox 与安全治理
CREATE TABLE IF NOT EXISTS im_channel_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  provider TEXT NOT NULL,                      -- 'feishu' | 'dingtalk' | 'wecom' | 'weixin'
  scope TEXT NOT NULL,                         -- 'tenant' | 'user'
  owner_user_id TEXT,                          -- scope='user' 时必填（归属自然人 user_id）
  label TEXT NOT NULL,
  transport_mode TEXT NOT NULL,                -- 'plugin_gateway' | 'webhook'
  external_bot_id TEXT,                        -- 平台侧 Bot ID / AppID / ilink_bot_id
  config_sealed TEXT NOT NULL,                 -- apps/server sealer 加密后的凭据、代理端点与参数 JSON
  cursor_json TEXT,                            -- 持久化同步游标（如微信 get_updates_buf）
  enabled INTEGER NOT NULL DEFAULT 1,
  revision BIGINT NOT NULL DEFAULT 1,          -- 期望态修订号，配置变更/停用/吊销时递增
  pool_tag TEXT NOT NULL DEFAULT 'default',    -- 网关分片池标签（支持多出口 IP 池扩容）
  lease_owner TEXT,                            -- 当前持有长连接的 im-gateway instanceId
  lease_expires_at BIGINT,                     -- 租约过期时间戳（毫秒）
  status TEXT NOT NULL DEFAULT 'disconnected', -- 'connected' | 'connecting' | 'disconnected' | 'error'
  last_connected_at BIGINT,
  last_error TEXT,
  revoked_at BIGINT,                           -- 离职或解绑时间戳；非空时视为已吊销历史记录
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS im_channel_accounts_reconcile
  ON im_channel_accounts (tenant_id, transport_mode, pool_tag, enabled, revoked_at);
CREATE UNIQUE INDEX IF NOT EXISTS im_channel_accounts_user_active
  ON im_channel_accounts (tenant_id, owner_user_id, provider)
  WHERE owner_user_id IS NOT NULL AND revoked_at IS NULL;

-- 独立于 IdP 权威表 external_identities 的 IM 侧身份映射表
CREATE TABLE IF NOT EXISTS im_user_links (
  tenant_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  external_subject TEXT NOT NULL,              -- /bind 绑定的平台标识或钉钉 staffId
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,                        -- 'bind_code' | 'staff_map'
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, provider, external_subject)
);
CREATE INDEX IF NOT EXISTS im_user_links_user
  ON im_user_links (tenant_id, user_id);

CREATE TABLE IF NOT EXISTS im_chat_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  external_chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',          -- 无话题串统一填空字符串，保障双引擎唯一索引语义一致
  user_id TEXT NOT NULL,
  device_id TEXT,
  dsh_session_id TEXT,                         -- 终态成功捕获后回写；/new 或会话已删时置 NULL
  active_run_id TEXT,                          -- 当前在途唯一 TaskRun ID（升档时原子切至 resumeRunId）
  last_run_id TEXT,
  reply_handle_json TEXT,                      -- 最新入站 ReplyHandle（req_id / context_token / session_webhook）
  reply_handle_expires_at BIGINT,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS im_chat_sessions_route
  ON im_chat_sessions (tenant_id, account_id, external_chat_id, thread_id);
CREATE INDEX IF NOT EXISTS im_chat_sessions_user
  ON im_chat_sessions (tenant_id, user_id, updated_at);

-- 每会话串行 FIFO 待执行队列（在途期间不写入 task_runs，避免阻塞 workspace escalate）
CREATE TABLE IF NOT EXISTS im_session_queue (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  reply_handle_json TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS im_session_queue_fifo
  ON im_session_queue (tenant_id, session_id, created_at, id);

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
  allow_prompt_override INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  consumed_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS im_bind_codes_hash
  ON im_bind_codes (code_hash);
CREATE INDEX IF NOT EXISTS im_bind_codes_tenant_exp
  ON im_bind_codes (tenant_id, expires_at);

-- 持久化出站 Outbox（支持退避重试与微信 context_token 失效后 waiting_context 续签补发）
CREATE TABLE IF NOT EXISTS im_outbound_deliveries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,                    -- '' 表示旧 Webhook 通道
  provider TEXT NOT NULL,
  external_chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  kind TEXT NOT NULL,                          -- 'ack' | 'progress' | 'approval' | 'takeover' | 'run_result' | 'notice'
  envelope_json TEXT NOT NULL,                 -- 经完整 DLP 脱敏后的 SemanticOutboundEnvelope JSON
  reply_handle_json TEXT,
  status TEXT NOT NULL,                        -- 'pending' | 'retrying' | 'waiting_context' | 'sent' | 'dead'
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  sent_at BIGINT
);
CREATE INDEX IF NOT EXISTS im_outbound_deliveries_due
  ON im_outbound_deliveries (tenant_id, status, next_attempt_at);
CREATE INDEX IF NOT EXISTS im_outbound_deliveries_session
  ON im_outbound_deliveries (tenant_id, session_id, status);

-- 重建 im_channel_bindings 唯一索引以兼容多机器人同群与 Webhook 向长连接迁移
ALTER TABLE im_channel_bindings ADD COLUMN account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE im_channel_bindings ADD COLUMN allowed_user_ids_json TEXT;
ALTER TABLE im_channel_bindings ADD COLUMN allowed_dept_ids_json TEXT;
ALTER TABLE im_channel_bindings ADD COLUMN allow_prompt_override INTEGER NOT NULL DEFAULT 0;
DROP INDEX IF EXISTS im_channel_bindings_route;
CREATE UNIQUE INDEX IF NOT EXISTS im_channel_bindings_account_route
  ON im_channel_bindings (tenant_id, provider, account_id, external_chat_id);

ALTER TABLE task_runs ADD COLUMN im_account_id TEXT;
ALTER TABLE task_runs ADD COLUMN im_thread_id TEXT;
ALTER TABLE task_runs ADD COLUMN im_session_id TEXT;
ALTER TABLE task_runs ADD COLUMN final_reply_text TEXT;

ALTER TABLE approval_requests ADD COLUMN short_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS approval_requests_pending_code
  ON approval_requests (tenant_id, short_code)
  WHERE status = 'pending' AND short_code IS NOT NULL;
```

关键约束说明：
- `im_channel_accounts_user_active` 仅约束 `revoked_at IS NULL` 的活跃个人账号；成员离职或解绑时将旧记录置 `enabled = 0, config_sealed = '', revoked_at = now, revision = revision + 1`，后续复职或重绑创建新 `id`，保障历史审计记录与会话映射隔离。
- `im_channel_bindings_account_route` 包含 `account_id`（存量记录默认 `''`），支持同群并存多个机器人账号及 Webhook 平滑迁移至长连接账号。
- `im_webhook_dedup`、`im_bind_codes` 与终态 `im_outbound_deliveries` 的过期数据由 `apps/server/src/retention.ts` 周期任务统一清理，移除入站热路径上的同步 `DELETE`。

### 4.3 新增环境变量与部署编排

| 环境变量 | 所属服务 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `DSMATRIX_IM_GATEWAY_URL` | `server` | 空（未启用长连接网关） | 内部网关地址（如 `http://im-gateway:8093`） |
| `DSMATRIX_IM_GATEWAY_TOKEN` | `server` / `im-gateway` | 空（启用时必填，≥ 32 字节） | `server` 与 `im-gateway` 双向内部 Bearer 鉴权密钥 |
| `DSMATRIX_IM_GATEWAY_PORT` | `im-gateway` | `8093` | `im-gateway` 内部监听端口 |
| `DSMATRIX_IM_GATEWAY_HOST` | `im-gateway` | `0.0.0.0` | `im-gateway` 容器内监听地址 |
| `DSMATRIX_IM_GATEWAY_POOL_TAG` | `im-gateway` | `default` | 网关分片池标签，匹配 `im_channel_accounts.pool_tag` |
| `DSMATRIX_IM_SERVER_CALLBACK_URL` | `im-gateway` | `http://server:8080` | `im-gateway` 向 `server` 执行对账、入站投递与状态上报的内网地址 |
| `DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS` | `server` / `im-gateway` | `100` | 单租户/单网关允许同时活跃的个人扫码渠道账号上限（防微信单出口 IP 频控） |
| `DSMATRIX_IM_GATEWAY_IMAGE` | Compose / K8s | `dsmatrix-im-gateway:latest` | `deploy/Dockerfile.im-gateway` 构建产物镜像名 |
| `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` | `im-gateway` | 空 | 无公网直连内网环境下的正向出站代理配置 |
| `NODE_EXTRA_CA_CERTS` | `im-gateway` | 空 | 企业自签根 CA 证书路径（容器部署可复用 `DSMATRIX_TLS_CA_FILE` 只读挂载） |

- **Docker Compose（`deploy/docker-compose.yml` 与 `deploy/offline/compose.yaml`）**：新增 `im-gateway` 服务（`profiles: ["im"]`），挂载于独立双节点网段 `dsmatrix-im-net`（`server` 同步加入 `dsmatrix-im-net`）；启用 `im` Profile 时执行 `docker compose --profile web --profile browser --profile im up -d`。
- **Kubernetes 清单（`deploy/k8s/`）**：提供 `Deployment`（默认 `replicas: 1`、`strategy: Recreate`；扩展多出口分片时可按不同 `pool_tag` 部署独立 Deployment）与配套 `NetworkPolicy`（入站仅放行 `server` Pod 访问 `8093` 端口；出站仅放行 `server:8080`、DNS `53` 与公网/代理 `443` 端口，封锁集群内部服务网段与 RFC1918 地址）。

---

## 五、`packages/im-adapters` 与 `packages/im-gateway` 核心契约

### 5.1 驱动注册表与统一语义契约（`packages/im-adapters`）

`packages/im-adapters` 为纯 Node ESM 包（零 `electron`、零 `apps/server`、零数据库依赖），通过 `ImChannelDriver` 注册表与能力元数据驱动全部渠道行为：

```ts
export interface ImChannelCapabilities {
  readonly scopes: readonly ('tenant' | 'user')[]
  readonly provisionModes: readonly ('qr' | 'credentials' | 'reuse_identity')[]
  readonly streamingMode: 'none' | 'card_patch' | 'cumulative_stream'
  readonly interactiveButtons: boolean
  readonly proactivePush: boolean
  readonly listGroups: boolean
  readonly supportsThreads: boolean
  readonly maxTextBytes: number
}

export interface ReplyHandle {
  readonly kind: 'req_id' | 'context_token' | 'session_webhook' | 'message_id'
  readonly value: string
  readonly streamId?: string
  readonly expiresAt?: number
}

export interface CanonicalInboundEvent {
  readonly provider: string
  readonly accountId: string          // '' 表示旧 Webhook 通道
  readonly transportMode: 'gateway' | 'webhook'
  readonly kind: 'message' | 'card_action'
  readonly chatType: 'p2p' | 'group'
  readonly externalChatId: string
  readonly threadId: string           // 无话题串统一为 ''
  readonly sender: {
    readonly externalUserId: string
    readonly unionId?: string
    readonly staffId?: string
  }
  readonly messageId: string
  readonly text: string
  readonly mentionedBot: boolean
  readonly replyHandle?: ReplyHandle
  readonly cardAction?: {
    readonly approvalId: string
    readonly action: 'approve' | 'deny' | 'resume' | 'cancel' | 'answer'
    readonly note?: string
  }
  readonly attachments?: ReadonlyArray<{
    readonly kind: string
    readonly ref: string
    readonly name?: string
    readonly sizeBytes?: number
  }>
  readonly occurredAt: number
}

export type SemanticOutboundEnvelope =
  | { readonly kind: 'ack'; readonly text: string }
  | { readonly kind: 'progress'; readonly title: string; readonly body: string; readonly streamKey?: string; readonly done: boolean }
  | {
      readonly kind: 'approval' | 'takeover'
      readonly approvalId: string
      readonly shortCode: string
      readonly title: string
      readonly body: string
      readonly actionUrl: string
      readonly allowedActions: readonly ('approve' | 'deny' | 'answer' | 'resume' | 'cancel')[]
    }
  | { readonly kind: 'run_result'; readonly title: string; readonly body: string; readonly actionUrl: string; readonly status: string }
  | { readonly kind: 'notice'; readonly title: string; readonly body: string; readonly actionUrl?: string }

export interface DeliveryOutcome {
  readonly outcome: 'sent' | 'retryable' | 'context_expired' | 'permanent_error'
  readonly messageId?: string
  readonly errorCode?: string
}

export interface AccountConnection {
  deliver(target: {
    readonly externalChatId: string
    readonly threadId: string
    readonly replyHandle?: ReplyHandle
  }, envelope: SemanticOutboundEnvelope): Promise<DeliveryOutcome>
  listGroups?(): Promise<ReadonlyArray<{ readonly chatId: string; readonly name: string }>>
  disconnect(): Promise<void>
}

export interface ProvisionSession {
  readonly sessionId: string
  readonly qrContent: string
  readonly userCode?: string
  readonly expiresAt: number
}

export type ProvisionPollResult =
  | { readonly status: 'pending' | 'scanned' }
  | { readonly status: 'expired' | 'denied'; readonly reason?: string }
  | {
      readonly status: 'confirmed'
      readonly credentials: Record<string, string>
      readonly externalBotId?: string
      readonly externalOwnerId?: string
      readonly meta?: Record<string, string>
    }

export interface ImChannelDriver {
  readonly id: string
  readonly capabilities: ImChannelCapabilities
  startProvision?(opts: { readonly label?: string; readonly product?: string; readonly endpoints?: Record<string, string> }): Promise<ProvisionSession>
  pollProvision?(sessionId: string): Promise<ProvisionPollResult>
  connect(account: {
    readonly accountId: string
    readonly credentials: Record<string, string>
    readonly cursor?: Record<string, string>
    readonly endpoints?: Record<string, string>
  }, handlers: {
    onInbound(event: CanonicalInboundEvent): Promise<void>
    onCursor(cursor: Record<string, string>): void
    onStatus(status: 'connecting' | 'connected' | 'disconnected' | 'error', detail?: string): void
  }): Promise<AccountConnection>
  doctor(credentials: Record<string, string>, endpoints?: Record<string, string>): Promise<{
    readonly status: 'ready' | 'incomplete' | 'error'
    readonly issues: ReadonlyArray<{ readonly code: string; readonly message: string; readonly fixUrl?: string }>
  }>
}
```

语义降级全部下沉至各驱动内部：
- 收到 `kind: 'approval' | 'takeover'` 时，飞书与企微渲染交互按钮卡片并附短码提示，微信渲染纯文本加全动作短码提示（`/approve`、`/reject`、`/answer`、`/resume`、`/cancel`）；
- 企微驱动维护 `streamKey` 对应的累计全量文本缓冲，并在 `req_id` 失效或缺失时自动切换 `aibot_send_msg` 主动推送；
- 微信驱动清洗不支持的 Markdown 语法并按 `maxTextBytes` 分片顺序发送，遇 `context_token` 失效立即返回 `{ outcome: 'context_expired' }`。

### 5.2 网关内部可靠性与期望态对账（`packages/im-gateway`）

1. **期望态对账循环（`AccountReconciler`）**：
   - 网关每 20 秒发起 `POST /internal/im/reconcile`（收到 `POST /gateway/wake` 时立即触发防抖对账）；
   - 携带 `{ instanceId, poolTag, maxAccounts, runningRevisions: Record<accountId, revision> }`；
   - 控制面在事务内续租该实例既有活跃账号（租约 TTL 60 秒）、按容量与 `poolTag` 认领未租用或租约过期的账号，仅返回 `revision` 变化的账号凭据载荷与须立即断开的 `stopAccountIds`；
   - 网关比对后启动新账号、热重启 `revision` 变更账号、立即调用 `disconnect()` 停止 `stopAccountIds` 并擦除内存引用。
2. **账号隔离与退避重连**：
   - 每个 `accountId` 持有独立的 `AbortController`、连接状态机、指数退避重连器（初始 2 秒、上限 60 秒、含随机抖动）与心跳定时器；
   - 收到凭据失效或明确踢线错误时停止重试并上报 `status: 'error'` 与可读诊断原因。
3. **无状态出站执行器与游标节流上报**：
   - 出站持久化与重试统一由控制面 `im_outbound_deliveries` 表承接，网关仅执行单次 `POST /gateway/deliver` 并返回 `DeliveryOutcome`；
   - 微信 `getupdates` 游标按 5 秒节流通过 `POST /internal/im/status` 批量回写至 `im_channel_accounts.cursor_json`。

### 5.3 控制面与 `im-gateway` 内部 HTTP 契约

全部内部请求强制校验 `Authorization: Bearer <DSMATRIX_IM_GATEWAY_TOKEN>`：

| 方向 | 端点 | 职责 |
| --- | --- | --- |
| `gateway` → `server` | `POST /internal/im/reconcile` | 期望态对账：续租既有账号、认领新账号、拉取变更 `revision` 凭据载荷与待停止 `stopAccountIds` |
| `gateway` → `server` | `POST /internal/im/inbound` | 投递规范化的 `CanonicalInboundEvent`，返回 `{ ok, accepted }` |
| `gateway` → `server` | `POST /internal/im/status` | 批量上报账号连接状态跃迁、最近错误与微信增量游标 |
| `server` → `gateway` | `GET /gateway/health` | 探活、已注册驱动能力元数据清单与当前活跃账号数统计 |
| `server` → `gateway` | `POST /gateway/wake` | 账号创建、变更、停用或离职时立即唤醒网关触发一次非阻塞 `reconcile` |
| `server` → `gateway` | `POST /gateway/deliver` | 执行单条 `im_outbound_deliveries` 投递，返回 `sent \| retryable \| context_expired \| permanent_error` |
| `server` → `gateway` | `POST /gateway/provision/start` / `GET /gateway/provision/poll/:id` | 启动与轮询扫码建连会话（记录 `gateway_instance_id` 便于多副本路由） |
| `server` → `gateway` | `POST /gateway/doctor` | 执行 `driver.doctor()` 返回就绪诊断报告 |
| `server` → `gateway` | `GET /gateway/accounts/:id/groups` | 调用 `conn.listGroups()` 拉取机器人已加入群列表 |

---

## 六、控制面调度引擎、正文脱敏与安全治理（`apps/server/src/im/`）

将原 `apps/server/src/im-gateway.ts` 拆分为五个高内聚子模块：
- `store.ts`：`im_channel_accounts`（含租约认领与吊销）、`im_user_links`、`im_chat_sessions`、`im_session_queue`、`im_bind_codes`、`im_outbound_deliveries`、`im_channel_bindings` 持久化查询；
- `identity.ts`：双作用域身份解析、钉钉 `staffId -> unionId` 缓存映射、一次性 `/bind` 处理与角色门禁；
- `webhooks.ts`：既有 `/v1/im/:provider/webhook` 验签解密，直接构造 `CanonicalInboundEvent(transportMode: 'webhook', accountId: '')`；
- `dispatch.ts`：长连接与 Webhook 共用的唯一入站状态机；
- `outbound.ts`：语义信封构建、完整 DLP 脱敏、持久 Outbox 投递器与 `waiting_context` 续签补发。

### 6.1 唯一入站状态机（`dispatch.ts`）

1. **鉴权与幂等去重**：长连接路径校验 `DSMATRIX_IM_GATEWAY_TOKEN`，Webhook 路径完成平台验签解密；统一基于 `im_webhook_dedup` 按 `(tenant_id, provider, account_id + ':' + messageId)` 执行原子插入去重（10 分钟 TTL；过期行由 `apps/server/src/retention.ts` 定时清理，热路径无同步 `DELETE`）。
2. **账号、身份解析与统一角色门禁**：
   - 长连接路径校验 `im_channel_accounts` 的 `enabled === 1 && revoked_at === null`；
   - `scope === 'user'`：取 `owner_user_id` 对应成员，校验 `effectiveImPolicy.personalWeixinEnabled === true`；
   - `scope === 'tenant'`：
     - 优先处理 `/bind <code>`（核验 `im_bind_codes` 哈希、有效期与未消费状态）：`personal_identity` 仅写入 `im_user_links`；`group_binding` 核验发件人为具有 `canManageSystem` 权限的在职自然人管理员后写入/更新 `im_channel_bindings`（含 `account_id`、`allowed_user_ids_json`、`allowed_dept_ids_json`、`allow_prompt_override`）；
     - 其余请求先查 `im_user_links`，未命中再只读查 `external_identities`（飞书 `union_id`、企微 `userid`、钉钉优先 `senderUnionId` 其次 `staffId` 转 `unionId` 写入 `im_user_links`）；
   - **统一角色门禁**：全部入站（单聊、群聊、审批回调）强制校验目标/发件人满足 `account_kind === 'human' && status === 'active' && role !== 'secadmin' && role !== 'auditor'`。
3. **审批卡片回调与全动作短码优先拦截**：
   - 收到 `kind === 'card_action'` 或匹配 `/approve <code>`、`/reject <code>`、`/answer <code> <回复>`、`/resume <code>`、`/cancel <code>`（`short_code` 取 6 位去混淆字符集，在租户 `pending` 审批中唯一索引）：严格校验操作人即合法审批人（`resolvePersonApprovalActor`），调用 `approvalStore.decideApproval`，并写入 `approval.decided_via_im` 哈希链审计。
4. **内建控制命令解析**：
   - `/new`：清空 `im_chat_sessions.dsh_session_id` 与 `active_run_id` 关联（仅在空闲时或确认重置时）并回执；
   - `/stop`：级联取消 `active_run_id`（含 `handed_off` 子链），并同步清空该会话在 `im_session_queue` 中的待执行消息；
   - `/status`：返回当前工作区档位、活跃任务状态与排队消息数；
   - `/web`：返回 `${publicUrl}/app/` 直达链接。
5. **路由分发、串行队列与升档透传**：
   - **单聊（`chatType === 'p2p'`）**：校验 `cloudExecutionEnabled` 与 `personalDmEnabled`；在事务内锁定 `im_chat_sessions` 行，更新 `reply_handle_json` / `reply_handle_expires_at` 并异步触发该会话 `waiting_context` Outbox 补发；若 `active_run_id` 仍在活跃态，写入 `im_session_queue`（上限 10 条）并回执排队位置；若空闲，核验 `dsh_session_id` 是否在当前设备 `session_catalog` 中有效（失效则自动置 `NULL`），创建 `TaskRun`（写入 `im_account_id`、`im_thread_id`、`im_session_id`、`dsh_session_id`），更新 `active_run_id` 并按需唤醒工作区容器。
   - **升档事务透传**：`POST /v1/workspace/escalate` 创建 `escalation_resume` 子运行时，复制父运行的 `im_account_id`、`im_thread_id`、`im_session_id`，并在同一事务内更新 `im_chat_sessions.active_run_id = resumeRunId`，同时经 `outbound.ts` 向原会话推送升档进度。
   - **群聊（`chatType === 'group'`）**：仅处理 `mentionedBot === true` 消息；按 `(provider, account_id, external_chat_id)` 匹配 `im_channel_bindings`，强制校验发件人命中 `allowed_user_ids_json` 或 `allowed_dept_ids_json`（`computer_node` 强制至少配置一项白名单；`service_job` 两者为空时允许在职同步自然人成员触发）；命中 `service_job` 时默认固定沿用 `job.prompt`，仅在 `allow_prompt_override === 1` 时以显式边界附加群消息正文。

### 6.2 全链路出站编排、完整 DLP 与 Outbox（`outbound.ts`）

1. **统一通知入口**：接管以下全部出站触发点：
   - `onRunTerminal`：过滤 `handed_off`；若 `run.job_id !== null` 且 `run.trigger_kind === 'im'`，无论成功或失败均向触发群回推结果（定时调度维持 `job.notify_policy`）；优先按 `run.im_account_id` + `im_chat_id` + `im_thread_id` 原路投递，兼容存量静态绑定；
   - `POST /v1/workspace/escalate`：向原会话发送虚拟桌面升档进度；
   - `POST /v1/approvals`（设备/工作区）与 `POST /v1/runner/approvals`（无头 Runner）：统一调用 `outbound.notifyApprovalCreated(created, linkedRun)`，确保 `service_job` 在无头 Runner 上产生审批时 IM 群也可即时收到通知。
2. **终态正文提取**：在 `onRunTerminal` 中，若运行成功且 `replyBodyMode === 'summary'`，直接读取 `task_runs.final_reply_text`（由 `complete()` 上报的 `assistantReplyText` 持久化）；旧版 Runner/桌面端未上报该字段或 `replyBodyMode === 'status_only'` 时，自动回退为「状态 + 耗时 + 输出文件数量 + `/app/` 链接」。
3. **完整 DLP 脱敏**：所有写入 `im_outbound_deliveries.envelope_json` 的标题、正文、进度、错误摘要、审批原因与接管说明，统一经 `approvalStore.redactText`（内建高置信度规则 + `securityStore` 租户自定义 DLP 引擎）脱敏，禁止将未脱敏内容交予 `im-gateway`。
4. **noVNC 链接策略**：接管类信封统一使用 `${publicBase}/v1/computer-nodes/${deviceId}/vnc?approvalId=${approvalId}`，打开时强制验证企业 Web 登录态与 `canAccessTakeoverVnc` 权限，不在聊天窗发送免登 `ticket`。
5. **持久 Outbox 与续签补发**：
   - Outbox 后台投递器按 `next_attempt_at` 抢占 `pending` / `retrying` 行调用 `POST /gateway/deliver`（Webhook 模式直接经 `im-adapters` 或原平台 API 发送）；
   - `sent` → 标记 `sent_at`；`retryable` → 指数退避（最多 5 次）；`context_expired` → 置 `waiting_context`，待同 `im_chat_sessions` 下次入站刷新 `reply_handle` 时顺序补发；超过 `expires_at` 或 `permanent_error` → 置 `dead` 并记录审计。
6. **隐私隔离与出队调度**：
   - 员工个人/私聊任务归属 `account_kind = 'human'`，`/admin/api/runs` 对其他管理员隐藏 `prompt`、事件明细与 `final_reply_text`；
   - `onRunTerminal` 在非 `handed_off` 终态时原子更新 `im_chat_sessions`（成功且有有效 `dsh_session_id` 时写回，清空 `active_run_id`）并出队 `im_session_queue` 最早一条消息创建下一轮 `TaskRun`。

### 6.3 离职级联与三员分立权限映射

1. **`offboard(userId)` 全链路联动**：成员停用或通讯录同步标记离职时，同步执行：
   - 查询该成员全部活跃 `im_channel_accounts`（`scope = 'user' AND revoked_at IS NULL`），置 `enabled = 0, config_sealed = '', revoked_at = now, revision = revision + 1, status = 'disconnected'`；
   - 异步调用 `POST /gateway/wake` 立即断开长连接并擦除内存凭据（即使唤醒失败，最长 20 秒内由周期 `reconcile` 强制断连）；
   - 清理该成员的 `im_chat_sessions`、`im_session_queue`、`im_user_links` 与未消费 `im_bind_codes`，停用关联 `im_channel_bindings`；
   - 写入 `im_account.revoked_on_offboard` 哈希链审计。
2. **三员分立权限矩阵**：
   - **系统管理员（`canManageSystem`）**：配置组织级 IM 渠道账号、执行扫码建连与 `doctor` 检查、管理群聊绑定（含白名单与 `allow_prompt_override`）与生成群绑定码；
   - **安全管理员（`canManageSecurity`）**：配置场景包 `ProfileSpec.im` 三态策略、紧急吊销任意异常渠道账号（含强制断开个人微信账号）；
   - **审计员（`auditor`）**：只读查看渠道账号脱敏状态与全量 IM 调度/审批/接管审计日志，禁止发起扫码、创建绑定或查看个人会话正文。

---

## 七、管理控制台与员工工作台界面设计

全部前端改造严格遵循 [docs/ui-design-guide.md](../ui-design-guide.md) 规范（`--dsw-*` 语义令牌、`0.5px` 中性描边、圆角阶梯、`@media (hover: hover)`、功能字重 `<= 500`、`zh`/`en` 双语、`style-src 'self'` CSP 零内联 `style` 属性），演示及占位示例企业名统一使用「迪思矩阵科技有限公司」。

### 7.1 管理控制台（`apps/console`）

1. **「IM 渠道」页（重构 `apps/console/src/page-im-bindings.ts`）**：按驱动能力元数据渲染，分为三个分节：
   - **分节一：渠道接入与状态**：
     - 展示企业微信、飞书/Lark、钉钉、微信四张渠道卡片，含连接状态只读 `Tag`（`已连接` / `未配置` / `连接异常`）与模式 `Tag`（`长连接网关` / `Webhook 回退`）；
     - 飞书/Lark 弹窗提供「复用身份源应用凭据」（推荐）与「扫码创建机器人」双入口；企微/钉钉提供凭据与引导配置；二维码使用纯 DOM `createElementNS` 生成本地 SVG（零外部图片、零内联 `style`）；支持行内 `doctor` 诊断与立即生效的启用 `Switch`（36×20）；
     - 微信卡片展示已绑定个人账号总数与 `DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS` 配额占用，支持安全管理员查看成员清单并一键强制断连吊销。
   - **分节二：群聊与任务绑定**：
     - 选定组织级账号后，支持「下拉选择机器人所在群」（支持 `listGroups` 的平台）或「生成一次性群绑定码」（10 分钟倒计时与一键复制 `@机器人 /bind <code>` 指引）；
     - 目标类型收敛为「企业定时任务（`service_job`）」与「受控电脑节点（`computer_node`）」；`computer_node` 必填「允许触发成员 / 部门」白名单；
     - `service_job` 绑定提供显式 `Switch`「允许群消息覆盖任务提示词（`allow_prompt_override`）」，默认关闭；
     - 原始会话 ID 录入折叠于「高级 / Webhook 模式」内。
   - **分节三：Webhook 兼容入口（折叠区）**：保留 `/v1/im/:provider/webhook` 地址展示与密钥配置状态。
2. **「场景包 → 工具与安全」页（`apps/console/src/page-profiles.ts`）**：
   - 新增「IM 会话调度」待保存表单区，**全部 3 项均采用 3 项 `SegmentedControl` 以完整保留 `undefined` 继承态**：
     - 企业 IM 私聊调度云端工作区：`继承/默认` / `允许` / `禁止`；
     - 允许成员扫码绑定个人微信：`继承/默认` / `允许` / `禁止`；
     - IM 回复正文策略：`继承/默认` / `脱敏正文摘要` / `仅状态与链接`。

### 7.2 员工工作台与双端桥接链路

工作台调用完整链路：`src/workbench-plugin/client`（UI 区块与本地 SVG 扫码弹窗）→ `src/workbench-plugin/shared/remote-contract.ts` → `src/workbench-plugin/host/workbench-rpc.ts` → `packages/runner/src/user-control-bridge.ts` → 双端 Backend（`packages/runner/src/web-cli.ts` 与 `src/pro/extension.ts`）→ 控制面 `/v1/im/personal/*`：

- **企业 IM 状态区**：展示本组织已连通的企业微信/飞书/钉钉机器人状态；已自动匹配身份源时提示「已就绪，可直接私聊机器人」；未自动匹配时提供「生成个人绑定码」按钮（一次性 `/bind <code>` 写入 `im_user_links`）。
- **个人微信扫码绑定区**（仅当 `GET /v1/im/personal` 返回 `personalWeixinEnabled === true` 时渲染）：
  - 未绑定态：点击「扫码绑定微信」打开 R28 弹窗，调用 `POST /v1/im/personal/weixin/qr/start` 获取 `qrContent` 并以本地 DOM SVG 渲染，轮询 `GET /v1/im/personal/weixin/qr/poll/:qrId` 展示 `待扫码` → `已扫码，请在手机确认` → `绑定成功`；
  - 已绑定态：展示连接状态只读 `Tag`、最近活跃时间、默认路由说明与带警告图标的「解除绑定」危险确认按钮。

---

## 八、涉及模块清单、交付计划、扩展点、升级兼容与验收标准

### 8.1 涉及模块清单

| 模块 / 路径 | 变更内容 |
| --- | --- |
| `packages/im-adapters`（新建） | 纯 Node 无状态驱动层：`ImChannelDriver` 注册表、`ImChannelCapabilities`、`ReplyHandle`、`CanonicalInboundEvent`、`SemanticOutboundEnvelope`、微信 iLink / 企微 AI Bot / 飞书（含 Lark）/ 钉钉原生驱动、代理/CA 与 `endpoints` 覆盖、Markdown 分片、短码解析 |
| `packages/im-gateway`（新建） & `deploy/Dockerfile.im-gateway` | 隔离常驻传输面（端口 `8093`）：`AccountReconciler`（20s 对账 + `wake` + 租约池）、单次投递执行器（`POST /gateway/deliver`）、扫码会话托管与非 root 只读镜像 |
| `packages/protocol` | `IM_PROVIDERS` 增加 `'weixin'`、`ImAccountScope`/`ImTransportMode`/`ImReplyBodyMode`、`ProfileImPolicySpec` 独立校验与 `mergeProfiles` 纯代数合并、`RunnerCompleteRequest.assistantReplyText?: string`（维持 `PROTOCOL_VERSION = 18`） |
| `packages/enterprise-host-plugin` | `src/host-session-runner.ts` 在本轮 `assistant/message` 抽取纯文本摘要（上限 16 KiB，端侧基础脱敏）并随 `complete()` 上报 |
| `packages/runner` | `src/device-executor.ts` 上报 `assistantReplyText`；`src/user-control-bridge.ts` 与 `src/web-cli.ts` 新增 `/v1/im/personal/*` 转发与 Backend 实现 |
| `src/pro` | `src/pro/extension.ts` 与企业 HTTP 客户端补齐桌面端 `UserControlBridge` 的 `/v1/im/personal/*` Backend 实现 |
| `apps/server` | 重构原 `im-gateway.ts` 为 `apps/server/src/im/{store,identity,webhooks,dispatch,outbound}.ts`；落地 Migration 41；`config.ts` 新增 `imGateway` 配置；`composer.effectiveImPolicy`；`retention.ts` 定时清理过期去重/配对码/终态 Outbox；`POST /v1/workspace/escalate` 复制 `im_account_id`/`im_thread_id`/`im_session_id` 并原子更新 `active_run_id`；`POST /v1/approvals` 与 `POST /v1/runner/approvals` 统一推送审批通知；`offboard` 置 `revoked_at` 递增 `revision` 并触发唤醒 |
| `apps/console` | 重构 `page-im-bindings.ts`（驱动元数据渲染、飞书双入口、本地 DOM SVG 二维码、`doctor` 自检、群配对码、白名单与 `allow_prompt_override`）；`page-profiles.ts` 新增 `ProfileSpec.im` 全部 3 项三态 `SegmentedControl` 与双语文案 |
| `src/workbench-plugin` | 更新 `shared/remote-contract.ts`、`host/workbench-rpc.ts` 与 `client/`（「IM 渠道」区块与本地 DOM SVG 扫码弹窗） |
| `deploy/` & `scripts/` | `deploy/docker-compose.yml`、`deploy/offline/compose.yaml` 新增 `im` Profile 与 `dsmatrix-im-net`；`deploy/k8s/` 新增 Deployment（支持 `pool_tag` 分片）与 NetworkPolicy；`scripts/check-architecture-boundaries.mjs` 与 `tsconfig.json` 纳入 `packages/im-adapters` 与 `packages/im-gateway` 纯 Node 边界校验 |

### 8.2 中长期扩展点（3–5 年架构稳定）

| 扩展场景 | 架构支撑点 | 后续改造范围 |
| --- | --- | --- |
| **接入新 IM 渠道**（Slack / Teams / Telegram / 私有化 IM） | `packages/im-adapters` 驱动注册表 + `ImChannelCapabilities` 元数据 + 可选 `endpoints` 配置 | 仅新增单个驱动文件并注册；控制面调度、Outbox、队列、DLP、审批与数据库均零改动 |
| **网关高可用与微信多出口 IP 分片** | `im_channel_accounts` 的 `pool_tag`、`revision`、`lease_owner`、`lease_expires_at` 与 `reconcile` 协议 | 仅增配部署副本与 `DSMATRIX_IM_GATEWAY_POOL_TAG`；同步协议、Schema 与前端均零改动 |
| **IM 双向图片/文档附件与流式增强** | `CanonicalInboundEvent.attachments` 扩展槽 + `SemanticOutboundEnvelope(progress)` `streamKey` | 驱动层增加媒体拉取/上传，控制面增加大小/MIME/DLP 校验后落工作区，不破坏既有契约 |
| **个人桌面模式复用** | `packages/im-adapters` 零服务端/零数据库/零 Electron 纯 Node 边界 | 封装薄 Cordis 插件直连本机 `dsh` 会话，共享同一套四平台原生协议驱动 |

### 8.3 两阶段交付计划

将交付收紧为 **2 个主交付阶段**（受控媒体互传与个人桌面端 Cordis 插件作为后续独立可选增量）：

| 阶段 | 交付内容 | 阶段目标 |
| --- | --- | --- |
| **阶段一：中长期骨架 + 微信 iLink + 企微 AI Bot + 全链路闭环** | 1. 新建 `packages/im-adapters`（核心契约、驱动注册表、代理/CA 透传、Markdown 分片、短码解析、`weixin-ilink`、`wecom-aibot`）与 `packages/im-gateway`（期望态 Reconciler + 租约池 + 单次投递 + `Dockerfile.im-gateway` + `dsmatrix-im-net`）；<br>2. 扩展 `packages/protocol`、`host-session-runner.ts` 与 `device-executor.ts` 上报 `assistantReplyText`；<br>3. 落地完整 `Migration 41`，重构 `apps/server/src/im/{store,identity,webhooks,dispatch,outbound}.ts`（归一 Webhook、`im_user_links`、`im_session_queue`、持久 Outbox、`escalate` 透传、设备/Runner 双路审批推送、完整 DLP、全动作短码、`offboard` 吊销、`retention.ts` 清理）；<br>4. 打通 `workbench-plugin` + `user-control-bridge.ts` + 双端 Backend 的 `/v1/im/personal/*` 链路；改造 `page-im-bindings.ts` 与 `page-profiles.ts`（全部 3 项三态控件）。 | 微信扫码与企微长连接上线；私聊零绑定多轮续聊、排队不阻断虚拟桌面升档、完整 DLP 脱敏正文回推、按钮/全动作短码审批与认证 noVNC 接管、群配对码安全触发 `service_job` 与离职即时断连全部闭环。 |
| **阶段二：飞书（含 Lark）+ 钉钉驱动补齐与诊断完善** | 1. 在 `packages/im-adapters` 增量新增 `feishu-ws`（复用身份源应用 + `app/registration` 双入口、自动识别 `feishu`/`lark`、CardKit 流式卡片、按钮回调、`union_id`、`listGroups`）与 `dingtalk-stream`（Stream WSS、AI Card、优先读取 `senderUnionId` 缺失时回退 `senderStaffId -> unionId` 缓存映射）；<br>2. 控制台补齐飞书/钉钉引导、`listGroups` 群下拉直选与统一 `doctor` 诊断视图；补齐 `deploy/k8s/` 清单与离线部署说明。 | 四大主流国内 IM 全部免公网 Webhook 接入；验证新增渠道零修改控制面引擎与数据库结构。 |

### 8.4 跨版本升级兼容性与灰度回退

1. **升级顺序**：先升级 `apps/server` 与 `apps/console` 完成 Migration 41 在线迁移，按需通过 `--profile im` 启用 `im-gateway` 服务；桌面客户端按常规版本窗口独立升级（`PROTOCOL_VERSION` 维持 `18`）。
2. **旧客户端与存量绑定兼容**：
   - 旧版 Runner / 桌面端不传 `RunnerCompleteRequest.assistantReplyText` 时，`onRunTerminal` 自动回退为「状态 + 耗时 + 输出文件数量 + `/app/` 链接」；未升级的桌面端不展示桌面侧微信扫码区块，员工仍可在 Web 工作台 `/app/` 扫码绑定。
   - 未配置 `DSMATRIX_IM_GATEWAY_URL` 时，既有 `/v1/im/:provider/webhook` 路由经统一引擎 `dispatch.ts` 保持可用并自动获得完整 DLP、全动作短码审批与群白名单保护，控制台与工作台自动隐藏长连接与微信扫码面板。
   - Migration 41 将存量 `im_channel_bindings.account_id` 默认置 `''`，重建含 `account_id` 的唯一索引后无缝兼容历史绑定。

### 8.5 端到端集成验收标准（真实进程、禁用 Mock）

全部验收在真实 SQLite 与 PostgreSQL 双数据库、真实 `packages/im-gateway` 子进程、本地真实 HTTP/WSS 协议桩（模拟微信 iLink、企微 AI Bot WS、飞书设备流与 WS、钉钉 Stream）、真实上游 Loader 与 Playwright 下执行：

1. **静态与架构门禁**：`pnpm run typecheck`、`pnpm run lint`、`pnpm run check:architecture`（校验 `packages/im-adapters` 与 `packages/im-gateway` 零 `electron` 与零 `apps/server` 耦合）、`pnpm run check:console-tokens`、`pnpm run check:console`、`pnpm run check:empty-catch` 全量通过。
2. **迁移与策略双引擎验收**：验证 `ProfileSpec.im` 三态叠加与环境裁剪；验证 Migration 41 在 SQLite 与 PostgreSQL 幂等执行，且 `im_channel_accounts_user_active`、`im_channel_bindings_account_route`、`im_chat_sessions_route`、`approval_requests_pending_code` 唯一约束行为一致。
3. **多轮串行、会话失效与升档无冲突**：私聊连续发送两条消息，验证第二条进入 `im_session_queue` 且不阻断首条触发 `POST /v1/workspace/escalate`；升档后 `im_account_id`/`im_thread_id`/`im_session_id` 透传至子运行且原会话收到升档进度与结果，首轮完成后自动携带 `dsh_session_id` 派发第二条；模拟 Web 端删除会话后再次发消息，验证自动置空旧映射开启新会话而不报错。
4. **正文提取与完整 DLP**：模拟超 60 KB 工具流输出且回复正文含内建敏感值与租户自定义 DLP 规则命中文本，验证 `assistantReplyText` 完整送达且两类规则均精确脱敏；`replyBodyMode === 'status_only'` 时零正文外发。
5. **期望态对账、离职断连与 Outbox 补发**：模拟 `POST /gateway/wake` 失败后执行 `offboard(userId)`，验证最迟在一个 20 秒对账周期内断开长连接并擦除内存凭据，重绑生成新 `account_id` 且历史审计不串号；模拟微信返回 `context_token` 过期转 `waiting_context`，再发新入站消息后自动补发积压结果；验证单个账号异常/踢线不影响其他账号。
6. **全链路审批、安全门禁与 Webhook 归一**：验证设备运行与无头 Runner 运行创建的 `tool_approval`、`user_question`、`desktop_takeover` 均正确推送原会话；验证 `/approve`、`/reject`、`/answer`、`/resume`、`/cancel` 短码权限核验与 `secadmin`/`auditor` 阻断；验证 noVNC 链接不含免登 `ticket`；验证默认群触发 `service_job` 拒绝群正文覆盖 `prompt` 且 `trigger_kind === 'im'` 成功时也回推结果；验证旧 Webhook 经统一引擎处理且 `/bind` 不污染 `external_identities`。
7. **前端 Playwright 验收**：使用精确角色与语义选择器验证管理控制台「IM 渠道」本地 DOM SVG 扫码弹窗、`doctor` 状态、群配对码、`allow_prompt_override` 开关、场景包全部 3 项三态控件，以及员工 Web 工作台微信扫码与解绑流程（遵守 `style-src 'self'` CSP，零控制台报错）。

---

## 九、前提条件与运维约束

1. **内网出站代理与证书**：无公网直连的企业内网部署 `im-gateway` 时，须配置正向代理（`HTTPS_PROXY` / `NO_PROXY`）及企业自签根 CA（`DSMATRIX_TLS_CA_FILE` / `NODE_EXTRA_CA_CERTS`），私有化 IM 须在账号配置中指定自定义 `endpoints`。
2. **移动端访问 noVNC 与工作台网络可达性**：IM 推送的 noVNC 接管页与 `/app/` 链接强制校验企业登录态，移动端浏览器访问时须位于企业内网或 VPN 可达路径。
3. **微信个人号出口频控与企微单连接租约**：微信 iLink 个人扫码长轮询受单公网出口 IP 并发配额约束，须通过 `DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS` 与 `ProfileSpec.im.personalWeixinMode` 按需开放，超百人规模时按 `pool_tag` 部署多出口 `im-gateway` 实例分片；企业微信智能机器人单账号严格受限于单活长连接，依赖数据库租约保证任意时刻仅单实例持有该账号连接。
4. **身份源自动匹配与协议演进边界**：企业微信、飞书/Lark、钉钉单聊免绑定依赖对应身份源已完成同步或 SSO 登录（飞书优先复用身份源应用以确保 `union_id` 一致）；无身份源同步的纯账密/OIDC 租户经工作台一次性 `/bind <code>` 写入 `im_user_links` 完成关联。各平台底层协议差异收敛于 `packages/im-adapters` 内，通过协议桩集成测试与 `doctor` 探针提前暴露变更。
