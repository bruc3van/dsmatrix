# 企业知识库模块技术设计

- 日期：2026-12-20（最近同步：2027-01-01）
- 状态：已实施并演进至 `v2.3.0`（覆盖协议 v9–v20、`Migration 25 / 26 / 33 / 35 / 44 / 45 / 47`）
- `v2.3.0` 增量演进摘要：新增 `Migration 44/45/47`（`doc_revision`、`kb_upload_sessions` >8 MB 可续传分片与权限校验 CAS 秒传、租户/空间级 `autoSyncMaxFileBytes` 自动同步上限、`rel_path_lower` 修正 SQLite 非 ASCII 筛选）；新增 120 秒短时票据流式下载（`apps/server/src/routes/knowledge-tickets.ts`）、自助项目空间管理、跨空间移动/原地重命名文件夹、管理端目录分享人接口（`GET/PUT /admin/api/kb/spaces/:id/folder-permissions`）、Agent 工具 `dsmatrix_kb_list`、侧栏与 `@` 引用按需物化、OpenXML >32 MB 与 ZIP64 检索提取；服务端与控制台分别模块化重构至 `apps/server/src/knowledge/*.ts`、`apps/server/src/routes/knowledge-*.ts` 与 TypeScript `apps/console/src/knowledge/`。
- 关联文档：[ADR-0002](../adr/0002-desired-state-reconciliation.md)、[ADR-0004](../adr/0004-hard-and-soft-controls.md)、[ADR-0005](../adr/0005-portable-storage-tenant-id.md)、[ADR-0010](../adr/0010-agent-runtime-pack.md)、[目录级权限实施计划](enterprise-knowledge-base-folder-permissions-plan.md)、[v2.2 修复与架构优化实施计划](v2.2-remediation-and-optimization-plan.md)、[历史用户需求归档](user-requirements-2026-12-18.md)

---

## 1. 目标与架构原则

本模块为 DSMatrix 提供企业知识库的分发、权限管理、在线预览、客户端本地同步、工作区逻辑附加引用及员工产出物共享能力。设计遵循以下原则：

1. **管理范式与现有能力对齐**：沿用 Skill 库与场景包的组织树授权（全员 / 部门及子部门 / 成员 / 场景包联动）、分发策略（自动同步 / 员工自选）与员工投稿审核工作流。
2. **控制面与数据面分离**：`DesiredState` 仅携带当前用户获授权的知识空间摘要与独立设备级访问凭据；文档正文通过服务端内容寻址存储（CAS）与客户端按空间增量同步链路传输。
3. **轻量原生优先，按需演进可移植全文检索**：基础解析与版式渲染由 DeepSeek Harness 原生文件工具、`tool-document` 及离线 Agent Python 运行时（[ADR-0010](../adr/0010-agent-runtime-pack.md)）承担，不引入独立向量数据库或重型检索中间件；自 `v2.2.0`（Migration 35）起，在服务端依托 PostgreSQL GIN 与 SQLite FTS5 原生全文索引补充受 ACL 实时裁剪的跨空间全文检索，并通过 `@dsmatrix/plugin-knowledge` 向 Agent 暴露 `dsmatrix_kb_search` 与 `dsmatrix_kb_read` 只读工具，外部企业 RAG 系统可通过控制台内置 RAGFlow / Dify 代理 MCP 预设接入。
4. **客户端插件化与低耦合壳体**：客户端同步、工作区挂载、上下文注入、`@` 引用、预览浏览与产出物共享全部收敛在独立标准 DSH 插件 `@dsmatrix/plugin-knowledge`（`packages/knowledge-plugin`），使用 DSH 原生 `TypertRemoteService` 通信与 `ctx.credentials` 凭据机制，不新增 Electron `PRO_IPC` 通道、不修改 `preload-addon.ts`、不增加 `upstream-patches`。

```mermaid
flowchart TB
  subgraph Server["服务端 apps/server"]
    Console["控制台 apps/console<br/>空间维护 / 预览 / 授权 / 审核"]
    MetaDB[("PostgreSQL / SQLite<br/>kb_spaces / kb_documents / kb_blobs<br/>kb_permissions / kb_submissions / kb_device_tokens")]
    CAS[("磁盘内容寻址存储<br/>knowledge-blobs/<tenant>/<sha256>")]
    Compose["期望状态合成 compose.ts"]
    Retention["定时清理 retention.ts<br/>延迟 CAS GC / 软删与临时文件清理"]
    Console --> MetaDB
    Console --> CAS
    MetaDB --> Compose
    Retention --> MetaDB
    Retention --> CAS
  end

  subgraph Shell["Electron 壳体（最小改动）"]
    Ctrl["EnterpriseController<br/>长轮询 / beforeWipe 先停 Host 再清盘"]
    Rec["reconcile.ts<br/>1. enterprise-locked.patch.yml 写静态配置<br/>2. 写 .desired-spaces.json 摘要<br/>3. 登出/wipe 清理 knowledge 目录"]
    Boot["extension.ts / resources.ts<br/>预置插件 insert 锚点（与市场安装互斥）"]
    Ctrl --> Rec
  end

  subgraph Plugin["独立 DSH 插件 @dsmatrix/plugin-knowledge"]
    subgraph Host["Host 侧（Node / Cordis）"]
      Sync["sync.ts<br/>监听 .desired-spaces.json 与 credentials 更新<br/>分页增量 /changes 同步 / 硬链接去重 / 异步分空间账本"]
      Attach["attachments.ts<br/>维护 .attachments.json<br/>ctx.systemPrompt.context（interpolate: false）"]
      Rpc["remote.ts（TypertRemoteService）<br/>查询 / 跨空间全文检索 / 按需读取 / 挂载 / 路径校验上传"]
    end

    subgraph Client["Client 侧（Browser / React）"]
      Mount["显式 ctx.remote.$mount(contribution)"]
      Toolbar["输入框工具栏与标签条<br/>conversation.input.left &amp; dock"]
      AtRef["@ 触发器来源<br/>ctx.inputTriggers（含 openReference / codec）"]
      ShareMenu["文件右键共享菜单<br/>ctx.contextMenus（排除 knowledge 目录自身）"]
      Panel["右侧栏 Tab（sidebarRightTabs.register）<br/>浏览 / sessionFileAddress 预览 / 订阅 / 上传维护"]
    end

    Client -- "DSH Typert RPC &amp; $stream" --> Rpc
    Rpc --> Sync
    Rpc --> Attach
  end

  LocalFS[("<dshHome>/knowledge/<br/>.desired-spaces.json / .ledger/&lt;spaceId&gt;.json / .attachments.json<br/>.objects/（只读硬链接源）+ 各空间只读目录")]

  Compose -- "DesiredState.knowledge + kb-dsmatrix-* 令牌" --> Ctrl
  Rec -- "静态配置（不因文档更新重启插件）" --> Host
  Rec -- "原子写入 .desired-spaces.json" --> LocalFS
  Sync <--> LocalFS
  Attach <--> LocalFS
  Sync <-- "独立 kb-dsmatrix-* 令牌流式拉取 / 上传" --> CAS
  Sync <-- "分空间清单 / 元数据 / 投稿" --> MetaDB
```

