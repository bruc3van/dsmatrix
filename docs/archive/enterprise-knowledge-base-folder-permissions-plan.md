# 企业知识库按文件夹粒度分配与授权实施计划

- 日期：2026-12-20
- 状态：已实施
- 基线文档：[enterprise-knowledge-base-design.md](enterprise-knowledge-base-design.md)

---

## 1. 背景与目标

当前企业知识库以知识空间（`kb_spaces`）为最小授权与分发单元，文件夹仅作为文档 `rel_path` 的逻辑前缀存在，未参与服务端鉴权与场景包关联。在多部门协作场景下，常见以下需求：

1. **单一公共空间分目录授权**：维护一个公司级制度空间（如 `company-docs`），向不同部门或成员开放特定子目录的只读访问。
2. **分部门下放子目录维护权**：全员可读取整个公共空间，同时将 `hr/`、`finance/`、`legal/` 的上传、编辑、删除与投稿审核权限分别授予对应部门负责人。
3. **场景包按岗位勾选子目录**：在场景包（`ProfileSpec.knowledgeLibrary`）中同时支持引用整个空间与指定子目录（例如研发场景包仅分发 `eng-specs/frontend` 与 `eng-specs/architecture`），减少空间数量膨胀。

本计划在保持现有客户端同步协议与本地插件低耦合的前提下，以目录前缀（`path_prefix`）扩展服务端授权、清单过滤、场景包联动与控制台交互。

---

## 2. 权限模型与规则语义

### 2.1 规则载体与路径规范化

授权规则通过 `path_prefix` 表达作用域：

- 空字符串 `""`：覆盖整个知识空间。
- 非空相对路径（如 `architecture`、`finance/2026`）：覆盖该目录及其全部子目录与文档。

新增统一工具函数 `normalizeFolderPrefix(raw: string): string`：

1. 输入为空或纯空白时返回 `""`。
2. 统一分隔符为 POSIX 斜杠 `/`，去除首尾斜杠。
3. 校验规则与现有 `normalizeRelPath` 对齐：拒绝空路径段（`//`）、`.`、`..`、控制字符、NUL 字节、Windows 非法字符（`<>:"|?*`）、Windows 保留名及尾空格、UTF-8 长度超过 255 字节的单个路径段。
4. 同步生成大小写折叠键 `path_prefix_lower = pathPrefix.toLowerCase()` 用于索引唯一性约束与路径匹配。

### 2.2 完整目录边界匹配

路径命中判定严格按完整目录段边界执行，避免 `hr` 误匹配 `hr-ops`：

```ts
function matchPathPrefix(relPathLower: string, prefixLower: string): boolean {
  if (prefixLower === '') return true
  return relPathLower === prefixLower || relPathLower.startsWith(prefixLower + '/')
}
```

### 2.3 纯并集（Allow-only）合并语义

1. 权限采用纯并集模型，不包含显式拒绝（Deny）或继承打断。
2. 成员在某一空间下的有效权限来自三类来源的并集：
   - 整空间授权规则（`kb_permissions` 中 `path_prefix = ''`）；
   - 文件夹授权规则（`kb_permissions` 中非空 `path_prefix`）；
   - 场景包引用（命中该成员的所有活跃场景包 `spec.knowledgeLibrary`）。
3. 计算结果为两个归约后的前缀集合：`readPrefixes` 与 `maintainPrefixes`。
   - 任一 `maintain` 前缀自动纳入 `readPrefixes`。
   - `reducePrefixes` 对前缀集合执行祖先归约：若集合同时包含 `""` 与 `"hr"`，归约为 `[""]`；若同时包含 `"eng"` 与 `"eng/frontend"`，归约为 `["eng"]`。
   - `readPrefixes` 为空数组表示成员对该空间无访问权限，空间不会出现在该成员的 `DesiredState` 中。
4. 延续现有安全约束：无论 `path_prefix` 是否为空，均禁止 `tenant + maintain` 组合规则。

