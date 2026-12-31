# Agent 离线运行时（Python + 办公库）架构说明

- 状态：现行实现（对齐 `v2.2.0` / `PROTOCOL_VERSION = 13`）
- 关联文档：[ADR-0010](adr/0010-agent-runtime-pack.md)、[桌面客户端架构](desktop-client-architecture.zh.md)、[实机手工验收清单](agent-runtime-acceptance.md)

> **架构演进说明**：[ADR-0010](adr/0010-agent-runtime-pack.md) 早期采用主安装包内附独立运行时 `.zip` 并在首次启动后台解压至 `<clientHome>/runtimes/agent/` 的方案。随着桌面底座迁至 `upstream/deepseek-harness`，内置运行时已收敛为上游统一的 `primary-runtime` 并在打包阶段扩展办公依赖；企业自定义运行时包保留按需下载、SHA-256 校验与 `DSH_PRIMARY_RUNTIME` 覆盖链路。

---

## 1. 背景与目标

内网或未安装开发环境的终端机器上，Agent 执行 Python 脚本与办公 Skill（Word / Excel / PPT / PDF）常见以下阻断：

| 平台 | 常见问题 |
| --- | --- |
| Windows | 未安装 Python，或 `PATH` 上仅存在触发商店弹窗的 `WindowsApps\python.exe` 占位符 |
| macOS（未装 Xcode CLT） | `/usr/bin/python3` 为占位程序，执行即弹出命令行开发者工具安装框且内网无法联网 |
| macOS（已装 CLT） | 系统自带 Python 版本偏旧，缺少办公文档与数据分析第三方库 |
| 全平台内网环境 | 缺少 `python-docx`、`openpyxl`、`python-pptx`、`pdfplumber`、`reportlab`、`matplotlib`、`pandas`、`defusedxml` 等 Python 库，以及 `docx`、`pptxgenjs`、`pdf-lib`、`sharp` 等 Node 办公库 |

设计目标：

1. **开箱即用**：主安装包随上游 `primary-runtime` 提供统一 Python 3.12、Node.js 与办公依赖，无需管理员权限、不修改系统环境、不触发系统占位符弹窗。
2. **双模式策略清晰**：企业模式默认采用 `bundled` 策略保障环境一致性；个人模式支持 `local-first`（本机存在可用 Python 3.10+ 时优先本机，否则自动回落内置）与 `bundled` 两种选择。
3. **企业托管覆盖**：企业管理员可通过管理控制台上传四平台自定义运行时归档包，按场景包固定 SHA-256 下发至客户端覆盖内置运行时。

---

## 2. 构建期集成：单一扩展 `primary-runtime`

上游 `upstream/deepseek-harness` 构建链路（`prepare:primary-runtime`）已预置锁定的 Node.js、pnpm、Python 3.12 及基础 wheel。DSMatrix 在打包阶段调用 [scripts/extend-primary-runtime.mjs](../scripts/extend-primary-runtime.mjs) 对该目录执行原地扩展：

1. **Python 办公依赖注入**：依据 [runtime-packs/agent/requirements.in](../runtime-packs/agent/requirements.in) 编译锁定的 [runtime-packs/agent/requirements.lock](../runtime-packs/agent/requirements.lock)（全量带 `--hash`），通过 `uv pip install --require-hashes` 安装至 `primary-runtime/dependencies/python/`，覆盖 `defusedxml`、`lxml`、`python-docx`、`openpyxl`、`python-pptx`、`pypdf`、`pdfplumber`、`reportlab`、`Pillow`、`pandas`、`numpy`、`matplotlib`。
2. **体积裁剪与一致性校验**：删除 `numpy` 与 `pandas` 下的 `tests/` 目录并同步更新 `RECORD` 清单，随后执行 `python -I -B -m pip check` 校验依赖完整性。
3. **Node 办公库注入**：使用运行时自带的 Node 与 pnpm，依据 [runtime-packs/agent/package.json](../runtime-packs/agent/package.json) 与 [runtime-packs/agent/pnpm-lock.yaml](../runtime-packs/agent/pnpm-lock.yaml) 安装 `docx`、`pdf-lib`、`pptxgenjs`、`react`、`react-dom`、`react-icons`、`sharp` 至 `primary-runtime/dependencies/node/node_modules`。
4. **清单回写**：合并已安装的 Python 分发版本并回写 `primary-runtime/runtime.json`，随后打包进应用资源目录，由上游 `verifyDesktopRuntime` 与 macOS `mac.signIgnore` 规则统一保护。