---

## 2. 领域模型与权限体系

### 2.1 核心实体

1. **知识空间（`kb_space`）**：权限控制、分发策略与本地同步的基本单元。包含 `id`（不可变主键，形如 `kbs_<id>`）、`slug`（本地子目录名，正则 `/^[a-z0-9][a-z0-9-]{0,63}$/`）、`name`、`description`、`sync_policy`、`allow_contributions`、`manifest_revision`、`manifest_hash`、`archived_at`、`archive_key`。
2. **文档（`kb_document`）**：空间内的文件项，以规范化相对路径 `rel_path`（如 `policy/2026-reimbursement.pdf`）标识。目录为 `rel_path` 的逻辑前缀，不单独持久化空目录（控制台“新建目录”仅作为前端上传目标路径前缀引导）。维护 `current_version`、`sha256`、`size_bytes`、`mime_type`、`tags`、`summary`、`deleted_at`、`deleted_flag_key`。
3. **文档版本（`kb_document_version`）**：不可变历史快照，记录每次上传或覆盖产生的 `version`、`sha256`、`size_bytes`、`mime_type`、`change_note`、`created_by`、`created_at`。单文档默认保留最近 50 个历史版本，超出时裁剪最旧版本记录。
4. **物理对象元数据（`kb_blob`）**：租户内唯一物理文件内容登记表，作为存储配额统计与延迟垃圾回收（GC）的唯一真相源。
5. **员工共享投稿（`kb_submission`）**：员工提交的文件共享申请，记录目标空间、目标路径、标题、`sha256`、大小、说明、审核状态（`pending` / `approved` / `rejected`）、审核意见与审核人。
6. **设备知识库令牌（`kb_device_token`）**：独立于模型网关的设备级访问凭据，绑定 `(tenant_id, device_id, user_id)`。

### 2.2 权限级别与授权主体

权限挂载在知识空间粒度，分为两级：

| 权限级别 | 能力范围 |
| --- | --- |
| `read`（访问） | 同步文档到本地、在线预览与下载、附加到工作区或在对话中 `@` 引用；空间开启 `allow_contributions` 时可提交共享投稿 |
| `maintain`（维护） | 包含 `read` 全部能力；可直接上传新文档、覆盖更新版本、重命名/移动/删除文档、查看并审核提交至本空间的员工投稿（不含修改空间基础设置、归档空间或变更授权规则） |

授权主体支持四类目标，复用现有组织树（`departments`）、成员（`users`）与场景包（`profiles`）体系：

1. `tenant`：全员生效（`target_id` 存 `tenantId`，与 `profile_bindings` 约定保持一致）；
2. `department`：指定部门及其所有子孙部门（导出并复用 `store.departmentChain()` 防环祖先链路查询）；
3. `user`：指定成员；
4. `profile`：场景包联动。在 `ProfileSpec` 新增 `knowledgeLibrary?: string[]`（存储不可变 `kb_spaces.id`），凡命中该场景包的成员自动获得对应空间的 `read` 权限，且为与 Skill/MCP 场景包下发语义保持一致，场景包引用的空间对命中成员生效为 `auto` 自动同步。

### 2.3 分发同步策略、权限合并与生命周期联动

分发同步策略分为两种（由空间级 `sync_policy` 定义，一期不在单条权限规则上做二级覆盖，确保与控制台 `orgTreePicker` 交互一致）：

- `auto`（自动同步）：获授权成员自动将空间内文件同步到本地；
- `optional`（员工自选）：获授权成员可见，可在客户端按需开启或关闭本地同步。

**确定性合并规则**：
1. **权限取最大并集**：`maintain > read > none`；
2. **同步模式**：空间本身为 `auto` 或经由场景包 `knowledgeLibrary` 命中时生效为 `auto`，否则为 `optional`（结合 `kb_subscriptions` 判断是否同步到本地）；
3. **管理员角色边界**：`role === 'admin'` 的全空间管理特权仅作用于控制台 `/admin/api/kb/*`；在客户端 `DesiredState.knowledge` 与 `/v1/knowledge/*` 中，管理员与普通成员统一按显式授权规则生效，避免管理员个人电脑被迫同步全公司所有知识空间；`auditor` 保持控制台只读与审计查看权限。

**组织与配置联动清理**：
- 目录同步（`apps/server/src/identity/sync.ts`）或控制台删除部门时，事务内级联删除 `kb_permissions` 中对应的部门授权规则；
- 归档被活跃场景包 `knowledgeLibrary` 引用的空间时，返回 `409 kb_space_in_use`（参考 `runtime-packs.ts`）；
- 空间 `sync_policy` 由 `optional` 切为 `auto` 时，清理该空间的 `kb_subscriptions` 残留记录；用户失权某空间时同步清理其对应订阅记录。

---

## 3. 数据库与存储设计

遵循 [ADR-0005](../adr/0005-portable-storage-tenant-id.md)：全表携带 `tenant_id`、使用 PostgreSQL 与 SQLite 兼容 SQL 子集、时间使用 `BIGINT` 毫秒时间戳、布尔使用 `INTEGER (0/1)`、结构化数组存 JSON 文本。

### 3.1 数据库迁移（Migration 25）

