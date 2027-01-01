# 0010：Agent 离线运行时包（Python + 办公库）

日期：2026-12-10
状态：已采纳

## 背景

客户端安装包原先只携带运行 `@deepseek-ai/dsh` 所需的 Node.js 与 pnpm，不包含 Python 解释器、办公文档处理 Python 包（`openpyxl`、`python-docx`、`python-pptx`、`pypdf`、`pdfplumber`、`reportlab`、`pandas`、`numpy`、`matplotlib`、`lxml`、`defusedxml`、`Pillow`）或办公 Node 库（`docx`、`pptxgenjs`、`sharp`、`pdf-lib`、`react`、`react-dom`、`react-icons`）。在内网或未安装开发环境的电脑上，Agent 执行 Python 脚本或办公 Skill 会直接失败（或触发 Windows Store `WindowsApps\python.exe` / macOS CLT `/usr/bin/python3` 占位符弹窗）。

## 决定

1. **主安装包内置运行时 zip，按需导入到数据目录**：Windows x64 与 macOS arm64 的客户端安装包在 `resources/agent-runtime/` 下原样携带对应平台的运行时 zip，不提前解压（macOS 上随应用身份整体封装，不逐个重签 Mach-O；Windows 更新只覆盖单个压缩包而不重写数千个小文件）。客户端启动、窗口呈现后在后台使用零依赖流式 ZIP 解析器（`src/pro/agent-runtime/index.ts`）解压导入到用户数据目录 `<clientHome>/runtimes/agent/`。
2. **企业模式默认强制内置，缺失时不回退**：企业模式下 `agentRuntime.python` 默认为 `'bundled'`，运行时未就绪时在 `<clientHome>/runtimes/agent-missing/` 放置报错入口，不静默回退到本机 Python；个人模式下默认 `'local-first'`，仅当本机无可用 Python 3.10+（或仅有系统占位符）时自动导入，且可在设置页切换或移除。
3. **Python 目录是唯一前置到 PATH 的例外**：为压制 Windows `WindowsApps` 与 macOS `/usr/bin/python3` 占位符并保证企业环境一致性，`ensureShims` 仍只将 `node`/`dsh`/`pnpm` 所在的 `bin` 目录**追加**到 PATH 末尾，而 `runtimes/agent/current`（及企业强制模式下的 `runtimes/agent-missing`）作为唯一例外**前置**到 PATH 头部。
4. **通过固定路径做到导入后不用重启**：子进程 PATH 指向固定符号链接/目录联接 `<clientHome>/runtimes/agent/current`。后台导入或版本升级先在临时目录完成解压与校验，再原子切换 `current`，Agent 下一条命令立即生效。
5. **发布密钥签名、入包前验签与启动完整性核对**：运行时包清单 `runtime.json` 使用独立的 Ed25519 发布密钥签名（`packages/protocol/src/signing.ts`），私钥保存在受保护的 GitHub Environment 中。导入前先验签（或匹配企业期望状态中固定的 `sha256`），导入后每次启动在后台重新校验清单签名与全量文件哈希，发现篡改立即停用 `current` 并自动修复。

## 后果

- Windows x64 与 macOS arm64 安装包体积增加约 100–130 MB，导入后用户数据目录占用约 250–270 MB。
- macOS x64（Intel）与 Linux x64 不随包附带离线 Python 运行时，继续使用本机 Python（企业可通过期望状态 `agentRuntime.packages` 按需分发自定义包）。
- 不包含 LibreOffice / Poppler，依赖 `soffice` 或 `pdftoppm` 的公式重算、缩略图渲染与格式转换仍需额外安装系统工具。

## 修订（2.0–2.3）

- **2.0 收敛至统一 `primary-runtime`**：原 `resources/agent-runtime/` 独立 zip + 后台解压至 `<clientHome>/runtimes/agent/` 方案已废弃（旧目录仅保留一键清理）；改为打包期由 `scripts/extend-primary-runtime.mjs` 原地扩展上游 `primary-runtime`（当前锁定 `Python 3.12.14` 与 `Node 24.22.3`）并覆盖全四平台（`win-x64`、`mac-arm64`、`mac-x64`、`linux-x64`）。
- **2.2–2.3 四平台自定义包与共存切换**：`agentRuntime.packages` 扩展至全部四平台（安全校验后解压至 `<clientHome>/runtimes/custom-agent/`）；企业模式默认 `bundled`，在组织配置 `local-first` 时支持端侧按需启用内置办公库共存；云端工作区与无头 Runner 容器内置独立 `/opt/dsmatrix-venv` 且额外包含 LibreOffice 与 Poppler。现行实现细则见 [agent-runtime-pack.md](../agent-runtime-pack.md)。