---

## 3. 运行时解析、环境注入与模式切换

核心逻辑实现位于 [src/pro/agent-runtime/index.ts](../src/pro/agent-runtime/index.ts)：

### 3.1 有效运行时目录解析（`resolveEffectiveAgentRuntime`）

1. 按当前平台解析键 `currentRuntimePlatformKey()`，支持全部四平台：`win-x64`、`mac-arm64`、`mac-x64`、`linux-x64`。
2. 当企业策略 `agentRuntime.packages[platformKey]` 指定了自定义包且 `<clientHome>/runtimes/custom-agent/active.json` 记录的 `sha256` 与策略一致且目标目录存在 `runtime.json` 时，优先使用该自定义运行时目录；否则使用安装包内置的 `primary-runtime`。
3. 校验 `runtime.json` 与对应 Python 可执行文件（Windows 为 `dependencies/python/python.exe`，POSIX 为 `dependencies/python/bin/python3`）均存在，判定 `bundledReady`。

### 3.2 本机 Python 探测与占位符屏蔽（`detectLocalPython` / `detectLocalPythonAsync`）

- 排除内置运行时目录后遍历 `PATH`（Windows 同时兼容 `Path`/`PATH` 大小写并去除引号）。
- **Windows**：直接跳过 `WindowsApps` 目录与 0 字节商店重解析点占位符，返回 `placeholder` 而不触发执行。
- **macOS**：解析符号链接链，若指向 `/usr/bin/python3` 且 `/usr/bin/xcode-select -p` 失败（未安装 CLT），标记为 `placeholder` 而不调用 `/usr/bin/python3`。
- 探测可用解释器要求主版本 `>= 3.10`，并通过 `probeLocalOfficeCapabilities` 探测 `docx`、`openpyxl`、`pptx`、`pdfplumber`、`pandas` 五项办公库能力。

### 3.3 子进程环境与 Cordis 覆盖层（`buildAgentRuntimeLaunchEnv` / `syncAgentRuntimeOverlayPatch`）

| 生效模式 | `PATH` 与环境变量处理 | Cordis Overlay（`<clientHome>/desktop-agent-runtime.patch.yml`） |
| --- | --- | --- |
| `bundled`（企业默认或强制内置 / 自定义） | 将运行时 Python 目录前置到 `PATH` 头部，注入 `PYTHONNOUSERSITE=1`、`PYTHONDONTWRITEBYTECODE=1`、`PYTHONUTF8=1`、`MPLBACKEND=Agg`，并在宿主进程注入 `DSH_PRIMARY_RUNTIME` | 删除该覆盖文件，保持内置 `workspace-dependencies` 与 `skill-office` 默认配置 |
| `local`（`local-first` 命中本机 Python 3.10+ 且内置含办公库） | 从 `PATH` 移除内置 Python 目录，保留本机终端开发环境 | 删除该覆盖文件，保留 `workspace-dependencies` 与 `skill-office` 使用内置离线 Python 3.12 及全量办公/数据分析库；企业 `local-first` 下允许员工在本机按需切换为「内置优先」 |
| `local`（`local-first` 命中本机 Python 3.10+ 且无内置办公库） | 从 `PATH` 移除内置 Python 目录，交由本机 Python 执行 | 原子写入覆盖文件：禁用 `workspace-dependencies`，并将 `skill-office` 配置为 `pythonEnvironment: 'user'` |
| `missing`（无可用 Python） | 保持原 `PATH` | 同无内置办公库的 `local`，并在设置页与状态上报中标记缺失 |