```sql
-- 1. 知识空间（archive_key 活跃为 'active'，归档置为 id，支持归档后重建同 slug 空间）
CREATE TABLE IF NOT EXISTS kb_spaces (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  sync_policy TEXT NOT NULL,              -- 'auto' | 'optional'
  allow_contributions INTEGER NOT NULL DEFAULT 1,
  manifest_revision BIGINT NOT NULL DEFAULT 1,
  manifest_hash TEXT NOT NULL,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  archived_at BIGINT,
  archive_key TEXT NOT NULL DEFAULT 'active'
);
CREATE UNIQUE INDEX IF NOT EXISTS kb_spaces_slug
  ON kb_spaces (tenant_id, slug, archive_key);

-- 2. 空间授权规则（target_type='tenant' 时 target_id 存 tenant_id，与 profile_bindings 一致）
CREATE TABLE IF NOT EXISTS kb_permissions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  target_type TEXT NOT NULL,              -- 'tenant' | 'department' | 'user'
  target_id TEXT NOT NULL,
  permission TEXT NOT NULL,               -- 'read' | 'maintain'
  created_by TEXT,
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS kb_permissions_unique
  ON kb_permissions (tenant_id, space_id, target_type, target_id);
CREATE INDEX IF NOT EXISTS kb_permissions_space
  ON kb_permissions (tenant_id, space_id);

-- 3. 员工自选同步订阅（仅用于 optional 空间）
CREATE TABLE IF NOT EXISTS kb_subscriptions (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, user_id, space_id)
);

-- 4. 物理对象元数据表（配额核算与延迟 GC 真相源）
CREATE TABLE IF NOT EXISTS kb_blobs (
  tenant_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  last_referenced_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, sha256)
);
CREATE INDEX IF NOT EXISTS kb_blobs_ref_time
  ON kb_blobs (tenant_id, last_referenced_at);

-- 5. 文档当前状态（deleted_flag_key 活跃为 'active'，软删置为 id，允许删除后重建同名路径）
CREATE TABLE IF NOT EXISTS kb_documents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  rel_path_lower TEXT NOT NULL,
  title TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  current_version INTEGER NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  created_by TEXT,
  updated_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT,
  deleted_flag_key TEXT NOT NULL DEFAULT 'active'
);
CREATE UNIQUE INDEX IF NOT EXISTS kb_documents_path
  ON kb_documents (tenant_id, space_id, rel_path_lower, deleted_flag_key);
CREATE INDEX IF NOT EXISTS kb_documents_space_active
  ON kb_documents (tenant_id, space_id, deleted_at);
CREATE INDEX IF NOT EXISTS kb_documents_sha256
  ON kb_documents (tenant_id, sha256);

-- 6. 文档不可变版本历史
CREATE TABLE IF NOT EXISTS kb_document_versions (
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  mime_type TEXT NOT NULL,
  change_note TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, document_id, version)
);
CREATE INDEX IF NOT EXISTS kb_document_versions_sha256
  ON kb_document_versions (tenant_id, sha256);

-- 7. 员工产出物共享投稿
CREATE TABLE IF NOT EXISTS kb_submissions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  title TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  note TEXT,
  status TEXT NOT NULL,                   -- 'pending' | 'approved' | 'rejected'
  review_note TEXT,
  reviewed_by TEXT,
  created_at BIGINT NOT NULL,
  reviewed_at BIGINT
);
CREATE INDEX IF NOT EXISTS kb_submissions_tenant_status
  ON kb_submissions (tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS kb_submissions_user
  ON kb_submissions (tenant_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS kb_submissions_sha256
  ON kb_submissions (tenant_id, sha256);

-- 8. 独立设备级知识库访问令牌（与模型网关 device_keys / proxy_keys 彻底解耦）
CREATE TABLE IF NOT EXISTS kb_device_tokens (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  token_sealed TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT,
  PRIMARY KEY (tenant_id, device_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS kb_device_tokens_hash
  ON kb_device_tokens (token_hash);
CREATE INDEX IF NOT EXISTS kb_device_tokens_user
  ON kb_device_tokens (tenant_id, user_id);

-- 9. 租户级知识库版本与存储配额
ALTER TABLE tenants ADD COLUMN kb_revision BIGINT NOT NULL DEFAULT 1;
ALTER TABLE tenants ADD COLUMN kb_storage_quota_bytes BIGINT;
ALTER TABLE tenants ADD COLUMN kb_max_file_bytes BIGINT;
```

### 3.2 磁盘内容寻址存储（CAS）、配额、并发锁与延迟 GC

服务端新增 `apps/server/src/knowledge-store.ts`，多实例部署时 `DSMATRIX_KNOWLEDGE_DIR` 指向共享持久化卷：

1. **配置与环境变量（与 `apps/server/src/config.ts` 单位约定对齐）**：
   - `DSMATRIX_KNOWLEDGE_DIR`（默认数据目录下 `knowledge-blobs`，按 `resolve(root, tenantId)` 严格校验 `dir.startsWith(root + sep)`）；
   - `DSMATRIX_KNOWLEDGE_MAX_FILE_MB`（默认 `50`，硬上限 `500`）；
   - `DSMATRIX_KNOWLEDGE_DEFAULT_QUOTA_GB`（默认 `10`）；
   - `DSMATRIX_KNOWLEDGE_TRASH_RETENTION_DAYS`（软删除文档保留天数，默认 `30`）；
   - `DSMATRIX_KNOWLEDGE_MAX_VERSIONS`（单文档保留版本数，默认 `50`）。
2. **存储布局与两阶段写入**：
   - 物理路径：`<knowledgeDir>/<tenant_id>/<sha256.slice(0, 2)>/<sha256>.bin`。
   - 上传流经 `Transform` 实时计量大小（结合 `Content-Length` 预检与剩余配额预检，超限立即返回 `413`）并计算 SHA-256，先写 `.tmp-<rand>.bin`。
   - 校验通过后，针对新 `sha256` 在租户级排他锁（PostgreSQL `pg_advisory_xact_lock(hashtext('dsmatrix:kb-quota:' || tenantId))`，SQLite 走单写事务）下的 `read_committed` 事务内原子校验 `SUM(kb_blobs.size_bytes) + size_bytes <= quota_bytes` 并 `UPSERT kb_blobs (last_referenced_at = now)`，同时原子 `rename` 临时文件至目标 CAS 路径（已存在则直接复用并删除临时文件），再提交业务表引用。
   - **配额统计口径**：以 `SELECT COALESCE(SUM(size_bytes), 0) FROM kb_blobs WHERE tenant_id = $1` 作为权威物理去重已用容量（涵盖活跃文档、历史版本与待审投稿）；控制台同时展示“物理去重占用”与“活跃文档逻辑总大小”。
3. **空间级并发锁与清单哈希计算**：
   - 更新/删除/回滚/审稿入库等会变更空间文件列表的操作，统一在空间级排他锁（PostgreSQL `pg_advisory_xact_lock(hashtext('dsmatrix:kb-space:' || tenantId || ':' || spaceId))`）+ `isolation: 'read_committed'` 事务内执行，避免 PostgreSQL `SERIALIZABLE` 在多人/批量上传时的 `40001` 写冲突。
   - 业务路径冲突在事务内显式查询并返回 `409 Conflict`，不依赖 `retryTransaction` 对 `23505` 重试。
   - `manifest_hash` 在应用层按确定性 Unicode 码点排序（`a.rel_path_lower < b.rel_path_lower ? -1 : a.rel_path_lower > b.rel_path_lower ? 1 : 0`）拼接活跃文档的 `(id, rel_path, current_version, sha256, size_bytes)` 计算 SHA-256，消除数据库 collation 差异。
4. **延迟垃圾回收（集成 `apps/server/src/retention.ts`）**：
   - 文档软删、版本裁剪、投稿驳回（同时清除业务引用或由 GC 限定仅统计 `status = 'pending'`）均**不同步 `rm` 磁盘文件**，彻底消除多实例并发删盘竞态。
   - `retention.ts` 定时任务承担三项清理：
     - 清理超过保留天数（默认 30 天）的软删除文档及其版本历史；
     - 清理超过 24 小时的中断上传孤儿 `.tmp-*` 文件；
     - **延迟 CAS Blob GC**：在 PostgreSQL 租户锁保护下，扫描同时满足“`kb_documents`、`kb_document_versions` 与 `kb_submissions WHERE status = 'pending'` 引用总数为 0，且 `last_referenced_at < now - 3600_000`（1 小时宽限期）”的 `kb_blobs` 行，先原子删除 `kb_blobs` 行再执行磁盘 `rm`。
