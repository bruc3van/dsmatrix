# 桌面客户端架构

[English](desktop-client-architecture.md)

## 概述

`dsmatrix` 基于官方 `upstream/deepseek-harness` 桌面应用（`apps/desktop`）与宿主进程（`apps/desktop-host`）构建，不再自建独立 Electron 外壳或 `dsh web` 反向代理层。企业管控、macOS 钥匙串与文件夹权限加固、独立数据目录、`profiles/web -> profiles/desktop` 迁移、Agent Python 运行时、内置插件市场、应用内更新器以及托盘/Dock 控制均位于解耦的扩展层（`src/pro/` 与 `src/workbench-plugin/`），并通过七份受审计的最小补丁（`upstream-patches/`）接入官方外壳。

客户端与管理服务端、模型网关和 MCP 代理的关系见[内网架构与请求路径](enterprise.zh.md#内网架构与请求路径)。下图展示桌面客户端内部的扩展结构。

```mermaid
flowchart LR
  U["upstream/deepseek-harness (apps/desktop + apps/desktop-host)"] -->|"7 份最小化 upstream-patches/"| H["运行时 Pro 钩子 (.build/pro-extension.mjs)"]
  H --> P["src/pro/（esbuild 独立编译，零 @deepseek-ai/* 静态导入）"]
  P --> E["企业状态对账与启动策略 (profiles/desktop + CUA 策略管控)"]
  P --> M["profiles/web -> profiles/desktop 幂等迁移"]
  P --> W["src/workbench-plugin/（企业工作台 + 桌面设置）"]
  R["upstream primary-runtime"] -->|"scripts/extend-primary-runtime.mjs"| E
```

## 架构层次与边界

1. **上游子模块底座（`upstream/deepseek-harness`）**
   - `apps/desktop`：负责 Electron 窗口生命周期、原生渲染与帧转发、`desktop-host` 子进程监护、本地 `profiles/desktop` 初始化与跨平台安装包构建。
   - `apps/desktop-host`：负责通过受控 IPC/stdio 拉起 Cordis 插件容器并加载官方 Web UI。

2. **最小化补丁层（`upstream-patches/`）**
   - `01-desktop-host-pro-hooks.patch`：为 `desktop-host` 增加绝对路径校验的 `--patch-file` 叠加入口，并从子进程继承环境中清理 `ELECTRON_RUN_AS_NODE`。
   - `02-plugin-manager-and-recovery-enterprise-guard.patch`：在 `plugin-manager` 与恢复流中读取带会话 HMAC 校验的 `DSH_DESKTOP_PLUGIN_POLICY` 缓存，对企业锁定与禁用插件进行 fail-closed 拦截。
   - `03-main-and-preload-pro-hooks.patch`：在 `apps/desktop/src/paths.ts` 暴露 `ProExtensionHooks`，挂载单实例、IPC、无确认退出与 preload 扩展接口，并将 `apps/desktop/src/main.ts` 修改行数控制在预算内（由 `scripts/upstream-check.mjs` 自动校验）。
   - `04-packaging-pro-overlay.patch`：在打包流程接入 `scripts/pro-builder-overlay.mjs`、`scripts/extend-primary-runtime.mjs` 与 `scripts/stage-macos-cua-helper.mjs`。
   - `05-windows-installer-polish.patch`：优化 Windows 安装向导样式与本地化文案接入。
   - `06-subprocess-runner-electron-node-mode.patch`：在 Electron Node 模式子进程拉起自身可执行文件时规范化路径并保持 `ELECTRON_RUN_AS_NODE` 语义。
   - `07-desktop-welcome-optional-account.patch`：允许未登录 DeepSeek 平台账号的用户跳过引导直接进入本地或企业工作台。

3. **独立编译的 Pro 扩展包（`src/pro/`）**
   - 通过 `esbuild` 编译为 `.build/pro-extension.mjs`、`.build/pro-preload.cjs`、`.build/pro-shell-preload.cjs` 与 `.build/pro-plugin-manager-guard.cjs`。
   - 禁止导入 `upstream/deepseek-harness` 或 `@deepseek-ai/*` 模块（由 `scripts/upstream-check.mjs` 强制扫描）。
   - 核心模块分工：
     - `data-home.ts`、`client-settings.ts`、`tray-and-dock.ts`、`resources.ts`、`ipc-validation.ts`：管理默认数据目录（`~/.dsmatrix` 或 `DSMATRIX_HOME`，通过 `resolveEffectiveDshHome` 在打包版本与企业模式下忽略外部 `DSH_HOME` 覆盖，固定收口至 `<DSMATRIX_HOME>/dsh` 或 `<DSMATRIX_HOME>/enterprise/dsh`）、托盘开关、Dock/菜单定制、IPC 来源与载荷校验及历史旧运行时残留清理。
     - `migration/`：`web-to-desktop.ts`（写入 `.dsmatrix-migrated-from-web.json` 标记的一次性幂等 `profiles/web -> profiles/desktop` 迁移）与 `legacy-import.ts`（从旧版 DSH Desktop Pro 显式手动导入个人数据）。
     - `enterprise/` 与 `security/`：面向 `profiles/desktop` 的文件/服务端/SSO 企业期望状态对账，`LOCKED_PATCH_IDS` 支持可选 `cua.disabled` 策略（`ui-cua` / `cua-runtime`），生成 HMAC 签名的 `DSH_DESKTOP_PLUGIN_POLICY` 缓存，并提供全平台默认 fail-closed 的 `secret-codec.ts`（`mac-keychain.ts` / `safeStorage`）与 `mac-folder-access.ts`。
     - `network/`、`agent-runtime/`、`bundled-market/`、`updater/`、`shell-pages/`：负责企业代理与 `NO_PROXY` 注入、Agent Python 运行时装配、DSH Market Pro 叠加、强制 HTTPS + SHA-256 校验（以及支持组织 Ed25519 签名清单的已登记同源内网 HTTP 更新）的 `dsmatrix-latest.json` 更新流、全链路系统 CA 继承（`net.fetch` + `NODE_USE_SYSTEM_CA=1`）与应用内企业 CA 信任（`enterprise/tls-ca.ts`）及受控扩展壳页面。

4. **单一扩展运行时（`primary-runtime`）**
   - 打包阶段通过 `scripts/extend-primary-runtime.mjs` 依据锁定的 `runtime-packs/agent/requirements.lock` 与 `runtime-packs/agent/pnpm-lock.yaml` 向单一 `primary-runtime` 注入办公依赖；Pro 产物（`pro-plugin-manager-guard.cjs`、`workbench-plugin`、`knowledge-plugin`、`pro-overlay.patch.yml`、`bundled-plugins`）由 `scripts/pro-builder-overlay.mjs` 随安装包资源目录一并封装。
