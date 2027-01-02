# DSMatrix 全栈架构总览（v2.3.0）

本文档汇总 `v2.3.0` 现网各核心子系统的模块边界、协议版本与关键不变式。历史分阶段施工设计稿已归档至 [docs/archive/](archive/README.md)，待实施提案见 [docs/proposals/](proposals/)，架构决策见 [docs/adr/](adr/README.md)。

## 1. 系统拓扑与发布基线

- **独立双线发布**：桌面客户端（`v*`，基于只读子模块 `upstream/deepseek-harness` `dsh-v0.4.0-rc.2`）与管理控制台/服务端/执行面（`console-v*`，共 7 份 `linux/amd64` + `linux/arm64` 非 root `10001:10001` 容器镜像）独立发版。升级时先服务端及执行面、后桌面客户端。
- **核心契约基线**：共享协议 `PROTOCOL_VERSION = 20`（`packages/protocol/`，旧端通过 `apps/server/src/compose.ts` `ComposeCapabilities` 自动裁剪）；可移植 PostgreSQL / SQLite 数据库迁移至 `Migration 47`（`apps/server/src/migrations.ts` + `migrations-post44.ts`）。

```mermaid
flowchart LR
  subgraph Client["终端与渠道"]
    Desktop["桌面客户端 (Electron + dsh desktop-host)"]
    WebUI["云端 Web / 虚拟桌面 (/app/:workspaceId/)"]
    IM["飞书 / 钉钉 / 企微 / 微信 (iLink)"]
  end

  subgraph Control["控制面 (apps/server + apps/console)"]
    API["鉴权 / 期望状态合成 / 知识库 / 任务调度"]
    GW["模型与远程 MCP 代理网关 (硬 DLP + 额度 + 审计链)"]
    Console["Web 管理控制台 (26 页 / 34 路由)"]
  end

  subgraph Exec["隔离执行面与侧车"]
    Orch["dsmatrix-orchestrator (Docker / K8s)"]
    WS["dsmatrix-web / dsmatrix-virtual-desktop"]
    BP["dsmatrix-browser-pool (防 SSRF 出口代理)"]
    Run["dsmatrix-runner (无头执行节点)"]
    IMGW["dsmatrix-im-gateway (长连接网关)"]
  end

  Desktop --> API & GW
  WebUI --> API & GW
  IM --> IMGW --> API
  API --> Orch --> WS
  API --> BP
  Run --> API & GW
```

## 2. 六大子系统落点与不变式