5. **跨平台路径与前缀碰撞校验**：
   - 入库前对 `rel_path` 执行 `normalize('NFC')` 并统一 `/` 分隔符；
   - 拒绝空段、`.`、`..`、首尾空格、末尾点号、控制字符、长度超过 240 字符，以及含扩展名的 Windows 保留名（`/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i`）；
   - 入库与重命名/移动事务内强校验**目录/文件前缀碰撞**：空间内不能存在 `rel_path_lower` 等于新路径任一父目录前缀的活跃文档，也不能存在以 `newRelPathLower + '/'` 开头的活跃文档；
   - `kb_spaces.slug` 强制匹配 `/^[a-z0-9][a-z0-9-]{0,63}$/`，排除 `.objects`、`.ledger.json` 等点前缀保留名。

---

## 4. 协议与接口设计

### 4.1 协议与期望状态扩展（`packages/protocol`）

1. **协议版本升级至 `PROTOCOL_VERSION = 9`**（`packages/protocol/src/api.ts`）：
   - 在 `API` 常量中注册 `knowledgeSpaces: '/v1/knowledge/spaces'`、`knowledgeBlobs: '/v1/knowledge/blobs'`、`knowledgeSubmissions: '/v1/knowledge/submissions'`；
   - `apps/server/src/compose.ts` 的 `ComposeCapabilities` 新增 `knowledge?: boolean`，仅对 `device.protocol >= 9` 的设备下发 `state.knowledge` 与知识库令牌；`protocol < 9` 客户端不签发知识库令牌，也不将其混入设备指纹。
2. **`DesiredState` 扩展与严格闭世界校验**（`packages/protocol/src/desired-state.ts`）：

```ts
export const KB_SPACE_ID = /^kbs_[A-Za-z0-9_-]{1,64}$/
export const KB_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/

export interface ManagedKnowledgeSpace {
  id: string                              // 匹配 KB_SPACE_ID
  slug: string                            // 匹配 KB_SLUG
  name: string                            // max 120
  permission: 'read' | 'maintain'
  syncPolicy: 'auto' | 'optional'
  subscribed: boolean
  /** 仅当 syncPolicy === 'auto' || subscribed 时携带，未订阅空间省略以防无效唤醒 */
  manifestRevision?: number
  manifestHash?: string                   // 64 位小写 hex
}

export interface DesiredKnowledgeConfig {
  serverUrl: string                       // httpUrl
  credential: string                      // 匹配 CREDENTIAL_NAME，纯引用名（如 DSMATRIX_KB_TOKEN）
  spaces: ManagedKnowledgeSpace[]         // 上限 200
  maxFileBytes?: number                   // 1 .. 524_288_000
  maxLocalBytes?: number                  // 1 .. 107_374_182_400
}
```

3. **设备级独立知识库令牌签发与吊销**：
   - 在 `compose.ts` 中独立判定 `needsKnowledgeToken = includeKnowledge && knowledgeSpaces.length > 0`（不受 `config.gateway.kind` 影响）；
   - 令牌采用 `kb-dsmatrix-<random>` 格式，加密存入 `kb_device_tokens` 并以 `DSMATRIX_KB_TOKEN` 写入 `DesiredState.credentials`；无 `deviceId` 的管理端预览端点填充脱敏占位符；
   - 将 `revokeKnowledgeToken(deviceId)` / `revokeUserKnowledgeTokens(userId)` 接入 `offboard`、设备吊销、自助吊销、离开组织、设备数上限挤出及修改/重置密码全部路径；同步在 `migrate-legacy.ts` 核对 `kb_device_tokens` 的密钥迁移处理。
4. **独立版本计数与防惊群唤醒**：
   - 空间文档变更递增 `tenants.kb_revision`（批量上传在单次批次结束时合并递增一次），权限/订阅/场景包变更递增 `tenants.config_revision` 与 `tenants.kb_revision`；
   - `compose.ts` 与 `/v1/desired-state/watch` 区分处理：`protocol < 9` 设备与 `market`/`skills` 缓存不因纯文档更新导致的 `kb_revision` 递增而失效或唤醒；
   - `fingerprint` 计算中，未订阅的 `optional` 空间不包含 `manifestRevision` / `manifestHash`，彻底消除未订阅空间文档变更引发的无效设备唤醒。
5. **场景包扩展**（`packages/protocol/src/profile.ts`）：
   - `ProfileSpec` 新增 `knowledgeLibrary?: string[]`（数组上限 200，每项校验 `KB_SPACE_ID`），合并规则为有序去重并集。

### 4.2 客户端插件 API（`/v1/knowledge/*`，独立 `kb-dsmatrix-*` 令牌鉴权）

**鉴权与静默超时规约**：
- 所有 `/v1/knowledge/*` 端点使用 `authenticateKnowledgeToken()`：仅接受 `kb-dsmatrix-` 前缀令牌（拒绝 `sk-dsmatrix-` 模型网关令牌），校验 `kb_device_tokens.token_hash`、设备 `status === 'active'`、用户 `status === 'active'` 与租户一致；
- **静默超时解耦**：后台同步只读端点（`/spaces`、`/:spaceId/manifest`、`/blobs/:sha256`）调用只读检查 `auth.isDeviceSessionActive(deviceId, userId)`（若会话已静默过期返回 `401`，但**不刷新** `last_active_at`，避免后台同步绕过静默超时策略）；用户主动操作端点（修改订阅、上传、删除、投稿、审核）在通过校验后刷新 `last_active_at`。

**上传与下载传输规约**：
- 所有文件上传端点**严禁使用 `http.ts` 的 `readMultipart()` 全内存缓冲**，统一采用 `Content-Type: application/octet-stream` 原始字节流请求体，元数据通过 URL Query 或自定义 Header（`X-KB-Rel-Path`、`X-KB-Title`、`X-KB-Expected-Version`、`X-KB-Note`，UTF-8 URI 编码）传递，复用 `pipeline(req, meter, out)` 恒定内存落盘；
- `/v1/knowledge/blobs/:sha256` 完整支持单段 HTTP `Range: bytes=<start>-<end>`：返回 `Accept-Ranges: bytes`，合法单段返回 `206 Partial Content` + `Content-Range` + `Content-Length: end - start + 1`，越界返回 `416 Range Not Satisfiable`（`Content-Range: bytes */<total>`），多段 Range 回退 `200 OK`；客户端对大文件按 8–16 MB 分片续传，规避 300 秒全局 `requestTimeout`。