### 2.4 各操作鉴权规则

| 操作 / 接口 | 鉴权条件 |
| --- | --- |
| 空间出现在 `DesiredState` / 列表 | `readPrefixes.length > 0` |
| `GET /v1/knowledge/spaces/:spaceId/manifest` | `readPrefixes.length > 0`；响应文档列表仅包含 `rel_path_lower` 命中 `readPrefixes` 的活跃文档 |
| `GET /v1/knowledge/blobs/:sha256` | 调用方至少对引用该 `sha256` 的一个活跃文档 `(space_id, rel_path_lower)` 命中对应空间的 `readPrefixes` |
| `POST /v1/knowledge/spaces/:spaceId/documents`（上传/覆盖） | 目标 `relPath` 命中 `maintainPrefixes` |
| `PATCH /v1/knowledge/spaces/:spaceId/documents/:docId`（重命名/移动） | 原路径与目标 `relPath` 均须命中 `maintainPrefixes` |
| `DELETE /v1/knowledge/spaces/:spaceId/documents/:docId` | 文档当前路径命中 `maintainPrefixes` |
| `POST /v1/knowledge/documents/:docId/rollback`（如开放客户端） | 文档当前路径命中 `maintainPrefixes` |
| `POST /v1/knowledge/submissions`（员工投稿） | 空间 `allow_contributions = 1`，且目标 `relPath` 命中 `readPrefixes` |
| `GET /v1/knowledge/spaces/:spaceId/submissions`（维护者查看） | `maintainPrefixes.length > 0`；仅返回目标 `rel_path_lower` 命中 `maintainPrefixes` 的投稿 |
| `POST /v1/knowledge/submissions/:id/review`（维护者审核） | 投稿目标 `rel_path_lower` 命中 `maintainPrefixes` |
| `PUT /v1/knowledge/spaces/:spaceId/subscription`（订阅可选空间） | `readPrefixes.length > 0` |

说明：控制台管理员（`owner` / `admin`）仍具备空间全量操作权限，不受文件夹级规则限制；`auditor` 保持只读。

---

## 3. 数据模型与迁移方案（Migration 26）

在 [migrations.ts](../../apps/server/src/migrations.ts) 中新增 Migration 26，兼容 PostgreSQL 与 SQLite：

```sql
ALTER TABLE kb_permissions
  ADD COLUMN path_prefix TEXT NOT NULL DEFAULT '';

ALTER TABLE kb_permissions
  ADD COLUMN path_prefix_lower TEXT NOT NULL DEFAULT '';

DROP INDEX IF EXISTS kb_permissions_unique;

CREATE UNIQUE INDEX IF NOT EXISTS kb_permissions_unique
  ON kb_permissions (tenant_id, space_id, path_prefix_lower, target_type, target_id);

CREATE INDEX IF NOT EXISTS kb_permissions_space_prefix
  ON kb_permissions (tenant_id, space_id, path_prefix_lower);
```

向后兼容性：

- 既有 `kb_permissions` 行自动填充 `path_prefix = ''` 与 `path_prefix_lower = ''`，语义等价于整空间授权，无数据迁移脚本开销。
- SQLite 与 PostgreSQL 均支持上述 `ALTER TABLE ... ADD COLUMN ... NOT NULL DEFAULT ''` 与重建索引语句。
- 实施前在 CI `postgres` 作业与本地 SQLite 同时验证重复执行与回读行为。

---

## 4. 协议与场景包扩展（`packages/protocol`）

### 4.1 `ProfileSpec.knowledgeLibrary` 兼容扩展

在 [profile.ts](../../packages/protocol/src/profile.ts) 中将 `knowledgeLibrary` 扩展为兼容联合类型：

```ts
export interface KnowledgeLibraryRef {
  spaceId: string
  pathPrefix?: string
}

export type KnowledgeLibraryEntry = string | KnowledgeLibraryRef
```

