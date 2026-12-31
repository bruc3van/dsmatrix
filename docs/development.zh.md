# 开发指南

[English](development.md)

本文说明 `dsmatrix`（DS矩阵）基于 `upstream/deepseek-harness` 子模块的源码初始化、构建与验证命令、平台打包及发布流程。桌面端架构与扩展边界见[桌面客户端架构](desktop-client-architecture.zh.md)。

## 从源码初始化与构建

源码开发需要 Node.js `^22.19.0 || >=24.0.0`、Corepack 管理的 [pnpm](https://pnpm.io/) 以及 Git 子模块支持。

```sh
git clone --recurse-submodules https://github.com/bruc3van/dsmatrix.git
cd dsmatrix
# 若已有仓库未初始化子模块：
git submodule update --init --recursive

pnpm install --frozen-lockfile
(cd upstream/deepseek-harness && CI=true corepack pnpm install --frozen-lockfile)

pnpm run upstream:apply
pnpm run upstream:check
(cd upstream/deepseek-harness && CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries)
(cd upstream/deepseek-harness && CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm --filter @deepseek-ai/dsh-typert-registry run bundle && CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm --filter @deepseek-ai/dsh-api-gateway run bundle)
pnpm run build
pnpm run build:knowledge-plugin
```

打包桌面客户端前若子模块内的上游桌面包包含补丁改动，执行：

```sh
(cd upstream/deepseek-harness && CI=true corepack pnpm run build)
```

## 目录与职责边界

- `upstream/deepseek-harness`：固定 commit 的上游 `deepseek-harness` 子模块（包含 `apps/desktop`、`apps/desktop-host` 及官方运行时包）。
- `upstream-patches/`：按序号维护的 7 份最小化补丁层（`01-desktop-host-pro-hooks.patch` 至 `07-desktop-welcome-optional-account.patch`），受 `upstream-patches/patch-manifest.json` 管控，由 `scripts/upstream-apply.mjs` 幂等应用，并由 `scripts/upstream-check.mjs` 校验补丁可逆性、IPC 契约、目标文件白名单、单补丁新增行数预算及 `apps/desktop/src/main.ts` 改动上限（`<= 180` 行）。
- `src/pro/`：独立的 Pro 主进程、Preload、企业模式、安全校验与数据迁移扩展，由 `scripts/build-pro.mjs` 使用 `esbuild` 编译至 `.build/`。`src/pro/` 禁止静态导入 `upstream/deepseek-harness` 或 `@deepseek-ai/*` 模块。
- `src/workbench-plugin/`：统一的企业工作台与桌面设置插件，由 `scripts/build-workbench-plugin.mjs` 构建至 `.build/workbench-plugin`。
- `packages/knowledge-plugin/`：企业知识库标准 Cordis Host + Client 双端插件，由 `scripts/build-knowledge-plugin.mjs` 构建至 `.build/knowledge-plugin`。
- `packages/runtime-reconciler/`：供 `desktop`、`headless` 与 `web` 共用的纯 Node 多 Profile 期望状态对账包。
- `packages/enterprise-host-plugin/`：纯 Host 运行时管控 Cordis 插件（`auth`、`telemetry`、`scheduleSync`、`remoteApproval`），无 Client 代码与 `@deepseek-ai/*` 静态导入。
- `packages/runner/`：隔离无头任务执行器、Linux `dsmatrix` Web CLI、本地控制桥与虚拟桌面鉴权 noVNC 桥接进程。
- `packages/orchestrator/`：独立最小权限容器编排代理（支持 `docker` 与 `kubernetes` 双驱动），与 `apps/server` 物理隔离；配套清单见 `deploy/k8s/`。
- `packages/protocol/`、`apps/server/`、`apps/console/`：客户端与服务端共享的企业期望状态协议（`PROTOCOL_VERSION = 18`，含 `cua.mode`、`schedule`、知识空间自助管理、云端工作区与云端隔离浏览器策略）、管理服务端、模型/MCP 代理网关、IM Webhook 网关、`/app/:workspaceId/*` 反代与 TypeScript + `esbuild` 编译的 Web 管理控制台。

## 验证命令

```sh
pnpm run upstream:apply                 # 应用上游补丁至子模块
pnpm run upstream:check                 # 校验补丁状态、IPC 契约与 main.ts diff 预算
pnpm run build                          # 编译 Pro 扩展与 workbench 插件
pnpm run build:knowledge-plugin         # 编译企业知识库 Cordis 双端插件
pnpm run typecheck                      # 全仓 TypeScript 类型检查
pnpm run lint                           # 全仓 oxlint 与上游 lint:upstream 检查

pnpm run check:dco                      # 校验提交的 DCO 1.1 Signed-off-by 尾注
pnpm run check:identity                 # 校验 appId、productName 与 NOTICE/文档身份约定
pnpm run check:architecture             # 校验多端面隔离与 upstream-patches 预算
pnpm run check:pro                      # 校验 Pro 扩展静态隔离与核心行为
pnpm run check:web-to-desktop-migration # 验证 profiles/web -> profiles/desktop 幂等迁移
pnpm run check:legacy-update-feed       # 验证旧版更新清单兼容逻辑
pnpm run check:workbench-plugin         # 验证 workbench 插件交互、文案与能力开关
pnpm run check:runtime-network          # 验证网络环境变量叠加与 NO_PROXY 规则
pnpm run check:mac-folder-access        # 验证 macOS 文件夹权限检查辅助逻辑

pnpm run check:protocol                 # 协议与 CUA 策略测试
pnpm run check:enterprise               # 企业对账器与插件策略缓存测试
pnpm run check:legacy-import            # 客户端旧版导入校验
pnpm run check:server                   # 服务端集成测试（默认 SQLite，可设 DSMATRIX_CHECK_DATABASE_URL）
pnpm run check:gateway                  # 模型网关代理测试
pnpm run check:mcp-gateway              # 远程 MCP 网关测试
pnpm run check:market                   # 私有插件市场测试
pnpm run check:office-catalog           # 办公 Skill 目录测试
pnpm run check:preset-catalog           # 预置 Skill 清单与许可证校验
pnpm run check:oidc                     # OIDC 登录集成测试
pnpm run check:directory                # 组织通讯录同步测试（飞书/钉钉/企业微信）
pnpm run check:role-workflows           # 岗位工作流模板测试
pnpm run check:security                 # 安全控制与企业策略插件测试
pnpm run check:console-tokens           # 控制台令牌测试
pnpm run check:console-routes           # 控制台 18 个页面模块双语全路由浏览器 E2E 冒烟
pnpm run check:console                  # Web 管理控制台构建与集成测试
pnpm run check:knowledge-server         # 企业知识库服务端与权限集成测试
pnpm run check:knowledge-plugin         # 企业知识库插件真实 Loader 集成测试
pnpm run check:knowledge-console        # 企业知识库控制台交互测试
pnpm run check:automation-server        # 阶段一自动化控制面、服务账号与调度测试
pnpm run check:web-platform             # 阶段二 Web 平台、Docker/K8s 编排器与反代测试
pnpm run check:phase3-autonomous        # 阶段三自主节点、远程审批、noVNC 与 IM 通知测试
pnpm run check:runner                   # 无头执行器、控制桥与隔离目录测试
pnpm run check:upstream-cordis-seams    # 真实上游 Loader 服务契约集成测试
pnpm run check:ci:postgres              # 自动创建隔离数据库并并行运行全量 PostgreSQL 服务端测试
pnpm run check:coverage                 # 输出核心协议、安全策略与控制台逻辑源码覆盖率报告
pnpm run smoke:server-docker            # 构建生产 Dockerfile 并验证非特权容器 /healthz 与控制台探活
pnpm run smoke:execution-docker         # 构建并冒烟 orchestrator/runner/web/virtual-desktop 执行面镜像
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
- **管理控制台与服务端（`console-v*`）**：保持 `apps/server/package.json` 与 `apps/console/package.json` 版本号一致，推送 `console-v*` 标签将触发 `.github/workflows/release-console.yml`，在真实 PostgreSQL 环境完成服务端与网关校验后，构建冒烟并发布 6 个容器镜像（`dsmatrix-server`、`dsmatrix-orchestrator`、`dsmatrix-runner`、`dsmatrix-web`、`dsmatrix-virtual-desktop`、`dsmatrix-browser-pool`）至 GHCR 与对应 GitHub Release；Kubernetes 部署清单位于 `deploy/k8s/`。