| 端点 | 方法 | 用途与安全校验 |
| --- | --- | --- |
| `/v1/knowledge/spaces` | `GET` | 列出当前用户可见空间、权限、订阅状态、文件数与总大小 |
| `/v1/knowledge/spaces/:spaceId/subscription` | `PUT` / `DELETE` | 员工开启或取消 `optional` 空间的本地同步 |
| `/v1/knowledge/spaces/:spaceId/manifest` | `GET` | 按空间返回活跃文件清单（强 `ETag = manifestHash`，启用 `sendJsonCompressed` 压缩） |
| `/v1/knowledge/blobs/:sha256` | `GET` | 流式下载物理文件（支持单段 `Range`）；校验用户至少对引用该哈希的任一未删除空间有 `read` 权限，或为该哈希对应 `pending` 投稿的提交者/目标空间 `maintain` 维护者 |
| `/v1/knowledge/spaces/:spaceId/documents` | `POST` | 具有 `maintain` 权限的成员流式上传或覆盖文档（支持 `expectedVersion` 乐观锁） |
| `/v1/knowledge/spaces/:spaceId/documents/:docId` | `PATCH` / `DELETE` | 具有 `maintain` 权限的成员重命名/移动/改标签或软删文档；**强校验 `document.space_id === :spaceId` 防 IDOR**，支持 `expectedVersion` |
| `/v1/knowledge/submissions` | `GET` / `POST` | 查看自己的共享投稿 / 上传产出物提交共享审核（单用户待审上限 10 条且总计 ≤ 500 MB，租户待审上限 100 条，超限返回 `429`） |
| `/v1/knowledge/spaces/:spaceId/submissions` | `GET` | 具有该空间 `maintain` 权限的维护者查看发往本空间的待审/历史投稿 |
| `/v1/knowledge/submissions/:id/review` | `POST` | 具有目标空间 `maintain` 权限的维护者审核通过或驳回投稿（校验 `submission.space_id` 归属与 `status === 'pending'`） |

### 4.3 管理控制台 API（`/admin/api/kb/*`，管理员会话鉴权）

所有写操作受 `canWrite`（`role === 'admin'`）约束；所有文档覆盖、移动与回滚接口统一支持 `expectedVersion` 乐观锁；GET 下载与预览端点纳入 `app.ts` 的 `crossSiteDownload()` 保护，下载头采用 RFC 5987 编码（`Content-Disposition: attachment; filename="<ascii>"; filename*=UTF-8''<encoded>`）。

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| `/admin/api/kb/spaces` | `GET` / `POST` | 查询空间列表（含物理去重/逻辑容量、文件数、触达人数） / 创建空间 |
| `/admin/api/kb/spaces/:id` | `GET` / `PATCH` | 空间详情 / 修改基础设置 |
| `/admin/api/kb/spaces/:id/archive` | `POST` | 软归档空间（被活跃场景包引用时返回 `409 kb_space_in_use`） |
| `/admin/api/kb/spaces/:id/restore` | `POST` | 恢复归档空间（若活跃 `slug` 已被占用返回 `409`） |
| `/admin/api/kb/spaces/:id/permissions` | `GET` / `PUT` | 查询与批量设置空间授权规则（全员/部门/成员及 `read`/`maintain`） |
| `/admin/api/kb/spaces/:id/documents` | `GET` / `POST` | 查询活跃文件列表 / 原始字节流上传或覆盖文档（支持 `batchCommit` 批量合并递增 `kb_revision`） |
| `/admin/api/kb/documents/:docId` | `GET` / `PATCH` / `DELETE` | 文档详情与版本列表 / 移动改名改标签 / 软删文档 |
| `/admin/api/kb/documents/:docId/preview` | `GET` | 受鉴权白名单在线预览流（支持单段 `Range` 与分级安全头） |
| `/admin/api/kb/documents/:docId/download` | `GET` | 原始文件下载（RFC 5987 文件名头 + 单段 `Range`） |
| `/admin/api/kb/documents/:docId/rollback` | `POST` | 回滚文档至指定历史版本（写入新版本号，支持 `expectedVersion`） |
| `/admin/api/kb/submissions` | `GET` | 查询全租户投稿列表（按状态/空间筛选）；同时在 `/admin/api/navigation` 暴露 `kbPendingSubmissions` 计数 |
| `/admin/api/kb/submissions/:id/preview` | `GET` | 审核前安全在线预览投稿文件 |
| `/admin/api/kb/submissions/:id/review` | `POST` | 审核通过（正式入库并递增 `manifest_revision` 与 `kb_revision`）或驳回 |
| `/admin/api/kb/quota` | `GET` / `PATCH` | 查询租户物理/逻辑存储统计与配置配额上限 |

---

## 5. 客户端纯插件化设计与工作区附加机制

### 5.1 为什么采用逻辑挂载与本地只读目录

基于 `upstream/deepseek-harness` 源码核实：
1. `packages/workspace/workspace/src/types.ts` 中 Workspace 为单物理目录模型，原生不支持多根目录工作区；
2. `packages/context/file-reference-local/src/search.ts` 主动跳过并拦截符号链接，因此符号链接无法进入原生 `@` 发现，且会污染用户工作区 Git 状态并在 Windows 下受权限限制；
3. `packages/fs/fs-sandbox/src/index.ts` 在 `read-only` 与 `workspace-write` 模式（且工作区不包含 `<dshHome>/knowledge`）下允许读取任意本地路径同时禁止写入工作区外目录。为兜底 `danger-full-access` 模式或宽工作区（如以 `$HOME` 为工作区）场景，同步器额外对落盘文件设置操作系统只读权限位（POSIX `0o444` / Windows 只读属性），并在同步巡检时基于 `.objects` 校验自愈。

### 5.2 本地目录布局

```text
<dshHome>/knowledge/
├── .desired-spaces.json           # 由壳体 reconcile.ts 原子写入的动态空间摘要
├── .ledger.json                   # 已同步空间与文件账本（rel_path、version、sha256、size、mtimeMs）
├── .attachments.json              # 工作区与会话附加关系（byWorkspace / bySession）
├── .objects/                      # 本地 CAS 缓存（<sha256>.bin），支持移动/回滚/损坏自愈零重下
├── engineering-specs/             # 空间 slug = engineering-specs（文件只读位 0o444）
│   ├── api-guidelines.md
│   └── architecture.pdf
└── finance-policies/              # 空间 slug = finance-policies
    └── 2026-reimbursement.docx
```

### 5.3 独立插件包设计（`packages/knowledge-plugin` → `@dsmatrix/plugin-knowledge`）