校验与合并规则：

1. 数组长度上限保持 200。
2. 字符串项等价于 `{ spaceId: entry, pathPrefix: '' }`。
3. 对象项仅允许 `spaceId`、`pathPrefix` 两个键；`spaceId` 校验 `KB_SPACE_ID`，`pathPrefix` 经 `normalizeFolderPrefix` 规范化（非法字符、越界段、`..` 等直接拒绝）。
4. 去重与归约：按 `(spaceId, pathPrefixLower)` 去重；同一 `spaceId` 下若存在整空间引用（`""`）与子目录引用，归约为整空间引用。
5. `mergeProfiles` 对多层场景包的 `knowledgeLibrary` 执行有序并集并按上述规则归约。
6. 序列化规范：整空间引用可继续保存为字符串 `spaceId`，确保旧版本消费方读取无兼容性破坏；仅当 `pathPrefix !== ''` 时写入对象 `{ spaceId, pathPrefix }`。

### 4.2 `ManagedKnowledgeSpace` 与客户端协议兼容性

- 协议 v9 的 `ManagedKnowledgeSpace` 字段结构保持不变，服务端负责按用户 `readPrefixes` 过滤清单与 Blob，旧版本及当前客户端无需理解文件夹权限规则即可正确同步。
- 为使客户端 UI 能准确展示维护操作范围（如上传目标路径限制、隐藏无权删除的文件按钮），规划在后续协议迭代中为 `ManagedKnowledgeSpace` 增加可选字段 `maintainPrefixes?: string[]`（或 `readPrefixes?: string[]` 仅供展示）。在协议字段启用前，写操作由服务端按路径强制裁决并返回 `403 kb_forbidden`。

### 4.3 审计动作

1. 新增审计动作 `kb.folder.renamed`，`detail` 记录 `{ spaceId, fromPrefix, toPrefix, movedDocuments, updatedRules, updatedProfiles }`。
2. `kb.permissions.updated` 的 `detail` 增加 `scopePathPrefix`（全量更新时为 `null`，按目录更新时为对应前缀）及规则数量。

---

## 5. 服务端核心实现（`apps/server`）

### 5.1 权限解析与分层清单计算（`knowledge-store.ts`）

1. **访问上下文**：
   - 将 [knowledge-store.ts](../../apps/server/src/knowledge-store.ts) 中的 `resolveUserSpaces` 内部计算升级为返回完整前缀集合：
     - `readPrefixes: string[]`
     - `maintainPrefixes: string[]`
     - `effectiveSyncMode: 'auto' | 'optional'`（只要任一命中该空间的活跃场景包引用即生效为 `auto`）
     - `hasFolderRules: boolean`（该空间是否存在任意非空 `path_prefix` 权限行，或当前用户命中带非空 `pathPrefix` 的场景包引用）
   - 顶层 `permission` 字段取值语义：若 `maintainPrefixes` 包含 `""` 或非空，按需映射为 `'maintain'`（用于标识用户在该空间具有至少部分维护权），具体路径操作一律调用 `assertPathPermission(access, relPath, 'read' | 'maintain')`。
2. **分层 `manifestHash` 与文档统计**：
   - 若 `hasFolderRules === false` 且 `readPrefixes` 包含 `""`：直接复用 `kb_spaces.manifest_hash` 与空间聚合统计，零额外开销。
   - 若 `hasFolderRules === true` 且未覆盖整个空间：按 `readPrefixes` 过滤活跃文档，实时计算 `computeManifestHash(filteredDocs)`、`fileCount`、`totalBytes`。
   - `buildManifest(spaceId, person)` 按 `person` 的 `readPrefixes` 过滤文档，并返回过滤后的 `manifestHash` 与弱 ETag `W/"<filteredHash>"`；`If-None-Match` 匹配过滤后的 ETag 返回 `304`。
