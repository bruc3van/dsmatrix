# 桌面客户端架构

[English](desktop-client-architecture.md)

## 概述

`dsmatrix` 基于官方 `upstream/deepseek-harness` 桌面应用（`apps/desktop`）与宿主进程（`apps/desktop-host`）构建，不再自建独立 Electron 外壳或 `dsh web` 反向代理层。企业管控、macOS 钥匙串与文件夹权限加固、独立数据目录、`profiles/web -> profiles/desktop` 迁移、Agent Python 运行时、内置插件市场、应用内更新器、本机执行节点桥接以及托盘/Dock 控制均位于解耦的扩展与共享包层（`src/pro/`、`src/workbench-plugin/`、`packages/runtime-reconciler/`、`packages/security-policy/`、`packages/knowledge-plugin/`、`packages/enterprise-host-plugin/`），并通过八份受审计的最小补丁（`upstream-patches/`）接入官方外壳与底层运行时。

客户端与管理服务端、模型网关和 MCP 代理的关系见[内网架构与请求路径](enterprise.zh.md#内网架构与请求路径)。下图展示桌面客户端内部的扩展结构。

```mermaid
flowchart LR
  U["upstream/deepseek-harness (apps/desktop + apps/desktop-host)"] -->|"8 份最小化 upstream-patches/"| H["运行时 Pro 钩子 (.build/pro-extension.mjs)"]
  H --> P["src/pro/（esbuild 独立编译，零 @deepseek-ai/* 静态导入）"]
  P --> E["@dsmatrix/runtime-reconciler + @dsmatrix/security-policy（状态对账与安全策略）"]
  P --> M["profiles/web -> profiles/desktop 幂等迁移"]
  P --> W["Cordis 插件层（workbench-plugin / knowledge-plugin / enterprise-host-plugin）"]
  R["upstream primary-runtime"] -->|"scripts/extend-primary-runtime.mjs"| E
```

## 架构层次与边界

1. **上游子模块底座（`upstream/deepseek-harness`）**
   - `apps/desktop`：负责 Electron 窗口生命周期、原生渲染与帧转发、`desktop-host` 子进程监护、本地 `profiles/desktop` 初始化与跨平台安装包构建。
   - `apps/desktop-host`：负责通过受控 IPC/stdio 拉起 Cordis 插件容器并加载官方 Web UI。

2. **最小化补丁层（`upstream-patches/`）**
   - `01-desktop-host-pro-hooks.patch`：为 `desktop-host` 增加绝对路径校验的 `--patch-file` 叠加入口与子进程环境变量覆盖，并在宿主诊断输出中脱敏流式 token 查询参数。
   - `02-plugin-manager-and-recovery-enterprise-guard.patch`：在 `plugin-manager` 与恢复流中读取带会话 HMAC 校验的 `DSH_DESKTOP_PLUGIN_POLICY` 缓存，对企业锁定与禁用插件执行 fail-closed 拦截，并识别 DSMatrix 预置席位插件。
   - `03-main-and-preload-pro-hooks.patch`：在 `apps/desktop/src/paths.ts` 暴露 `ProExtensionHooks`，挂载应用菜单过滤、`dsh-app://shell` 路由、单实例、IPC、无确认退出与 preload 扩展接口，并将 `apps/desktop/src/main.ts` 修改行数控制在预算内（`<= 190` 行，由 `scripts/upstream-check.mjs` 校验）。
   - `04-packaging-pro-overlay.patch`：在打包流程接入 `scripts/pro-builder-overlay.mjs` 与 `scripts/extend-primary-runtime.mjs`（macOS CUA Helper 由 `scripts/package-desktop.mjs` 调 `scripts/stage-macos-cua-helper.mjs` 预备）。
   - `05-windows-installer-polish.patch`：优化 Windows NSIS 安装向导编码、布局与重启提示条样式。
   - `06-subprocess-runner-electron-node-mode.patch`：在打包态 Electron Node 模式子进程与 `ptc-runtime-node` worker 中规范化启动逻辑。
   - `07-desktop-welcome-optional-account.patch`：允许未登录 DeepSeek 平台账号的用户跳过引导直接进入本地或企业工作台。
   - `08-linux-flock-fast-libc-detect.patch`：优化 Linux 下原生文件锁扩展加载时的 C 库识别路径，优先读取 `/proc/self/maps` 可执行段并在异常时回退诊断报告。

3. **独立编译的 Pro 扩展包（`src/pro/`）与端侧共享包**
   - `src/pro/` 通过 `esbuild` 编译为 `.build/pro-extension.mjs`、`.build/pro-preload.cjs`、`.build/pro-shell-preload.cjs` 与 `.build/pro-plugin-manager-guard.cjs`。
   - 禁止导入 `upstream/deepseek-harness` 或 `@deepseek-ai/*` 模块，纯 Node 层与浏览器层隔离由 `pnpm run check:architecture` 与 `scripts/upstream-check.mjs` 强制校验。
   - 核心模块分工：
     - `data-home.ts`、`client-settings.ts`、`tray-and-dock.ts`、`resources.ts`、`ipc-validation.ts`、`host-launch.ts`、`host-overlays.ts`、`host-output-redactor.ts`、`desktop-runner-bridge.ts`：管理默认数据目录（`~/.dsmatrix` 或 `DSMATRIX_HOME`，打包版与企业模式下忽略外部 `DSH_HOME` 覆盖）、托盘与 Dock 定制、IPC 校验、宿主机启动覆盖与输出脱敏，以及本机专职执行节点与急停锁存桥接。
     - `migration/` 与 `diagnostics/`：`web-to-desktop.ts`（幂等 `profiles/web -> profiles/desktop` 迁移）、`legacy-import.ts`（旧版 DSH Desktop Pro 导入），以及分档脱敏 `.zip` 诊断包导出（`desktop-diagnostics.ts`）。
     - `enterprise/`、`security/` 与 `packages/runtime-reconciler/`、`packages/security-policy/`：期望状态对账核心已抽离至 `@dsmatrix/runtime-reconciler`（由桌面、Runner 与云端工作区共用，`src/pro/enterprise/reconcile.ts` 仅作重导出），支持三态桌面操控策略 `cua.mode`（`disabled` / `approval` / `enabled`）、`denyCapabilities` 锁定、`DSH_DESKTOP_PLUGIN_POLICY` HMAC 签名缓存、全平台 fail-closed `secret-codec.ts` 及 `mac-folder-access.ts`。
     - `network/`、`agent-runtime/`、`bundled-market/`、`updater/`、`shell-pages/`：负责代理与 `NO_PROXY`、全四平台 Agent Python 运行时、DSH Market Pro 叠加、强制 HTTPS + SHA-256（含组织 Ed25519 签名同源内网 HTTP 更新）的 `dsmatrix-latest.json` 更新流、系统 CA 继承（`electron-net.ts` + `NODE_USE_SYSTEM_CA=1`）与应用内企业 CA 信任（`enterprise/tls-ca.ts`）及受控扩展壳页面。
     - Cordis 插件层：`src/workbench-plugin/`（企业工作台与桌面设置）、`packages/knowledge-plugin/`（企业知识库双端插件）与 `packages/enterprise-host-plugin/`（纯 Host 运行时管控插件）。

4. **单一扩展运行时（`primary-runtime`）**
   - 打包阶段通过 `scripts/extend-primary-runtime.mjs` 依据锁定的 `runtime-packs/agent/requirements.lock` 与 `runtime-packs/agent/pnpm-lock.yaml` 向全四平台单一 `primary-runtime` 注入办公依赖；Pro 产物（`pro-plugin-manager-guard.cjs`、`workbench-plugin`、`knowledge-plugin`、`enterprise-host-plugin`、`pro-overlay.patch.yml`、`bundled-plugins`、`pro-icons`、`NOTICE`）由 `scripts/pro-builder-overlay.mjs` 随安装包资源目录一并封装。