#### 构建与静态检查约束
- 新增 `scripts/build-knowledge-plugin.mjs` 构建双端产物至 `.build/knowledge-plugin/`：
  - **包名常量统一**：使用单一常量 `PLUGIN_PACKAGE_NAME = '@dsmatrix/plugin-knowledge'` 同时生成 `package.json` 的 `name` 与 Client bundle 的 `window.__ModuleLoader__.load({ id })` 标识；
  - **Host 构建禁止压缩形参名**：esbuild 构建 Host 入口必须配置 `minifyIdentifiers: false`（或接入 `@deepseek-ai/dsh-typert-generator` 生成 strict descriptor），且所有 `@Remote` 方法形参仅使用简单标识符、末位取消参数固定命名 `signal`，确保与 Harness Gateway SRC 模式形参反射完全兼容；
  - **Client `dsh.client.inject`**：声明 `@deepseek-ai/dsh-api-gateway`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-ui-input-trigger`、`@deepseek-ai/dsh-client-ui-context-menu`、`@deepseek-ai/dsh-client-ui-sidebar-right`；
- 在根 `tsconfig.json` 排除 `packages/knowledge-plugin/src/client`，新增 `tsconfig.knowledge-plugin.json` 并接入 `pnpm typecheck`，同时更新 `scripts/check-architecture-boundaries.mjs` 分别断言插件 Client 侧禁止 `node:*` 与 Host 侧隔离。

#### Host 侧实现（Node / Cordis）

1. **凭据接入与防重启配置分层（`sync.ts`）**：
   - `enterprise-locked.patch.yml` 仅写入低频静态配置：`serverUrl`、`credential`（纯引用名如 `DSMATRIX_KB_TOKEN`）、`knowledgeDir`、`desiredFile`（`.desired-spaces.json` 路径）、`maxFileBytes`、`maxLocalBytes`，避免文档高频更新触发 Cordis HMR 反复销毁重建插件；
   - Host 插件声明注入 `credentials` 服务，每次 HTTP 请求动态调用 `resolveCredentialRef(ctx, credentialRef(config.credential))` 获取令牌（不持久缓存明文），并订阅 `ctx.on('credentials/reference-updated', ...)`：凭据失效时立即中止活跃同步，凭据更新后触发补偿同步；
   - 监听 `.desired-spaces.json` 变更（带防抖）执行增量同步：
     - 统一使用全局 `fetch` 以自动复用 `@deepseek-ai/dsh-http-proxy` 全局代理配置；
     - 仅对 `manifestHash` 变更的空间调用 `GET /v1/knowledge/spaces/:spaceId/manifest`；
     - 优先清理失权/删除/取消订阅文件及 `.attachments.json` 失效条目；
     - 新增与变更文件先命中 `.objects/<sha256>.bin`，未命中项走并发度 3 的分片 `Range` 下载、SHA-256 校验、原子 `rename`（Windows 含 `EPERM`/`EBUSY`/`EACCES` 退避重试）并设只读位；
     - 巡检本地文件若发现缺失或 `size`/`mtimeMs` 漂移，优先从 `.objects` 离线自愈；
     - 单文件遇 Windows 文件锁占用时实行文件级隔离（跳过该文件继续同步其余文件，记录受锁列表在下轮重试）；
     - 收到 `401` / `403` 时立即停止传输并标记失权状态，不按网络离线重试。
2. **工作区附加与上下文注入（`attachments.ts`）**：
   - `.attachments.json` 与 `.ledger.json` 写入走进程内串行互斥队列 + 临时文件原子 `rename`；
   - 注入 `systemPrompt` 与 `workingDirectory`，注册 `ctx.systemPrompt.context({ name: 'dsmatrix:knowledge-attachments', order, required: false, interpolate: false, text: ({ agent }) => ... })`（固定 `interpolate: false` 防路径/名称占位符被误展开），在请求前基于 `agent.session.id` 与 `ctx.workingDirectory.get(agent.session)` 实时汇总并过滤仍存在于本地磁盘的挂载项注入只读提示文本。
3. **Host ↔ Client RPC 与安全上传边界（`remote.ts`）**：
   - 继承 `TypertRemoteService` 暴露 `@Remote` 查询/挂载/操作方法，并通过 `@Remote({ mode: 'stream' })` 暴露状态与进度流（供 Client 侧 `ctx.remote.$stream` 订阅，绕开 `API_REMOTE_FORWARDED_EVENTS` 白名单限制）；
   - **防止本机任意文件外传**：
     - 右键共享产出物接口（`submitDocumentFromSession(sessionId, relOrAbsPath, targetSpaceId, targetRelPath, title, note, signal)`）在 Host 侧经 `realpath` 解析后，强校验目标文件位于该 `sessionId` 对应工作区根目录内、为普通文件（拒绝目录、设备文件及符号链接逃逸）、显式拒绝 `<dshHome>` 及系统敏感路径、且体积不超过 `maxFileBytes`；
     - 知识库视图内维护者主动上传本地文件，采用浏览器 `<input type="file">` 选取并经 Typert 分块字节流上传，**不暴露按任意本机路径读取上传的 RPC 接口**。

#### Client 侧实现（Browser / React）

1. **显式 Remote 挂载**：在 `apply(ctx)` 中调用 `await ctx.remote.$mount(contribution)` 注册 `@dsmatrix/plugin-knowledge` 的命名空间与全部方法描述符。
2. **工作区附加控件**：
   - `conversation.input.left`：注册「附加知识库」按钮，弹出目录树多选器（支持勾选整个空间、子目录或单个文件，选择作用域为「当前工作区」或「仅当前会话」）；
   - `conversation.input.dock`：展示当前已附加的知识库文件夹/文件标签条，支持一键预览或移除。
3. **对话内 `@` 精准引用**：
   - 通过 `ctx.inputTriggers.registerSource` 注册独立 `trigger: '@'` 来源（`name: 'knowledge'`、`order: 100`），完整实现 `candidates`、`onPick`、`openReference` 与 `codec`；
   - 全平台路径统一规范化为 `/` 分隔符，调用 `formatFileMention` 插入 `@"<dshHome>/knowledge/..."`，点击 Chip 通过 `sessionFileAddress(sessionId, absPath)` 调用 `ctx.sidebarRight.openResource` 预览。
4. **产出物一键共享**：
   - 注册 `ctx.contextMenus.register({ id: 'dsmatrix-knowledge.share', target: 'file', order: 250 })`；
   - 在 `resolve(target, signal)` 中检查 `target.path` 是否位于 `<dshHome>/knowledge/` 下以及当前用户是否存在可维护或允许投稿的空间，不符合条件返回 `[]`（避免知识库自身 Chip 出现重复共享菜单）。
5. **右侧栏知识库视图与预览**：
   - 完整注册 `ctx.sidebarRightTabs.register({ id, kind: 'knowledge', guide, ... })`、`sidebar.right.pane.tab` 与 `sidebar.right.pane.tab.title`；
   - 预览文件统一读取当前 Tab 所属 `sessionId`（或 `ctx.sidebarRight.mounted.getSnapshot()`），使用 `sessionFileAddress(sessionId, absPath)` 打开右侧栏原生预览；无活跃 Session 时采用视图内嵌元信息/系统应用打开（`desktopFiles.open`），禁止直接调 `openResource`；超过客户端 32 MB 字节预览上限的文件自动降级提供系统默认应用打开或路径复制。

### 5.4 Electron 壳体最小改动清单与插件分发

为支撑预置加载、锁定配置、与市场版热更新互斥及安全清盘，壳体改动严格限定在以下文件（零新增 `PRO_IPC`，零改 `preload-addon.ts`，零改 `upstream-patches`）：

1. **构建与打包链**：`scripts/build-pro.mjs`（调用 `build-knowledge-plugin.mjs`）、`scripts/pro-builder-overlay.mjs`（复制 `.build/knowledge-plugin` 至 `resources/knowledge-plugin`）、`src/pro/resources.ts`（解析 `knowledgePluginEntry`）；
2. **加载与互斥**：`src/pro/extension.ts` 在 `desktop-plugins-overlay.patch.yml` 写入 `{ insert: [{ id: 'dsmatrix-knowledge', name: knowledgePluginEntry }] }`；若 `state.plugins.required` 已包含市场版 `@dsmatrix/plugin-knowledge` 则跳过预置 `insert` 锚点，避免 Cordis ID 冲突；
3. **配置与状态文件**：`src/pro/enterprise/managed-boot.ts` 与 `reconcile.ts` 将 `dsmatrix-knowledge` 加入 `LOCKED_PATCH_IDS`（静态配置写入 `enterprise-locked.patch.yml`），并将动态 `state.knowledge.spaces` 原子写入 `<dshHome>/knowledge/.desired-spaces.json`；
4. **安全停机与清盘顺序**：`src/pro/enterprise/controller.ts` 新增 `beforeWipe?: () => Promise<void>` 钩子，由 `extension.ts` 绑定 `stopHost()`，确保远端吊销、`wipe` 与主动登出统一**先停止 Host 及全部子进程，再删盘**；`removeManagedConfiguration` 清理 `<dshHome>/knowledge/` 时附带 Windows 退避重试，若仍遇锁占则写入 `.knowledge-wipe-pending` 标记，在下次应用启动的 `prepare` 阶段（Host 启动前）优先完成兜底清盘。

---

## 6. 控制台界面与安全在线预览设计

在 `apps/console/app.js` 的「工作区配置」导航组新增「知识库」（`#/knowledge`，模块 `apps/console/page-knowledge.js`），并同步更新 `apps/console/api.js`、`page-audit.js`、`page-overview.js`（审计字典与待审角标）：