3. **Blob 跨目录隔离鉴权**：
   - 新增 `canAccessBlob(person, sha256)`：查询所有 `tenant_id = $1 AND sha256 = $2 AND deleted_at IS NULL` 的活跃文档 `(space_id, rel_path_lower)`（关联未归档空间），与 `person` 的各空间 `readPrefixes` 逐一匹配；任一命中即放行，否则返回 `403`。
   - 该机制同时覆盖内容去重场景：同一份字节内容同时存在于无权目录 A 与有权目录 B 时允许下载；仅存在于无权目录 A 时拒绝下载。

### 5.2 权限管理与目录操作接口（`app.ts` + `knowledge-store.ts`）

1. **`PUT /admin/api/kb/spaces/:id/permissions`**：
   - 兼容两种入参模式：
     - **全量模式**（未传 `pathPrefix`）：替换该空间全部权限规则，每条规则支持可选 `pathPrefix` 字段（默认 `""`）。
     - **单目录作用域模式**（传入 `pathPrefix`）：仅替换该 `path_prefix_lower` 下的权限规则，避免编辑单个文件夹授权时误覆盖空间或其他目录规则。
   - 校验：拒绝 `tenant + maintain`；校验 `department`/`user` 存在性；事务内调用 `pruneUnauthorizedSubscriptions` 与 `bumpKbRevision`。
2. **`POST /admin/api/kb/spaces/:id/folders/rename`（新增）**：
   - 入参：`{ fromPrefix, toPrefix }`。
   - 持 `lockSpace` 事务锁按固定顺序执行：
     1. 校验空间未归档，规范化 `fromPrefix` 与 `toPrefix`（两者均须非空且不相等）；
     2. 校验目标前缀不与现有活跃文档路径冲突（不可将 `a` 重命名为已存在的单文件 `b`，也不可与已有子路径碰撞）；
     3. 批量更新 `kb_documents` 中匹配 `fromPrefix` 的活跃文档 `rel_path` 与 `rel_path_lower`；
     4. 批量更新 `kb_permissions` 中匹配 `fromPrefix`（含其子前缀）的 `path_prefix` 与 `path_prefix_lower`；若目标路径已存在同 `(target_type, target_id)` 规则，按 `maintain > read` 合并去重；
     5. 扫描引用该空间的活跃场景包，更新 `spec.knowledgeLibrary` 中匹配 `fromPrefix`（含子前缀）的条目，递增场景包版本与 `config_revision`；
     6. 调用 `recomputeSpaceManifest`、`bumpKbRevision` 并写入 `kb.folder.renamed` 审计事件。
3. **`GET /admin/api/kb/spaces/:id/effective-access?userId=<id>`（新增）**：
   - 返回指定成员在该空间的有效 `readPrefixes`、`maintainPrefixes`、`effectiveSyncMode` 以及每条命中的规则来源（整空间规则 / 文件夹规则 / 场景包名称与前缀），供控制台排查权限归属。

### 5.3 关联模块适配（`compose.ts` / `identity/sync.ts`）

- [compose.ts](../../apps/server/src/compose.ts)：从 `layers` 提取 `spec.knowledgeLibrary` 时统一转为 `KnowledgeLibraryRef[]` 传给 `knowledgeStore.resolveUserSpaces`。
- `activeProfileKnowledgeMap` 与归档 `kb_space_in_use` 校验：同时识别字符串 `spaceId` 与对象 `{ spaceId, pathPrefix }`，确保仅引用子目录的场景包也会阻止空间被直接归档。
- 目录同步与部门删除级联清理 `kb_permissions`：现有 `DELETE FROM kb_permissions WHERE tenant_id = $1 AND target_type = 'department' AND target_id = $2` 自动覆盖全部 `path_prefix` 行。

---

## 6. 控制台与客户端交互设计

### 6.1 控制台（`apps/console`）