| 子系统 | 核心源码位置 | 关键架构边界与不变式 |
| --- | --- | --- |
| **桌面外壳与双模式扩展** | `upstream-patches/`（8 份最小补丁）、`src/pro/`、`src/workbench-plugin/`、`packages/runtime-reconciler/`、`packages/enterprise-host-plugin/` | 个人模式（`~/.dsmatrix/dsh`）与企业模式（`~/.dsmatrix/enterprise/dsh`）隔离；`src/pro/` 零 `@deepseek-ai/*` 静态导入；期望状态由 `@dsmatrix/runtime-reconciler` 在桌面、Runner、Web 三端统一幂等对账；全四平台打包扩展单一 `primary-runtime`（`Python 3.12.14` / `Node 24.22.3`）。详见 [desktop-client-architecture.zh.md](desktop-client-architecture.zh.md) 与 [agent-runtime-pack.md](agent-runtime-pack.md)。 |
| **管理控制面、网关与运维观测** | `apps/server/src/{app,config,compose,proxy,mcp-proxy,gateway-dlp,outbound-guard,env-catalog,runtime-config,audit}.ts`、`apps/console/src/` | 上游模型与远程 MCP 密钥加密留存服务端，单设备/单运行实例签发 `sk-dsmatrix-*`；模型/MCP 代理执行入出站硬 DLP 与四级周期额度；出站请求经 `safeOutboundFetch`（`DSMATRIX_OUTBOUND_POLICY` / `DSMATRIX_ALLOWED_PRIVATE_HOSTS`）拦截云元数据与控制面侧车；`env-catalog.ts` 统一驱动 `check-env-catalog.mjs` 与控制台「系统 → 运行配置」（`#/runtime-config`）；管理变更与拦截写入 SHA-256 哈希链审计。详见 [enterprise.zh.md](enterprise.zh.md)、[environment-variables.zh.md](environment-variables.zh.md) 与 [security-compliance.zh.md](security-compliance.zh.md)。 |
| **企业安全护栏与策略引擎** | `packages/security-policy/`、`src/workbench-plugin/host/security/`、`apps/server/src/routes/security.ts` | 硬管控在服务端网关（模型白名单、配额、硬 DLP、工具审批），软管控在端侧（工具能力域、`ptc-runtime` Node API 锁定、敏感路径与独立 `.env` 读/写/删防护、MITRE 命令分类、外连检查）。企业模式强制 `security.locked = true` 单一事实来源；个人模式支持单会话临时放行与防篡改只读白名单（`security-trusted-allowances.json`）。 |
| **企业知识库** | `apps/server/src/knowledge/`、`apps/server/src/routes/knowledge-*.ts`、`packages/knowledge-plugin/`、`apps/console/src/knowledge/` | 服务端治理分发与轻量定位（CAS 磁盘去重、PostgreSQL GIN / SQLite FTS5 跨空间检索、>8 MB 可续传分片与权限校验秒传、120s 短时票据流式下载、目录/单文件 ACL 同源校验）+ 端侧 `@dsmatrix/plugin-knowledge` 只读缓存（硬链接/CoW 去重、按 `autoSyncMaxFileBytes` 延后拉取、`dsmatrix_kb_search/list/read` 工具与 `@` 按需物化）。 |
| **云端工作区、隔离浏览器与自主执行** | `packages/orchestrator/`、`packages/browser-pool/`、`packages/runner/`、`apps/server/src/{automation,web-proxy,browser-gateway,workspace-lifecycle}.ts` | `apps/server` 不挂载 `docker.sock`，容器生命周期由独立 `orchestrator`（Docker / K8s 双驱动）管控；工作区主目录持久化至 `/data/workspace/home`，支持按需原地升档至虚拟桌面与限时 `RFB 003.008` HTML5 noVNC 接管、闲置自动降级/休眠；无头 `dsmatrix-runner` 与桌面专职节点均采用单向拉取任务与运行级权限交集围栏。 |
| **多平台 IM 长连接网关** | `packages/im-adapters/`、`packages/im-gateway/`、`apps/server/src/im/` | 零第三方协议依赖，原生接入微信 iLink、企业微信 AI Bot、飞书/Lark 与钉钉长连接（兼容 Webhook）；串行会话队列、多题交互询问 `user_question` 往返、入站图片与 11 类经 OOXML/ZIP64 校验的文档附件、双轨卡片/短码审批、全链路租户 DLP 脱敏，以及私有化端点 DNS/IP 钉扎防 SSRF。 |

## 3. 文档地图

- **使用与部署**：[个人使用指南](user-guide.zh.md) · [企业部署指南](enterprise.zh.md) · [环境变量参考手册](environment-variables.zh.md) · [安全扫描与合规说明](security-compliance.zh.md)
- **开发与规范**：[开发指南](development.zh.md) · [桌面客户端架构](desktop-client-architecture.zh.md) · [Agent 运行时包](agent-runtime-pack.md) · [核心编码准则](core-guidelines.md) · [防御性模式](defensive-patterns.md) · [UI 设计规范](ui-design-guide.md)
- **演进与决策**：[产品与架构路线图](roadmap.md) · [活跃提案（Proposals）](proposals/) · [架构决策记录（ADR）](adr/README.md) · [历史设计归档（Archive）](archive/README.md)