1. **知识库总览（`#/knowledge`）**：
   - 双视图切换：`企业知识库` / `员工共享审核`（角标计数直接取自 `/admin/api/navigation` 的 `kbPendingSubmissions`）；
   - 顶部展示租户物理去重占用 / 配额上限进度条与活跃文档逻辑总大小；
   - 列表展示空间名称、`slug`、同步策略徽章、文件数、容量、触达人数、归档状态与更新时间。
2. **空间详情（`#/knowledge/:spaceId`）**：
   - **文档管理**：左侧逻辑目录树 + 右侧文件列表；支持多文件/文件夹拖拽流式上传（批量完成后单次触发 `kb_revision` 递增）、搜索、在线预览抽屉、下载、重命名/移动、软删与版本历史回滚；
   - **访问与维护权限**：直接复用 `apps/console/org-tree.js` 的 `orgTreePicker`，分别维护「维护权限（部门/成员）」与「访问权限（全员/部门/成员）」，展示关联场景包及有效触达总人数；
   - **空间设置**：名称、描述、默认同步策略（`auto` / `optional`）、是否允许投稿、归档与恢复。
3. **场景包联动（`apps/console/page-profiles.js`）**：
   - 在场景包编辑表单增加「知识库」勾选区，读写 `spec.knowledgeLibrary`。
4. **多格式安全在线预览（白名单 + Magic Bytes + 分级响应头）**：
   - **PDF**：校验 `%PDF-` 文件头魔数，覆盖全局安全头返回 `X-Frame-Options: SAMEORIGIN` 与 `Content-Security-Policy: default-src 'none'; object-src 'self'; frame-ancestors 'self'`（或前端集成 PDF.js 通过 `fetch` 读取 `application/octet-stream` 渲染），彻底避免被 `X-Frame-Options: DENY` 与 `sandbox` 阻断；
   - **图片（PNG/JPEG/WebP/GIF）**：校验文件头魔数后按对应 `image/*` MIME 返回，保持 `X-Frame-Options: DENY` 与 `CSP: default-src 'none'; sandbox`；
   - **Markdown / CSV / TSV / 纯文本 / JSON / YAML / 代码（含 `.html`/`.htm`/`.svg`/`.xml`/`.xhtml`/`.mhtml`/`.js`）**：统一返回 `Content-Type: text/plain; charset=utf-8`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`CSP: default-src 'none'; sandbox`，单次预览上限 1 MB，前端 `fetch` 后转义安全渲染（Markdown 安全子集、CSV 前 500 行表格、其余源码行号展示）；
   - **Office 文档（DOCX / XLSX / PPTX）与其他二进制**：控制台不执行服务端重依赖转换，展示元信息、版本历史与 RFC 5987 安全下载；客户端侧预览统一复用 Harness 原生 `ui-sidebar-documentpreview`。

---

## 7. 安全、审计与已知边界

### 7.1 安全与审计汇总

- **独立令牌与跨面隔离**：知识库令牌（`kb-dsmatrix-*`）与模型/MCP 网关令牌（`sk-dsmatrix-*`）物理分表、前缀互斥、独立鉴权，兼容所有 `gateway.kind` 模式；
- **防越权与防路径逃逸**：Blob 下载按 `sha256` 校验空间读权限或待审投稿归属/维护权限；维护者文档修改/删除强校验 `document.space_id === :spaceId`；右键共享强校验 `realpath` 位于会话工作区内；控制台下载与预览 GET 接入 `crossSiteDownload()`；
- **完整哈希链审计**：记录 `kb.space.created/updated/archived/restored`、`kb.permission.updated`、`kb.subscription.added/removed`、`kb.document.uploaded/updated/moved/deleted/rolled_back`、`kb.submission.created/approved/rejected`、`kb.quota.updated`、`kb.access.denied`（纳入 `HIGH_RISK_ACTIONS`）。

### 7.2 前置条件与能力边界

1. **二进制办公文档解析**：依赖客户端随包内置的离线 Python 办公运行时（Windows x64 / macOS arm64）；macOS x64 与 Linux 平台依赖系统 Python 或 `agentRuntime.packages`。
2. **客户端内嵌预览阈值**：Harness `WorkspaceFiles` 字节预览默认上限 32 MB、`office-kit` 渲染默认上限 50 MB；超过阈值文件在知识库视图中降级调用系统默认应用打开或复制路径，不影响 Agent 直接通过文件/Python 工具读取。
3. **超大规模非文本库检索**：当附加目录包含数百个以上二进制 PDF/Office 文件且无明确目标文件时，Agent 逐个遍历读取会消耗较多轮次；该场景后续可在现有插件架构上按需叠加可选检索工具或企业外置 MCP 知识库。
4. **本机软防泄漏属性**：遵循 [ADR-0004](../adr/0004-hard-and-soft-controls.md)，本地同步副本随权限撤销、登出与设备吊销先停机后清除，但无法在操作系统内核层阻止本机管理员手工复制已落盘文件；不可落地的高密级文档适用服务端代理 MCP 知识库方案。

---

## 8. 分阶段实施路线与验证策略

### 8.1 实施里程碑