1. **文档管理页左侧目录树（快捷入口）**：
   - 每个文件夹项右侧增加「授权」与「重命名」操作按钮；存在独立规则的目录显示规则数量角标。
   - 点击「授权」弹出抽屉，复用 `orgTreePicker` 配置该目录的维护权限与访问权限，保存时调用单目录作用域模式的 `PUT /admin/api/kb/spaces/:id/permissions`。
   - 点击「重命名」弹出对话框，调用 `POST /admin/api/kb/spaces/:id/folders/rename` 并刷新目录树与文档列表。
2. **空间「访问与维护权限」页（总览入口）**：
   - 上半部分保留整空间（`pathPrefix = ""`）的双组织树配置。
   - 顶部增加「按成员查询有效权限」输入框，选中成员后调用 `effective-access` 接口展示可读/可维护范围与命中来源。
   - 下方新增「子目录专项授权」面板：表格展示 `文件夹前缀`、`维护对象`、`访问对象`、`触达人数`、`操作（编辑 / 移除）`；支持「新增文件夹授权」，默认提供现有目录树点选，并允许手动输入预设目录前缀（支持先授权再由维护者上传文档）。
3. **场景包编辑页「从知识库选择」弹窗**：
   - 每个空间行支持勾选整个空间，同时提供展开按钮按目录树勾选指定子目录；已关联列表以 `空间名 / 目录前缀` 展示。
   - 保持与现有 `spec.knowledgeLibrary` 数据结构兼容，编辑保存时整空间项写字符串、子目录项写 `{ spaceId, pathPrefix }`。
4. **已知显示问题修复**：
   - 修复 [page-knowledge.js](../../apps/console/page-knowledge.js) 中 CSV 预览 `contentHost.replaceChildren(...)` 传入布尔 `false` 导致表格下方渲染字面量 `false` 的问题。

### 6.2 客户端插件（`packages/knowledge-plugin`）

1. **同步引擎零协议改造**：
   - 服务端在 `manifest` 与 `desired-state` 中已完成过滤；当员工权限从整空间缩减到某子目录或从目录 A 切换至目录 B 时，增量同步自动删除本地不再出现的旧目录文件。
2. **右侧栏排版与权限反馈**：
   - 修复 [styles.ts](../../packages/knowledge-plugin/src/client/styles.ts) 中 `.dsh_kb_btn` 缺少 `white-space: nowrap; flex-shrink: 0` 导致的按钮换行与长文件名拥挤问题。
   - 当维护操作（上传、删除、审核投稿）收到服务端 `403 kb_forbidden` 时，在面板内展示明确的范围受限提示。

---

## 7. 分阶段实施计划与验收测试

### 7.1 实施阶段

| 阶段 | 涉及文件 | 交付内容 |
| --- | --- | --- |
| Phase 1：数据库迁移与协议 | `apps/server/src/migrations.ts`、`packages/protocol/src/profile.ts`、`scripts/check-protocol.mjs` | Migration 26、`KnowledgeLibraryRef` 类型与校验/归约逻辑、协议单元测试 |
| Phase 2：服务端核心与接口 | `apps/server/src/knowledge-store.ts`、`apps/server/src/compose.ts`、`apps/server/src/app.ts`、`apps/server/src/audit.ts` | 前缀规范化与匹配、分层 `manifestHash`、过滤清单与 Blob 鉴权、单目录权限更新、`folders/rename`、`effective-access`、审计动作 |
| Phase 3：控制台界面与修复 | `apps/console/page-knowledge.js`、`apps/console/page-profiles.js`、`apps/console/api.js`、`apps/console/i18n-en.js`、`apps/console/style.css` | 目录树快捷授权与重命名抽屉、子目录专项授权面板、有效权限查询、场景包目录勾选器、CSV 预览 `false` 修复 |
| Phase 4：客户端插件调整 | `packages/knowledge-plugin/src/client/styles.ts`、`packages/knowledge-plugin/src/client/components/KnowledgePanel.tsx`、`packages/knowledge-plugin/src/client/locales.ts` | 侧栏按钮不折行与文件行排版修复、越权操作错误文案 |
| Phase 5：集成测试与端到端验证 | `scripts/check-knowledge-server.mjs`、`scripts/check-knowledge-plugin.mjs`、`scripts/check-knowledge-console.mjs` | 全量前缀鉴权、客户端同步收缩、控制台交互测试与 CI 双引擎（SQLite / PostgreSQL）校验 |