---

## 4. 企业自定义运行时包托管与安全校验

### 4.1 协议与服务端托管

- **协议支持**：`DesiredState.agentRuntime`（`packages/protocol/src/desired-state.ts`）包含 `python: 'bundled' | 'local-first'` 与按平台索引的 `packages`。自 `PROTOCOL_VERSION = 13`（`v2.2.0`）起，`AGENT_RUNTIME_PLATFORMS` 覆盖 `win-x64`、`mac-arm64`、`mac-x64`、`linux-x64` 四平台；向 `protocol <= 12` 的旧版客户端下发时，服务端 [apps/server/src/compose.ts](../apps/server/src/compose.ts) 通过 `ComposeCapabilities.extendedRuntimePlatforms` 自动裁剪 `mac-x64` 与 `linux-x64`。
- **服务端接口**：管理员在控制台「设备与分发 → 客户端与运行时」通过 `/admin/api/runtime-packs` 上传归档包，客户端经 `/v1/runtime-packs/:sha256/:filename` 拉取。

### 4.2 客户端安装与防逃逸校验（`installEnterpriseCustomRuntime`）

1. **参数与体积边界**：校验版本号格式、64 位十六进制 SHA-256 及目标目录位于 `<clientHome>/runtimes/custom-agent/` 内；流式下载同时计算 SHA-256 并强制单包体积上限 `2 GiB`，哈希不匹配直接拒绝并清理临时归档。
2. **解压前元数据审查**：根据 URL 类型分别调用 `inspectZipArchiveMetadata`（ZIP）或 `inspectTarGzArchiveMetadata`（`.tar.gz`），经 `assertSafeArchiveMetadata` 拦截路径穿越（`..`、绝对路径、驱动器前缀）、超限条目数及越界符号链接。
3. **解压后目录树复核与原子激活**：解压至独立 `.staging-*` 目录，执行 `assertSafeExtractedTreeAsync` 复核真实路径与符号链接边界，验证存在 `runtime.json` 后原子移入 `<version>-<sha12>` 并更新 `active.json`。

### 4.3 终端状态上报与旧目录清理

- **状态上报（`buildDeviceAgentRuntimeReport`）**：向服务端上报 `pythonKind`（`bundled` / `local` / `placeholder` / `missing`）、`pythonVersion`、`installedVersion`、`bundledVersion`、`mode`、`trust`（企业自定义包为 `org-pinned`，内置四平台有效包为 `official-signed`）、`integrity`（`ok` / `none`）与 `officeLibraries`（`ready` / `partial` / `unavailable` / `unknown`），并在管理控制台「终端与工作区 → 设备」列表与详情抽屉中呈现运行时策略与办公库状态。
- **旧版残留清理**：`inspectLegacyAgentRuntime` 与 `cleanupLegacyAgentRuntime` 检测早期版本遗留的 `<clientHome>/runtimes/agent/` 目录，在设置页提供一键清理释放磁盘空间。

---

## 5. 已知边界与维护约束

1. **外部文档转换工具**：运行时不包含 LibreOffice（`soffice`）与 Poppler（`pdftoppm`），依赖此类外部二进制的公式重算或页面转图能力需宿主机另行安装。
2. **沙箱只读限制**：在默认 `workspace-write` 沙箱模式下，运行时目录可读可执行但不可写入；Agent 命令无法向内置 `site-packages` 执行 `pip install`，`matplotlib` 首次绘图会在系统临时目录建立字体缓存。
3. **依赖升级流程**：更新 Python 或 Node 办公库时，修改 `runtime-packs/agent/requirements.in` 或 `package.json`，重新生成 `requirements.lock`（带 `--generate-hashes`）与 `pnpm-lock.yaml`，并执行 `pnpm run check:pro` 与打包冒烟验证。