| 阶段 | 核心交付 | 验收标准 |
| --- | --- | --- |
| **Phase 1：协议、服务端核心与控制台管理** | `packages/protocol`（v9、`DesiredKnowledgeConfig`、`ProfileSpec.knowledgeLibrary`、`API.knowledge*`）；`apps/server`（Migration 25 含 `kb_blobs` 与 `kb_device_tokens`、`knowledge-store.ts`、独立令牌鉴权、只读静默检查、分空间清单、单段 `Range`、原始字节流上传、`retention.ts` 延迟 GC、`identity/sync.ts` 级联清理）；`apps/console`（`page-knowledge.js`、分级安全头预览、场景包联动、审计字典与导航角标） | 三种 `gateway.kind`（`none`/`litellm`/`direct`）均可用且跨面令牌互斥；删除文档/归档空间后可重建同路径/`slug`；PDF/图片/文本预览在真实浏览器下通过 CSP 校验；PostgreSQL 与 SQLite 双引擎集成测试通过 |
| **Phase 2：插件打包链、壳体钩子与同步引擎** | `packages/knowledge-plugin` Host 侧（`sync.ts`、`remote.ts`、`minifyIdentifiers: false`）与 `build-knowledge-plugin.mjs`、`tsconfig.knowledge-plugin.json`、`check-architecture-boundaries.mjs`；壳体最小改动（`build-pro.mjs`、`pro-builder-overlay.mjs`、`resources.ts`、`extension.ts`、`managed-boot.ts`、`reconcile.ts`、`controller.ts` 的 `beforeWipe` 与 `.knowledge-wipe-pending`） | 登录后通过 `ctx.credentials` 动态解析令牌完成分空间增量同步与分片续传；高频更新 `.desired-spaces.json` 不触发 Cordis HMR 重启插件；远端吊销先停 Host 再删盘无残留；预置与市场版 `.tgz` 互斥无冲突 |
| **Phase 3：工作区附加、对话引用与右侧栏预览** | `packages/knowledge-plugin` Host 侧 `attachments.ts`（`ctx.systemPrompt.context` 固定 `interpolate: false`）+ Client 侧（显式 `$mount`、`conversation.input.left`/`dock`、`@` 触发器含 `openReference`/`codec`、完整 `sidebarRightTabs.register` 与 `sessionFileAddress` 预览、32 MB 降级） | 支持启动时未授权 → 管理员授权后无重启热加载前端入口；工作区附加与 `@` 引用准确注入上下文，Agent 原生解析 PDF/DOCX/XLSX/MD；本地只读位保护与损坏自愈生效 |
| **Phase 4：员工维护与产出物共享审核闭环** | Client 侧 `ctx.contextMenus`（过滤知识库自身）+ Host 侧会话工作区 `realpath` 强校验上传 + 视图浏览器 `<input type="file">` 分块上传 + 维护者本空间审稿流 | 维护者直接上传/删除后其他成员自动增量同步；普通员工将 AI 产出物一键提交审核，管理员或空间维护者审核通过后同步全员；越权路径上传（如 `.credentials.yaml`）与跨空间 IDOR 均被拒绝 |

### 8.2 验证策略

所有测试禁用 Mock，采用真实服务、真实数据库与真实文件系统集成测试及文档驱动 E2E 测试：

1. **服务端双引擎集成测试（SQLite + PostgreSQL）**：覆盖三种网关模式独立鉴权与跨面令牌拒绝、软删/归档后重建同路径/`slug`、前缀碰撞拒绝、祖先部门继承与删部门级联清理、场景包联动与归档阻断、静默超时后台同步不续期、配额并发锁与投稿限流、多实例延迟 CAS GC、单段 `Range`/`416`、原始字节流上传、RFC 5987 中文下载头、`crossSiteDownload`、预览 Magic Bytes 与安全头校验、审计哈希链完整性。
2. **插件与壳体集成测试**：将构建后的 `@dsmatrix/plugin-knowledge` 加载进真实 Cordis / DSH 运行时对接本地测试 Server，验证 `ctx.remote.$mount` 与 `$stream`、凭据轮换与失效中止、`.desired-spaces.json` 触发增量同步不重启插件、无重启热加载前端入口、只读位与 `.objects` 损坏自愈、会话工作区外路径上传拒绝、以及远端吊销先 `stopHost` 再清盘（含 `.knowledge-wipe-pending` 恢复）。
3. **端到端业务闭环测试**：控制台建空间并上传 PDF/DOCX/MD 验证浏览器在线预览与授权 → 客户端自动同步 → 对话中附加目录与 `@` 引用验证 Harness 原生读取解析 → 产出新文件右键共享提交 → 控制台或维护者审核通过后验证第二台设备自动增量同步 → 撤销权限与吊销设备验证本地文件与挂载关系完全清除。

---

## 9. 后续增量演进落地记录（v2.1–v2.2）

在初版（Phase 1–4，Migration 25）落地基础上，截至 `v2.2.0` / `console-v2.2.0` 已补充落地以下增量能力：

| 迭代 / 迁移 | 变更内容 |
| --- | --- |
| **Migration 26**（目录级授权） | `kb_permissions` 增加 `path_prefix` 与 `path_prefix_lower`，支持按完整目录段边界进行只读与维护权限纯并集授权；`ProfileSpec.knowledgeLibrary` 兼容扩展为 `string \| { spaceId, pathPrefix? }`，支持场景包按子目录分发（详见 [enterprise-knowledge-base-folder-permissions-plan.md](enterprise-knowledge-base-folder-permissions-plan.md)）。 |
| **Migration 33**（显式目录与空间类型） | 新增 `kb_folders` 表持久化显式目录与空间类型元信息，支持空目录创建、目录重命名联动权限与场景包更新以及更完整的目录树管理。 |
| **Migration 35**（增量同步与跨空间全文检索，`v2.2.0`） | 1. **增量变更同步**：`kb_documents` 与 `kb_folders` 增加 `change_revision`（`kb_folders` 补充 `deleted_at`），新增分页增量接口 `GET /v1/knowledge/spaces/:spaceId/changes`（旧版服务端 404 时客户端自动回退 `/manifest`）。<br>2. **客户端去重与异步账本**：`.objects/<sha256>.bin` 落盘后置为只读，工作目录优先同卷硬链接或 CoW 克隆（`COPYFILE_FICLONE`），`maxLocalBytes` 核算真实物理占用；单文件 `.ledger.json` 幂等迁移为分空间 `.ledger/<spaceId>.json` 异步原子写入，巡检改为分批让出事件循环的异步扫描。<br>3. **可移植双引擎全文检索**：新增 `kb_document_search` 表（PostgreSQL 使用 `to_tsvector('simple', ...)` + GIN 索引，SQLite 使用 FTS5 `unicode61` 虚拟表并辅以中英子串匹配），文档上传、回滚及投稿审核入库时提取 UTF-8 文本/代码与 `.docx`/`.xlsx`/`.pptx` 正文，存量文档正文由 `retention.ts` 后台分批回填；开放受实时 ACL 裁剪的 `GET /v1/knowledge/search`。<br>4. **插件检索工具与外部 RAG 预设**：`@dsmatrix/plugin-knowledge` 注册 `dsmatrix_kb_search` 与 `dsmatrix_kb_read` 只读工具，右侧栏搜索与 `@` 引用融合本地与服务端全文检索（覆盖未订阅的 `optional` 空间）；控制台 MCP 库内置带员工身份头透传的 RAGFlow 与 Dify 外部知识库预设模板。 |