### 7.2 验收测试矩阵

1. **前缀边界防穿透**：授予用户 `hr` 目录 `read` 权限，验证可读取 `hr/a.md` 与 `hr/2026/b.md`，无法读取 `hr-ops/c.md`、`hr_internal/d.md` 及根目录文件。
2. **纯并集叠加**：部门授予 `eng/` 只读、成员个人授予 `eng/backend/` 维护，验证成员可读 `eng/frontend/` 且仅可上传/修改/删除 `eng/backend/` 内文件。
3. **跨目录移动双向校验**：验证将 `eng/backend/x.md` 移动到 `eng/frontend/x.md` 返回 `403`；在 `eng/backend/` 内重命名成功。
4. **去重 Blob 跨目录隔离**：将相同字节内容分别上传至无权目录 `secret/copy.bin` 与有权目录 `public/copy.bin`，验证有权用户可下载；删除 `public/copy.bin` 后再下载同一 `sha256` 返回 `403`。
5. **投稿与审核范围**：验证员工仅可向自己 `readPrefixes` 内的目录提交投稿；目录维护者仅能列出并审核落在自身 `maintainPrefixes` 内的投稿。
6. **目录原子重命名**：将 `finance/2025` 重命名为 `finance/2026`，验证文档路径、对应文件夹权限规则、引用该前缀的场景包同步更新，且未丢失授权与未破坏 `config_revision`/`kb_revision` 一致性。
7. **场景包按文件夹分发**：场景包引用 `{ spaceId, pathPrefix: 'architecture' }` 时，命中成员的 `DesiredState` 与 `manifest` 仅包含 `architecture/` 下文档且同步模式生效为 `auto`；归档被该场景包引用的空间返回 `409 kb_space_in_use`。
8. **客户端收缩同步**：用户从整空间权限缩减为单子目录权限后，插件执行增量同步自动删除本地不再有权访问的其他目录文件。
9. **双引擎与回归**：SQLite 与 PostgreSQL（CI `postgres` 作业）均通过 Migration 26 与 `check:knowledge-server`；`check:knowledge-plugin`、`check:knowledge-console` 与既有回归检查全部通过。

---

## 8. 边界条件与风险控制

1. **锁序与并发一致性**：`folders/rename` 持有 `lockSpace` 并在同一事务内修改文档、权限与场景包，防止重命名期间并发上传落入旧前缀导致权限分裂；涉及多行场景包更新时按 `profile.id` 升序加锁或执行乐观版本重试。
2. **清单哈希计算开销**：仅在空间存在非空 `path_prefix` 权限或用户命中带前缀的场景包引用时按用户过滤计算哈希；无子目录规则的空间继续直接复用 `kb_spaces.manifest_hash`。后续若单空间文档数达到万级且存在大量差异化前缀组合，可在进程内按 `(tenantId, spaceId, spaceManifestRevision, reducedReadPrefixesKey)` 增加有界 LRU 缓存。
3. **空目录预设权限展示**：因空目录不单独建表，已配置权限但尚无文档的 `path_prefix` 仍保留在「子目录专项授权」表格中并正常展示；文档管理页仅基于活跃文档构建目录树，避免产生无效空节点。
4. **旧场景包与旧设备兼容**：整空间引用继续保持字符串格式序列化，未启用子目录权限的空间与现有客户端行为完全一致；`tenant + maintain` 禁令在全部前缀作用域下统一生效。
