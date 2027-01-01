# 开发指南

[English](development.md)

本文说明 `dsmatrix`（DS矩阵）基于 `upstream/deepseek-harness` 子模块的源码初始化、构建与验证命令、平台打包及发布流程。全栈子系统边界见[全栈架构总览](architecture.zh.md)，桌面端扩展边界见[桌面客户端架构](desktop-client-architecture.zh.md)。

## 从源码初始化与构建

源码开发需要 Node.js `^22.19.0 || >=24.0.0`（服务端与内置 `node:sqlite` 及上游子模块推荐 Node 24+）、Corepack 管理的 [pnpm](https://pnpm.io/)（根仓 `pnpm@11.16.0`）以及 Git 子模块支持（当前锁定上游 `dsh-v0.4.0-rc.2`，桌面外壳 `electron 44.11.5`）。

```sh
git clone --recurse-submodules https://github.com/bruc3van/dsmatrix.git
cd dsmatrix
# 若已有仓库未初始化子模块：
git submodule update --init --recursive

pnpm install --frozen-lockfile
(cd upstream/deepseek-harness && CI=true corepack pnpm install --frozen-lockfile)

# 一键应用并校验补丁、编译上游宿主库与必需 bundle 产物
pnpm run prepare:upstream-host

pnpm run build
pnpm run build:knowledge-plugin
pnpm run build:enterprise-host-plugin
pnpm run build:console
```

打包桌面客户端前若子模块内的上游桌面包包含补丁改动，执行：

```sh
(cd upstream/deepseek-harness && CI=true corepack pnpm run build)
```

## 目录与职责边界

- `upstream/deepseek-harness`：固定 commit 的上游 `deepseek-harness` 子模块（当前 `dsh-v0.4.0-rc.2`，包含 `apps/desktop`、`apps/desktop-host` 及官方运行时包）。
- `upstream-patches/`：按序号维护的 7 份最小化补丁层（`01-desktop-host-pro-hooks.patch` 至 `07-desktop-welcome-optional-account.patch`），受 `upstream-patches/patch-manifest.json` 管控，由 `scripts/upstream-apply.mjs` 幂等应用，并由 `scripts/upstream-check.mjs` 校验补丁可逆性、IPC 契约、目标文件白名单、单补丁新增行数预算及 `apps/desktop/src/main.ts` 改动上限（`<= 190` 行）。
- `src/pro/`：独立的 Pro 主进程、Preload、企业模式、安全校验与数据迁移扩展，由 `scripts/build-pro.mjs` 使用 `esbuild` 编译至 `.build/`。`src/pro/` 禁止静态导入 `upstream/deepseek-harness` 或 `@deepseek-ai/*` 模块。
- `src/workbench-plugin/`：统一的企业工作台与桌面设置插件，由 `scripts/build-workbench-plugin.mjs` 构建至 `.build/workbench-plugin`。
- `packages/`（10 个 workspace 包）：
  - `packages/protocol/`：客户端与服务端共享的企业期望状态协议（`PROTOCOL_VERSION = 20`，含 `cua.mode`、`schedule`、知识库自助管理与按需同步、云端工作区、隔离浏览器、远程审批与交互询问策略）。
  - `packages/security-policy/`：前后端与端侧共用的安全护栏规则目录、命令/DLP 归一化与策略推导包。
  - `packages/runtime-reconciler/`：供 `desktop`、`headless` 与 `web` 共用的纯 Node 多 Profile 期望状态对账包。
  - `packages/knowledge-plugin/`：企业知识库标准 Cordis Host + Client 双端插件，由 `scripts/build-knowledge-plugin.mjs` 构建至 `.build/knowledge-plugin`。
  - `packages/enterprise-host-plugin/`：纯 Host 运行时管控 Cordis 插件（`auth`、`telemetry`、`scheduleSync`、`remoteApproval`、云端升档与浏览器池工具），由 `scripts/build-enterprise-host-plugin.mjs` 构建，无 Client 代码与 `@deepseek-ai/*` 静态导入。
  - `packages/runner/`：隔离无头任务执行器、Linux `dsmatrix` Web CLI、本地控制桥与虚拟桌面鉴权 noVNC 桥接进程。
  - `packages/orchestrator/`：独立最小权限容器编排代理（支持 `docker` 与 `kubernetes` 双驱动），与 `apps/server` 物理隔离；配套清单见 `deploy/k8s/`。
  - `packages/browser-pool/`：独立无状态云端隔离浏览器池服务（内置防 SSRF/防泄漏受控出口代理）。
  - `packages/im-adapters/` 与 `packages/im-gateway/`：零第三方依赖的多平台 IM 长连接适配层与独立网关服务（微信 iLink、企业微信智能机器人、飞书/Lark、钉钉，含入站图片/白名单文档附件与 DNS/IP 钉扎防护）。
- `apps/server/` 与 `apps/console/`：管理服务端（PostgreSQL / SQLite 可移植存储，迁移至 `Migration 47`）、模型/MCP 代理与硬 DLP 网关、环境变量元数据目录与只读运行配置快照（`env-catalog.ts` / `runtime-config.ts`）、`/app/:workspaceId/*` 鉴权反代，以及 TypeScript + `esbuild` 编译的 Web 管理控制台（26 个页面模块、34 条路由，含「系统 → 运行配置」`#/runtime-config`）。

## 验证命令

```sh
pnpm run prepare:upstream-host          # 应用并校验补丁，编译上游宿主库与必需 bundle
pnpm run build:pro                      # 编译 Pro 扩展与 workbench 插件（等同 pnpm run build）
pnpm run build:knowledge-plugin         # 编译企业知识库 Cordis 双端插件
pnpm run build:enterprise-host-plugin   # 编译纯 Host 企业运行时插件
pnpm run build:console                  # 编译 TypeScript Web 管理控制台
pnpm run typecheck                      # 全仓 TypeScript 类型检查
pnpm run lint                           # 全仓 oxlint 与上游补丁触达文件检查

# 分层与全量 CI 门禁
pnpm run check:ci                       # 与 CI/Release 共用的全量分层验证（static + client + server）
pnpm run check:ci:affected              # 按改动面增量筛选并复用本地通过缓存
pnpm run check:ci:static                # 静态边界、DCO、文件大小、空 catch、as unknown 等静态门禁
pnpm run check:ci:client                # 客户端扩展、工作台与知识库插件套件
pnpm run check:ci:server                # 服务端、网关、知识库、自动化、IM 与控制台套件
pnpm run check:ci:postgres              # 自动创建隔离数据库并并行运行全量 PostgreSQL 服务端测试

# 常用专项检查（完整清单见 package.json）
pnpm run check:architecture             # 多端面隔离与 upstream-patches 预算校验
pnpm run check:empty-catch              # 空 catch 规范与基线棘轮校验
pnpm run check:no-unknown-casts         # 禁止新增 as unknown 断言校验
pnpm run check:file-size                # 源码文件行数基线棘轮校验
pnpm run check:dco                      # 提交的 DCO 1.1 Signed-off-by 尾注校验
pnpm run check:identity                 # appId、productName 与 NOTICE/文档身份约定
node scripts/check-env-catalog.mjs      # 校验 env-catalog.ts 与源码、环境变量文档覆盖率
pnpm run check:security-policy          # 安全护栏规则、命令/DLP 与策略合并测试
pnpm run check:gateway-dlp              # 模型与 MCP 网关入出站硬 DLP 测试
pnpm run check:im-gateway               # 独立 IM 长连接网关与适配器测试
pnpm run check:console-routes           # 控制台 26 个页面模块双语全路由浏览器 E2E 冒烟
pnpm run check:console                  # Web 管理控制台构建、安全与交互集成测试
pnpm run check:knowledge-console        # 企业知识库控制台交互测试（支持 --section=<name> 分段）
pnpm run check:upstream-cordis-seams    # 真实上游 Loader 服务契约集成测试
pnpm run check:coverage                 # 输出核心协议、安全策略与控制台逻辑源码覆盖率报告
pnpm run smoke:server-docker            # 构建生产 Dockerfile 并验证非特权容器 /healthz 与控制台探活
pnpm run smoke:execution-docker         # 构建并冒烟执行面容器镜像
```

## 打包与冒烟验证

打包流程通过 `scripts/package-desktop.mjs` 调用上游 `apps/desktop/scripts/package-target.ts`，并注入 `scripts/pro-builder-overlay.mjs`（Pro 身份、图标、扩展资源、更新配置覆盖）、`scripts/extend-primary-runtime.mjs`（注入企业策略与内置市场插件）以及 `scripts/stage-macos-cua-helper.mjs`（macOS CUA Helper 预备）。

```sh
# 为当前平台生成未签名解包目录，用于本地快速验证
DSH_DESKTOP_UNSIGNED=1 node scripts/package-desktop.mjs --dir

# 指定目标平台：mac-arm64 | mac-x64 | win-x64 | linux-x64
DSH_DESKTOP_UNSIGNED=1 node scripts/package-desktop.mjs mac-arm64 --dir

# 运行 macOS 打包产物与 desktop-host 启动冒烟验证
node scripts/smoke-upstream-desktop.mjs
```

### Linux x64

Linux 构建目标为 x64 AppImage 与 DEB（以 Ubuntu 24.04 为基准）。Ubuntu 24.04 默认限制非特权用户命名空间；DEB 包会将 [resources/dsmatrix-deb.apparmor](../resources/dsmatrix-deb.apparmor) 打包到 `/opt/DSMatrix/resources/apparmor-profile`，并在宿主 AppArmor ABI 支持时由 `resources/deb-after-install.sh` 自动安装 `/etc/apparmor.d/dsmatrix-deb`。

### macOS 签名证书

正式发布由 `scripts/sign-mac.mjs` 作为 `electron-builder` 的 `mac.sign` 钩子执行签名，并通过 `scripts/mac-signing-cert.sha1` 固定证书指纹，确保更新后保留 macOS 文件夹隐私授权。CI 在设置 `DSH_MAC_SIGN_REQUIRED=1` 与 `DSH_MAC_SIGN_P12_BASE64` / `DSH_MAC_SIGN_P12_PASSWORD` 后自动使用固定证书签名；无证书的本地构建自动退回 ad-hoc 签名。签名校验命令：

```sh
pnpm run check:mac-signature
```

## 版本发布

- **桌面客户端（`v*`）**：推送 `v*` 标签将触发 `.github/workflows/release.yml`，自动完成源码校验、四平台（`mac-arm64`、`mac-x64`、`win-x64`、`linux-x64`）`node scripts/package-desktop.mjs <target> --release` 打包、macOS 签名校验与冒烟测试、生成 `SHA256SUMS.txt` 与 `dsmatrix-latest.json` 在线更新清单并发布 GitHub Release。macOS 预发布版（`+` 构建元数据前含 `-` 的版本号，如 `-rc`）默认使用 `UDZO` 加速 DMG 打包，正式版默认使用 `ULMO`（除非经 `dmg_format` / `DSH_DMG_FORMAT` 显式覆盖）；正式版发布前的最终候选 RC 须通过 `workflow_dispatch` 选择 `dmg_format=ULMO`（或本地设置 `DSH_DMG_FORMAT=ULMO`）验证一次正式 LZMA DMG 打包。
- **管理控制台与服务端（`console-v*`）**：保持 `apps/server/package.json`、`apps/console/package.json` 与 `packages/runner/package.json` 版本号一致，推送 `console-v*` 标签将触发 `.github/workflows/release-console.yml`，在真实 PostgreSQL 环境完成服务端与网关校验后，构建冒烟并发布全部 7 个双架构容器镜像（`dsmatrix-server`、`dsmatrix-orchestrator`、`dsmatrix-runner`、`dsmatrix-web`、`dsmatrix-virtual-desktop`、`dsmatrix-browser-pool`、`dsmatrix-im-gateway`，全链路非 root `10001:10001`）至 GHCR 与对应 GitHub Release；Kubernetes 部署清单位于 `deploy/k8s/`。
