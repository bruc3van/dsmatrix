# DSMatrix 桌面打包与执行面容器构建性能优化实施方案

- 日期：2026-12-31
- 状态：已按代码核验修订，4 批次主方案（B1–B3、A1–A4、C1–C2 与 CI 桌面打包分层）已全部实现并完成盲审修复与本地验证，待推送后复核远端 CI 实测
- 基线版本：`v2.3.0-rc.13` / `console-v2.3.0-rc.13`（提交 `54505f3`，上游子模块 `dsh-v0.4.0-rc.2` / `29eacede0b`；本方案保持 `PROTOCOL_VERSION = 20` 与 `Migration 46` 不变，无运行期产品功能、接口契约与数据结构变更）
- 关联文档：[桌面扩展架构](desktop-client-architecture.zh.md)、[开发与构建指南](development.zh.md)、[Agent 运行时扩展包](agent-runtime-pack.md)、[核心编码规范](core-guidelines.md)、[防御性编程模式](defensive-patterns.md)、[ADR-0010](adr/0010-agent-runtime-pack.md)

---

## 一、背景、基线实测与瓶颈诊断

### 1.1 桌面端发布实测基线（`v2.3.0-rc.13`，Run `52919438062`）

`v2.3.0-rc.13` 四平台桌面发布总耗时约 40 分钟（前置 `Validate` 223s + 并行四平台构建 + `Publish` 29s），端到端长尾集中在 `macOS Intel`：

| 平台 | 作业总耗时 | `Package application` | `run-gates` 耗时 | 关键内部阶段实测 |
|---|---:|---:|---:|---|
| `macOS Intel`（`macos-26-intel`） | 2201s（36.7m） | 1725s（28.8m） | 888.5s（14.8m） | `host compiler` 255s、`client compiler` 297s、`host aggregate check` 433s、`client aggregate check` 210s、`cua-animations` 175s、`DMG (ULMO)` 175s |
| `macOS Apple Silicon`（`macos-26`） | 1320s（22.0m） | 1066s（17.8m） | 624.2s（10.4m） | `host compiler` 117s、`client compiler` 200s、`Web build` 完成后仍多等 193s 才完成两个 `aggregate check`、`DMG (ULMO)` 147s |
| `Windows x64`（`windows-latest`） | 1204s（20.1m） | 939s（15.7m） | 408.9s（6.8m） | `host compiler` 109s、`client compiler` 143s、`cua-animations` 56s、`aggregate check` 尾耗时 65s |
| `Linux x64`（`ubuntu-24.04`） | 702s（11.7m） | 565s（9.4m） | 194.3s（3.2m） | `host compiler` 56s、`client compiler` 66s、`aggregate check` 尾耗时 40s |

核心根因：

1. **四平台重复执行上游聚合类型检查**：`upstream/deepseek-harness/apps/desktop/scripts/package-target.ts` 在每次打包时调用 `pnpm run build --profile local`（对应 `scripts/build.ts` 的 `scope: 'complete'`），在全部 4 台打包机上重复运行 `host aggregate check` 与 `client aggregate check`。两项检查仅执行 TypeScript 类型校验且不生成打包产物，并在 3–4 核 runner 上与 `client compiler` / `Client bundle` 竞争 CPU。
2. **全链路固定使用 JS 版 `typescript6`**：`.github/workflows/release.yml` 与 `scripts/package-desktop.mjs` 将 `DSH_TYPESCRIPT_COMPILER` 固定为 `typescript6`（原因记录为 `v2.0.4` 期间 `typescript7` beta 曾在 Linux `client aggregate check` 挂起）。上游 `dsh-v0.4.0-rc.2` 已升级至稳定版 `typescript@7.1.2` 与 `tsrs@7.1.0`，其架构笔记明确指出内存瓶颈仅存在于标准 runner 上执行 `host aggregate check` 的场景，纯产物编译阶段（`--scope artifacts`）可直接受益于原生编译器加速。
3. **打包附属低效环节叠加**：`scripts/extend-primary-runtime.mjs` 未复用桌面缓存目录中的 `pnpm-store`，每次均从公网冷拉 `sharp`/`docx`/`pptxgenjs`/`pdf-lib`/`react-icons`；macOS 预发布版（`-rc`）沿用 LZMA `ULMO` 压缩，耗时达 147–175s；macOS/Windows 的 `cua-animations` 在 `build.ts` 与 `prepare-dsh.ts` 两个阶段各从零编译一次。

### 1.2 执行面容器镜像实测基线（`console-v2.3.0-rc.13`，Run `52919438231`）

`console-v2.3.0-rc.13` 中 `server`（97s/121s）、`im-gateway`（149s/62s）、`browser-pool`（322s/120s）耗时可控，主要瓶颈集中在 `web`（1024s/951s）、`runner`（1045s/957s）、`virtual-desktop`（1130s/928s）共 6 路构建。以 `web (amd64)`（1024s）为例：

| 阶段 | 实测耗时 | 诊断结果 |
|---|---:|---|
| `upstream-builder` 全量编译 | 317.5s（5.3m） | `COPY .git/modules/upstream/deepseek-harness` 引入 `actions/checkout` 每次新写的 `index`/`FETCH_HEAD`/`logs`/`config`，导致 6 路缓存每次均失效 |
| `exporting layers` + `--load` 导入本地 Docker | 171.1s（2.9m） | `/repo/upstream/deepseek-harness` 整目录打入单层（压缩后 **895.8 MB**），导出与导入本地 Docker 耗时极高 |
| `exporting cache to registry`（`mode=max`） | 151.3s（2.5m） | 全量导出并推送所有中间构建阶段（包含失效的 `upstream-builder`） |
| `docker push` 上传至 GHCR | 139s（2.3m） | 仅上传 895.8 MB 上游单层即占 93s |

本地目录体积实测进一步定位了 895.8 MB 上游单层的真实构成：

| 路径/类别 | 本地未压缩体积 | 说明 |
|---|---:|---|
| `upstream/deepseek-harness/node_modules/.pnpm` | **2777.44 MB** | 包含容器运行期无需使用的巨型开发与桌面依赖：`electron@44.11.5`（368.93 MB）、`@openai/codex`（377.39 MB）、`@anthropic-ai/claude-agent-sdk`（208.61 MB）、`mermaid` 系列（105.79 MB）、`chrome-devtools-frontend`（68.90 MB）、`typescript6/7`/`tsrs`/`@rolldown/binding`（~135 MB）、`lucide-static`（44.57 MB）、`electron-winstaller`（28.61 MB）及 `oxlint`/`vitest`/`playwright` 等 |
| `packages/` 中 `*.map`、`tests/`、`*.tsbuildinfo`、`*.d.ts` | 180.74 MB | 构建与测试辅助文件（压缩后约 45–60 MB） |
| `apps/desktop`、`website`、`benchmarks` | 11.92 MB | 占比极小，单独清理收益有限 |

此外，现存 `release-console.yml` 与 `ci.yml` 虽然已为 `runner` 和 `virtual-desktop` 配置 `--cache-from ...:web-$ARCH`，但 `deploy/Dockerfile.runner` 在 `agent-node-builder` 缺少 `/opt/dsmatrix-pnpm`、在 `upstream-builder` 缺少 `build:web`，导致指令哈希与 `Dockerfile.web` 不一致，缓存实际无法跨镜像复用。

### 1.3 工程红线与约束条件

本方案全部设计严格遵守以下五项约束：

1. **运行期功能与安全管控零退化**：不削弱端侧凭据保护、插件策略 HMAC 守卫（补丁 `02`）、Electron 沙箱预加载校验（`verifySandboxedPreloadBundle`）、`virtual-desktop` 的 `cua-driver-mcp` 能力及四平台启动冒烟校验（`smoke-upstream-desktop`）。
2. **源码自包含与本地可复现**：本地执行 `docker build -f deploy/Dockerfile.{web,runner,virtual-desktop} .`、`docker compose --profile runner up --build` 与 `scripts/smoke-execution-docker.mjs` 均须开箱即用，不依赖 CI 宿主机预处理，也不强依赖外部预发布基础镜像。
3. **上游只读子模块与补丁预算红线**：遵循 `AGENTS.md` 第 1 节 `readonly-submodule-no-upstream-pr` 原则。当前 `upstream-patches/patch-manifest.json` 预算使用情况如下：`04-packaging-pro-overlay.patch` 为 **65/65**（剩余 0 行）、`06` 为 46/46、`07` 为 79/79。第二阶段对 `04` 补丁的改动通过精简既有冗余代码在原 65 行预算内消化，不扩大 `patch-manifest.json` 限额；`scripts/build.ts` 不在当前 `allowedTargets` 中，列为第三阶段可选演进。
4. **缓存键单一真源与无锁死**：任何构建缓存的指纹计算脚本与 GitHub Actions `actions/cache` key 必须保持完全同源并纳入编译器版本，避免发生“命中旧缓存 -> 内部 stamp 校验失败删档冷编译 -> 同 key 无法回写”的永久缓存失效循环。
5. **GitHub Actions 10 GB 仓库缓存配额纪律**：禁止为小幅收益缓存 500–800 MB 级解压运行时目录，防止挤出 `pnpm` store、`electron-builder` 与 `upstream-host-cache`。

---

## 二、盲审裁决与方案筛选

### 2.1 全量候选项裁决表

| 编号 | 优化项 | 裁决 | 落地阶段 | 真实预期收益 | 关键前置条件与约束 |
|---|---|---|---|---|---|
| **A1** | 执行面镜像移除 `.git` 缓存失效并改为容器内定点打补丁 | 采纳（已修正） | 第一阶段（批次 2） | 上游未变时单路镜像由 16–19m 降至 3–5m | 保留容器内自包含打补丁；`.dockerignore` 统一使用 `**/.git` 排除；`upstream-apply.mjs --no-git --only=01,02,06` 归一化 CRLF 后先以 `git apply --reverse --check -` 判重幂等跳过，未应用再执行 `git apply` + 反向校验 + 版本契约核对；同步补入 `detect-ci-scope.mjs` |
| **A2** | 执行面 3 份 Dockerfile 切换 `typescript7`（`7.1.2`） | 采纳（盲审新增） | 第一阶段（批次 2） | 容器冷编 `upstream-builder` 由 5.3m 降至 1–1.5m | 3 份 Dockerfile 均不跑 `host aggregate check`，无标准 runner OOM 风险 |
| **A3** | 三执行面镜像公共重 stage 字节统一 + BuildKit 共享缓存预热 | 采纳（已修正） | 第一阶段（批次 2） | 上游冷编总算力减约 60% | 不改写为外部 `FROM` 基础镜像；拆出薄 stage `agent-pnpm-builder` 与 `upstream-web-builder`；仅 `{runner, web, virtual-desktop}` 依赖 `cache-exec-base`，`{browser-pool, im-gateway}` 保持直接依赖 `validate` 并行构建；同步维持 `scripts/check-ci-tooling.mjs` 静态门禁 |
| **A4** | 执行面镜像 `/repo/upstream/deepseek-harness` 生产闭包瘦身 | 采纳（已修正） | 第一阶段（批次 3） | 上游单层由 895.8 MB 压缩减约 500–650+ MB，导出/推送/拉取同步加速 | 采用工作区包 ↔ `node_modules/.pnpm` 联合不动点可达性裁剪（保留 396/399 个 workspace 包，`runner` / `web` 实测分别裁掉 82/79 个非运行期 workspace 包（共 478 个）与 1180/1508 个 `.pnpm` 条目，避免根级 `pnpm prune --prod` 遗留 ~630 MB 非 CLI workspace `dependencies`）；显式保留 `@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp` 完整依赖闭包及运行期静态/原生资源；补强 `smoke-execution-docker.mjs` |
| **B1** | `extend-primary-runtime.mjs` 复用桌面缓存 `pnpm-store` | 采纳（盲审新增） | 第一阶段（批次 1） | 消除桌面打包期间公网重复拉取 Office Node 依赖，省 15–40s | 零上游补丁；读取 `DSH_DESKTOP_PACKAGE_CACHE_DIR` 透传 `--config.store-dir` 与 `--config.package-import-method=copy` |
| **B2** | 预发布版（`-rc`）macOS DMG 采用 `UDZO` + 覆盖开关 | 采纳（附约束） | 第一阶段（批次 1） | `macOS Intel` 减 1.5–2.5m、`macOS arm64` 减 0.5–1m | 改 `scripts/pro-builder-overlay.mjs` 并于 `release.yml` 暴露 `workflow_dispatch` `dmg_format` 输入透传 `DSH_DMG_FORMAT`；在正式版发布前的候选 RC 验证一次 `ULMO` |
| **B3** | 精准收窄 `upstream-host-cache` 补丁指纹 | 采纳（缩窄范围） | 第一阶段（批次 1） | 仅修改 `04`/`05` 时免 2–4m 上游 Host 冷编 | 仅排除 `04` 与 `05`（保留 `01`/`02`/`03`/`06`/`07`）；抽取 `resolveUpstreamHostCompiler()` 同源解析；升级 `schema: 4`（含编译器名）与全部 5 处排除式 workflow key，并在 `scripts/checks/ci-tooling/build-optimization.mjs` 校验一致性 |
| **C1** | 桌面打包启用 `--scope artifacts` + `validate` 补跑上游 `host-check` + Linux `packConcurrency=4` + CI 桌面打包分层 | 采纳（已修正） | 第二阶段（批次 4a） | `macOS Intel` 减 4–6m、`macOS arm64` 减 3–4.5m、Win/Linux 减 2–3.5m，同时消除日常 `push main` 的 macOS/Windows 排队与消耗（解锁 C2） | 精简 `04` 补丁中 `package-target.ts:579-595` 为 `spawnSync` 回收 7 行后接入 `--scope artifacts` 与 Linux `packConcurrency ?? 4`，实测精确 `65/65` 行；必传 `--profile local\|official --stage-dsh-docs`；`validate`/`contracts` 用 `typescript6` 补跑 `tsc-compat -p tsconfig.host.json`；`ci.yml` 日常 `push main` 仅跑 `package-linux`，`package-macos`/`package-windows` 改为按平台专属文件、子模块升级、`workflow_dispatch` 或 PR `ci:package-all` 标签按需触发 |
| **C2** | 桌面打包与 `prepare-upstream-host` 切换 `typescript7`（`7.1.2`） | 采纳（强依赖 C1） | 第二阶段（批次 4b） | 桌面冷编再减 6–10m（`macOS Intel` 收益最大） | 强前置 C1；`validate` 的 `host-check` 固定保留 `typescript6` 防 OOM；四平台先在 CI 实测内存峰值与产物一致性 |
| **D1** | 消除 `cua-animations` 在 macOS/Windows 打包的双重编译 | 可选（待上游/确认） | 第三阶段 | `macOS Intel` 再减约 2.5–3m、Win/macOS arm64 减约 0.7–1m | `scripts/build.ts` 不在当前 `patch-manifest.json` 范围；优先跟进上游增加 `DSH_SKIP_CUA_ANIMATOR_BUILD=1`，必要时经确认后再做最小补丁 |
| **R1** | 原 3A：Ubuntu 跨平台预构建缓存上游 JS/TS 产物 | 否决 | — | 落地 C1+C2 后墙钟净收益仅 0–1m | 存在 `Desktop bundle` 静默打包过期内联 `pro-preload.cjs`、`.dsh-build/client-build-environment.json` 跨 OS 换行校验失败、漏编 `build:native-system` 与跨作业串行等待问题 |
| **R2** | 原 3B：按平台缓存 `.tsbuildinfo` + `lib/` + `dist/` | 暂缓 | — | 落地 C1+C2 后净收益不足 1m | 缓存 250+ MB 归档且需强绑定编译器版本与 `pro-preload.cjs` 哈希，挤压 10 GB 配额；待第二阶段实测后再评估 |
| **R3** | 原 5a：macOS/Linux 并行 `pack()` 与 `prepareRuntime()` | 暂缓 | — | 仅减 15–30s | 占用 `04` 补丁预算并破坏上游单测 `package-target-stages.spec.ts:309` 断言，性价比偏低 |
| **R4** | 原 5b：缓存扩展后的整目录 `primary-runtime` | 否决（改做 B1） | — | 净收益约 0 或为负 | `prepare-runtime.ts:55` 启动即清空目标目录；缓存键缺 5 项输入；易破坏 POSIX 相对 symlink 强校验与 `uv` shebang；4 平台共占 2–3 GB 缓存配额 |

---

## 三、分阶段详细实施设计

### 3.0 四批次渐进落地节奏

为隔离容器缓存重构、运行期依赖裁剪、桌面跳过聚合检查与编译器切换四类独立风险面，将两个阶段拆分为 4 个独立可验证、可单批回滚的交付批次：

| 批次 | 包含工作流 | 交付目标 | 独立验收与回滚边界 |
|---|---|---|---|
| **批次 1** | `B1` + `B2` + `B3` | 桌面低风险提速与 `schema: 4` 编译器隔离缓存键升级 | 零上游补丁、无容器改动；通过 `lint:own`、`check:ci:static`、`check:pro` 与 5 处 workflow 缓存键静态校验 |
| **批次 2** | `A1` + `A2` + `A3` | 执行面消除 `.git` 缓存失效、切换 TS7 并对齐公共 stage 及缓存预热 | 不删除容器内运行期文件，无缺包风险；本地已打补丁工作树 `docker build` 与连续两次 CI `execution-docker` 验证缓存 100% 命中 |
| **批次 3** | `A4` | 执行面 `/repo/upstream/deepseek-harness` 生产闭包瘦身与冒烟加固 | 独立对比镜像单层压缩体积（目标 `<= 350 MB`）与 `dsh web` / 内置插件 / `cua-driver-mcp` 实测冒烟；异常时可单独回退 |
| **批次 4** | `C1` → 实测 → `C2` | 桌面打包 `--scope artifacts`（4a）与四平台切换 `typescript7`（4b）；`D1` 挂起待实测后评估 | 4a 全平台冒烟与 `host-check` 通过后再切 4b；对比四平台构建耗时、内存峰值与更新清单 |

### 3.1 第一阶段：零上游补丁优化（执行面镜像重构 + 桌面端零风险提速）

本阶段不修改 `upstream-patches/*.patch` 与 `upstream-patches/patch-manifest.json`，改动全部位于本仓脚本、Dockerfile、`.dockerignore` 与工作流配置。

#### 工作流 A1：执行面镜像消除 `.git` 缓存失效并实现容器内自包含定点打补丁

- **改动文件**：
  - `scripts/upstream-apply.mjs`
  - `deploy/Dockerfile.web`、`deploy/Dockerfile.runner`、`deploy/Dockerfile.virtual-desktop`
  - `deploy/Dockerfile.web.dockerignore`、`deploy/Dockerfile.runner.dockerignore`、`deploy/Dockerfile.virtual-desktop.dockerignore`
  - `scripts/detect-ci-scope.mjs`
- **实施细节**：
  1. **彻底移除构建上下文中的 `.git` 状态**：在三份执行面 `.dockerignore` 中移除 `!.git/modules/upstream/deepseek-harness/**` 放行规则，统一改为 `**/.git` 排除根目录 `.git` 与 `upstream/deepseek-harness/.git`（消除指向不存在父目录的悬空 `gitdir` 指针文件）。
  2. **扩展 `scripts/upstream-apply.mjs` 支持无 `.git` 容器模式（含本地已打补丁幂等处理）**：新增 `--no-git` 与 `--only=<prefixes>`（如 `--only=01,02,06`）参数：
     - 校验 `upstream/deepseek-harness/package.json` 的 `version` 与 `upstream-patches/desktop-ipc-contract.json` 中 `tag`（去掉 `dsh-v` 前缀）严格一致；若不匹配则 fail-closed 报错退出。
     - 按白名单筛选并按文件名排序读取指定补丁（容器运行期必需集合为 `01-desktop-host-pro-hooks.patch`、`02-plugin-manager-and-recovery-enterprise-guard.patch`、`06-subprocess-runner-electron-node-mode.patch`；三者与桌面补丁 `03`/`04`/`05`/`07` 修改的文件完全不相交），执行 `\r\n -> \n` 归一化。
     - 在 `upstream/deepseek-harness` 目录下对每份补丁先执行 `git apply --reverse --check -`：若反向校验已通过，说明本地工作树已预先应用该补丁，幂等跳过并记录日志（确保开发者在运行过 `upstream:apply` 或 `check:ci` 的本地工作区直接执行 `docker build` 不会报错）；若尚未应用，则依次执行 `git apply --check -`、`git apply -` 及 `git apply --reverse --check -` 验证补丁完整、可逆地落盘，替代容器内依赖 `git rev-parse HEAD` 的 `upstream-check.mjs`。
     - 额外校验所有目标补丁均处于已应用状态（防止传参错误导致静默跳过补丁 `02` 的企业 HMAC 守卫）。
  3. **更新三份执行面 Dockerfile 的 `upstream-builder` 阶段与 CI 范围路由**：
     - 删除 `COPY .git/modules/upstream/deepseek-harness .git/modules/upstream/deepseek-harness`。
     - 将 `COPY upstream-patches upstream-patches` 替换为精准拷贝运行期必需文件：
       ```dockerfile
       COPY upstream-patches/desktop-ipc-contract.json \
            upstream-patches/01-desktop-host-pro-hooks.patch \
            upstream-patches/02-plugin-manager-and-recovery-enterprise-guard.patch \
            upstream-patches/06-subprocess-runner-electron-node-mode.patch \
            upstream-patches/
       COPY scripts/upstream-apply.mjs scripts/
       ```
     - 将补丁执行步骤调整为 `node scripts/upstream-apply.mjs --no-git --only=01,02,06`。
     - 将 `scripts/upstream-apply.mjs` 与新增的 `scripts/prune-upstream-container-tree.mjs` 加入 `scripts/detect-ci-scope.mjs` 的 `EXECUTION_DOCKER_TRIGGER_FILES`。
     - 效果：修改纯桌面补丁 `03`/`04`/`05`/`07` 或任意本仓业务代码时，`upstream-builder` 保持 100% 缓存命中；同时本地 `docker build` 与 `docker compose --profile runner up --build` 完全保持单命令自包含与安全守卫完整性。

#### 工作流 A2：执行面 3 份 Dockerfile 切换 `DSH_TYPESCRIPT_COMPILER=typescript7`

- **改动文件**：`deploy/Dockerfile.web`、`deploy/Dockerfile.runner`、`deploy/Dockerfile.virtual-desktop`
- **实施细节**：
  - 将三份 Dockerfile 中 `upstream-builder` 阶段的 `ENV ... DSH_TYPESCRIPT_COMPILER=typescript6` 更新为 `DSH_TYPESCRIPT_COMPILER=typescript7`（支持 `ARG DSH_TYPESCRIPT_COMPILER=typescript7` 以便紧急回退）。
  - 三份 Dockerfile 仅运行 `compile-referenced-projects.ts host-libraries`、`bundle`、`build:lib:client`、`build:web` 与 `native/system`，均不运行 `host aggregate check`，避开了标准 runner 内存峰值瓶颈。

#### 工作流 A3：三执行面镜像公共重 stage 字节统一与 BuildKit 共享缓存预热

- **改动文件**：
  - `deploy/Dockerfile.web`、`deploy/Dockerfile.runner`、`deploy/Dockerfile.virtual-desktop`
  - `.github/workflows/release-console.yml`、`.github/workflows/ci.yml`
  - `scripts/check-ci-tooling.mjs`
- **实施细节**：
  1. **对齐三份 Dockerfile 的公共重 stage（保持单命令源码自包含，不引入外部强依赖 `FROM`）**：
     - 保持 `agent-python-builder`、`agent-node-builder`、`upstream-builder`、`pro-builder` 四个既有阶段名，使 `scripts/check-ci-tooling.mjs` 的架构断言继续成立。
     - 将 `web` 与 `virtual-desktop` 专有的独立 `/opt/dsmatrix-pnpm` 安装从 `agent-node-builder` 拆为紧随其后的独立薄 stage `agent-pnpm-builder`（约 3 秒），同步更新 `scripts/check-ci-tooling.mjs:1021` 对该复制源 stage 名的断言。
     - 将 `web` 与 `virtual-desktop` 专有的 `corepack pnpm run build:web` 从 `upstream-builder` 拆为紧随其后的薄 stage `upstream-web-builder`（`FROM upstream-builder AS upstream-web-builder`，约 5 秒）。
     - 统一后，`web`、`runner`、`virtual-desktop` 三份 Dockerfile 的 `agent-python-builder`、`agent-node-builder`、`upstream-builder`、`pro-builder` 四个重 stage 指令、环境变量与 `COPY` 顺序达到字节级一致。
  2. **增加按架构的 BuildKit 共享缓存预热作业（轻重镜像解耦调度）**：
     - 在 `.github/workflows/release-console.yml` 增加 `cache-exec-base` 作业（`needs: validate`，矩阵 `amd64` / `arm64`），使用 `deploy/Dockerfile.web` 构建聚合目标 `--target exec-cache-seed`（覆盖 `agent-python-builder`、`agent-node-builder`、`upstream-builder`、`pro-builder` 四个共享重 stage），同时 `--cache-from` `:exec-base-$TARGET_ARCH` 与 `:web-$TARGET_ARCH`，并将缓存写入 `ghcr.io/<owner>/dsmatrix-buildcache:exec-base-$TARGET_ARCH`（`mode=max,ignore-error=true`）。
     - 将执行面镜像作业拆分调度：仅 `{runner, web, virtual-desktop}` 依赖 `needs: [validate, cache-exec-base]` 并追加 `--cache-from type=registry,ref=$CACHE_REPO:exec-base-$TARGET_ARCH`，且三份 Dockerfile 的最终运行阶段统一将低变更率层（`cua-driver-builder`、`agent-*-builder`、`upstream-runtime-pruned`）置于高变更率 `pro-builder` 之前；`runner`/`web`/`virtual-desktop` 保留 `--cache-to ...mode=max,ignore-error=true`，依托 GHCR OCI blob 去重保留各自专有中间阶段（如 `cua-driver-builder` 与 `runner` 裁剪阶段）缓存；`{browser-pool, im-gateway}` 不依赖 `upstream-builder`，保持直接 `needs: validate` 并行构建，消除 2–3 分钟无效等待。
     - `ci.yml` 的 `execution-docker` 同步增加 `--cache-from ...:exec-base-amd64`，并在 `main` 分支 `web` 目标构建时携带 `--cache-from ...:exec-base-amd64` 与 `--cache-from ...:web-amd64` 回写 `:exec-base-amd64`（带 `mode=max,ignore-error=true`）打通 CI 与 Release 缓存预热；同步维持 `scripts/check-ci-tooling.mjs` 对 `--cache-to ...ignore-error=true` 与 `agent-pnpm-builder` 拷贝源的静态断言。

#### 工作流 A4：执行面镜像 `/repo/upstream/deepseek-harness` 生产闭包瘦身与冒烟加固

- **改动文件**：
  - `deploy/Dockerfile.web`、`deploy/Dockerfile.runner`、`deploy/Dockerfile.virtual-desktop`
  - `scripts/prune-upstream-container-tree.mjs`（新增纯 Node 清理与裁剪脚本，便于本地与容器复用并接受单元测试校验）
  - `scripts/smoke-execution-docker.mjs`
- **实施细节**：
  1. **独立瘦身薄 stage（保持 `upstream-builder` 共享缓存且不破坏 `build:web`）**：因 `upstream-web-builder` 执行 `corepack pnpm run build:web` 依赖 `vite` 等开发依赖，裁剪不在 `upstream-builder` 内执行，而是在其后增加薄 stage `upstream-runtime-pruned`（`runner` 基于 `upstream-builder` 传 `--profile runner`；`web` 与 `virtual-desktop` 均基于 `upstream-web-builder` 传 `--profile web` 并保持字节级一致以共享 BuildKit 缓存），调用 `node /repo/scripts/prune-upstream-container-tree.mjs` 删除运行期无关内容：
     - 顶层目录：`.agents`、`.claude`、`.dsh-build`、`.github`、`benchmarks`、`docs`（不触碰 `apps/cli/docs`）、`patches`、`python`、`scripts`、`snapshots`、`website`；
     - 非运行期 workspace 包（如 `apps/desktop*`、`packages/subagent/subagent-codex`、`packages/subagent/subagent-claude-code`、`packages/test-support/*` 等）；
     - 保留 workspace 包内的测试与编译辅助产物：`tests`、`__tests__`、`__snapshots__`、`test-fixtures` 目录及 `*.map`、`*.tsbuildinfo`、`*.d.ts`、`*.d.mts`、`*.d.cts` 文件（不触碰 `node_modules` 内部文件，保留 `src/` 静态资源）。
  2. **生产依赖闭包裁剪（核心减重 500–650+ MB）**：
     - 实测上游 483 个 workspace 包中，`@openai/codex`（377.4 MB，位于 `packages/subagent/subagent-codex`）、`@anthropic-ai/claude-agent-sdk`（208.6 MB，位于 `packages/subagent/subagent-claude-code`）、`lucide-static`（44.6 MB，位于 `scripts/review-workbench`）及 `typescript`（位于 `packages/typert/{api-extractor,generator}`）均声明在 **`dependencies`**。根级 `pnpm prune --prod` 会保留全部非 CLI workspace 包的 `dependencies`，遗留约 630+ MB；而上游 `pnpm deploy --legacy` 仅支持单根包并会改写工作区 `.modules.yaml`。
     - 最终由 `scripts/prune-upstream-container-tree.mjs` 执行**工作区包 ↔ `node_modules/.pnpm` 联合不动点可达性闭包裁剪**（种子包含 `@deepseek-ai/dsh`、`dsh-typert-registry`、`dsh-api-gateway`、`dsh-mcp-manager`、`dsh-computer-use`、`cua-driver-mcp`、`native/system`；`web`/`virtual-desktop` 额外包含 `dsh-web-frontend` 与全部 `packages/client/*`），原位保留原有路径结构，删除全部不可达 `.pnpm` 条目（本地实测裁掉 1204/1531 项约 2.34 GB 未压缩体积）及开发期/悬空符号链接，并在退出前执行 fail-closed 必留文件与无悬空链接自检。
     - **强制保留白名单（不可删除）**：
       - `apps/cli/lib/bin.js` 及 `@deepseek-ai/dsh` 全部运行期工作区包与依赖；
       - `packages/host/webserver`、`packages/boot/app-boot`、`packages/boot/plugin-manager`、`packages/bundle/web-app`、`packages/typert/registry`、`packages/api/gateway` 等全部 Host/Cordis 依赖；
       - `apps/web/dist/**` 与 `packages/client/*/lib/**`（`web` 与 `virtual-desktop` 必需）；
       - `packages/experimental/computer-use-cua-driver-mcp/lib/index.js` 及其完整运行期依赖闭包（`virtual-desktop` 必需，该包在上游根 `package.json` 位于 `devDependencies`）；
       - `native/system/packages/linux-*/bin/**`、`@deepseek-ai/libreoffice-kit-linux-*`、`**/locale/*.json`、`*.patch.yml`、`packages/client/*/lib/assets/**`。
  3. **补强容器冒烟校验**：在 `scripts/smoke-execution-docker.mjs` 中为 `virtual-desktop` 增加实际通过 Node 导入/解析 `DSMATRIX_CUA_DRIVER_MCP_ENTRY` 入口及依赖的检查，为 `web` 验证 `dsh web` 真实引导、鉴权跳转与内置插件（`workbench-plugin`、`knowledge-plugin`、`enterprise-host-plugin`）加载，为 `runner` 验证 `dsh --profile headless --dump-config` 与 `headless`/`office-kit`/`tool-document`/`native/system` 运行期模块导入，确保裁剪不会引入任何缺包回归。

#### 工作流 B1：`scripts/extend-primary-runtime.mjs` 复用桌面缓存 `pnpm-store`

- **改动文件**：`scripts/extend-primary-runtime.mjs`
- **实施细节**：
  - 在 `installOfficeNodePackages()` 中检查 `process.env.DSH_DESKTOP_PACKAGE_CACHE_DIR`；当该环境变量非空时，计算 `const storeDir = join(cacheDir, 'pnpm-store')`，向 `pnpm install --prod` 额外传入 `--config.store-dir=${storeDir}` 与 `--config.package-import-method=copy`。
  - 复用 `release.yml` 与 `ci.yml` 已缓存的 `${{ runner.temp }}/dsmatrix-cache/pnpm-store`（同时继续复用已有 `UV_CACHE_DIR`），无需新增任何缓存目录或改变 `prepare-runtime.ts` 行为。

#### 工作流 B2：预发布版（`-rc`）macOS DMG 采用 `UDZO` 并支持显式覆盖

- **改动文件**：`scripts/pro-builder-overlay.mjs`、`.github/workflows/release.yml`、`scripts/checks/ci-tooling/build-optimization.mjs`、`docs/development.zh.md`、`docs/development.md`
- **实施细节**：
  - 在 `applyProBuilderOverlay()` 中经由 `resolveDmgFormat()` 解析环境变量 `DSH_DMG_FORMAT`（仅接受 `'ULMO'` 或 `'UDZO'`，非法值 fail-closed 抛错）。
  - 未显式设置 `DSH_DMG_FORMAT` 时，按版本号判定：预发布版本（`+` 构建元数据前含 `-`，如 `-rc`）使用 `UDZO`，正式版本默认使用 `ULMO`（支持经 `dmg_format` / `DSH_DMG_FORMAT` 显式覆盖）。
  - 将结果合并写入返回配置的 `dmg: { ...(baseConfig.dmg ?? {}), format: dmgFormat }`。
  - 在 `.github/workflows/release.yml` 的 `workflow_dispatch.inputs` 增加可选输入 `dmg_format`（`auto` / `ULMO` / `UDZO`，默认 `auto`），由 `validate` 校验并透传至打包步骤的 `DSH_DMG_FORMAT`（`auto` 时输出空串），确保手动触发可操作。
  - 在 `docs/development.zh.md` 与 `docs/development.md` 发版说明中记录：正式版发布前的最终候选 RC 须通过 `workflow_dispatch` 选择 `dmg_format=ULMO`（或本地设置 `DSH_DMG_FORMAT=ULMO`）验证一次正式 LZMA DMG 打包。

#### 工作流 B3：精准收窄 `upstream-host-cache` 补丁指纹并保持同源

- **改动文件**：
  - `scripts/prepare-upstream-host.mjs`
  - `.github/workflows/ci.yml`（3 处 `dsmatrix-upstream-host-*` 缓存键）
  - `.github/workflows/release.yml`（1 处）
  - `.github/workflows/release-console.yml`（1 处）
  - `scripts/checks/ci-tooling/build-optimization.mjs`、`scripts/check-ci-tooling.mjs`
- **实施细节**：
  1. 定义唯一的非 Host 编译补丁排除清单：`IGNORED_HOST_CACHE_PATCHES = new Set(['04-packaging-pro-overlay.patch', '05-windows-installer-polish.patch'])`。**保留 `01`、`02`、`03`（产出 `apps/desktop/lib/types/preload-app.js` 被 `check:pro` 消费）、`06`、`07`（进入 `tsconfig.host.json` 编译）、`desktop-ipc-contract.json` 与 `patch-manifest.json`**。
  2. 抽取共享函数 `resolveUpstreamHostCompiler(env = process.env)`（批次 1 缺省 `'typescript6'`，批次 4b 演进为缺省 `'typescript7'` 并对 `typescript6` / `typescript7` / `tsrs` 白名单 fail-closed 校验），供 `computeUpstreamHostStamp()` 与 `runCorepackPnpm()` 共用，避免本地缺省构建与显式编译器名不一致；`stampsEqual()` 同步比对 `compiler` 字段。
  3. 在 `scripts/prepare-upstream-host.mjs` 的 `computeUpstreamHostStamp({ submoduleCommit, patchesDir, env } = {})` 中：
     - 升级 `UPSTREAM_HOST_CACHE_SCHEMA = 4`；
     - 新增 `compiler: resolveUpstreamHostCompiler(env)`（隔离 TS6 与 TS7 的 `.tsbuildinfo` 与产物）；
     - 跳过 `IGNORED_HOST_CACHE_PATCHES` 中的两份纯打包/安装器补丁；
     - 支持可选 `submoduleCommit` 与 `patchesDir` 测试入参，保证 `check-ci-tooling.mjs` 在 `ci.yml` `scope` 作业（`submodules: false`）零子模块依赖运行。
  4. 同步更新全部 5 处 workflow 缓存键，采用排除式写法覆盖 `upstream-patches/**`（防止后续新增 `08-*.patch` 漏算触发缓存锁死），纳入 `${{ runner.arch }}` 与 `${{ env.DSH_TYPESCRIPT_COMPILER }}`：
     ```yaml
     key: dsmatrix-upstream-host-v4-${{ runner.os }}-${{ runner.arch }}-${{ env.DSH_TYPESCRIPT_COMPILER }}-${{ steps.upstream-key.outputs.sha }}-${{ hashFiles('upstream-patches/**', '!upstream-patches/04-packaging-pro-overlay.patch', '!upstream-patches/05-windows-installer-polish.patch', 'scripts/prepare-upstream-host.mjs') }}
     ```
  5. 在独立子模块 `scripts/checks/ci-tooling/build-optimization.mjs`（由 `scripts/check-ci-tooling.mjs` 调用，保持主脚本满足 `check:file-size <= 1200` 行上限）增加静态校验：断言全部 5 处 workflow 缓存键与 `prepare-upstream-host.mjs` 的 `IGNORED_HOST_CACHE_PATCHES` 及 `schema` 版本完全一致，杜绝缓存锁死。

---

### 3.2 第二阶段：预算内精简 `04` 补丁并突破桌面编译主瓶颈

本阶段严格控制在 `upstream-patches/patch-manifest.json` 现有 `04-packaging-pro-overlay.patch` 的 `maxAddedLines: 65` 预算内实施，不新增补丁文件、不扩增 `allowedTargets`、不提高行数上限。

#### 前置动作：回收 `04-packaging-pro-overlay.patch` 补丁行数预算

- **现状**：`04-packaging-pro-overlay.patch` 当前为 `65/65` 行，其中 `apps/desktop/scripts/package-target.ts:579-595` 中对 `pro:extend-primary-runtime` 的调用包含 17 行手写 `new Promise` + `spawn` 回退逻辑（而在 `package-target.ts` 正常入口 `main()` 中 `run` 始终存在）。
- **回收方案**：将 `package-target.ts:579-595` 中手写 `new Promise` + `spawn` 回退收敛为 `spawnSync`（补导 `spawnSync` +1 行、块体由 17 行缩为 9 行，净回收 7 行预算：`65 -> 58`）；接入下方 `C1`（`--scope artifacts` +5 行、Linux `packConcurrency ?? 4` +2 行；已核对 `apps/desktop/scripts/pack-local-packages.ts` 原生支持 `--concurrency`）后，实测精确为 **`65/65`** 行，满足原预算上限且未修改 `patch-manifest.json`。

#### 工作流 C1：桌面打包启用 `--scope artifacts` + `validate` 补跑上游 `host-check`

- **改动文件**：
  - `upstream-patches/04-packaging-pro-overlay.patch`（目标 `apps/desktop/scripts/package-target.ts`）
  - `scripts/package-desktop.mjs`
  - `.github/workflows/release.yml`、`.github/workflows/ci.yml`
- **实施细节**：
  1. **打包跳过重复 `aggregate check` 且保留 `--profile local` 与 `--stage-dsh-docs`**：
     - 在 `package-target.ts` 第 513–516 行，当 `environment.DSH_PACKAGE_SKIP_TYPECHECK === '1'` 时（不直接读取宿主机 `process.env`，保持调用方环境隔离），改为调用：
       ```ts
       ['exec', 'tsx', 'scripts/build.ts', '--scope', 'artifacts', '--profile', invocation.unsigned ? 'local' : 'official', '--stage-dsh-docs']
       ```
     - 显式保留 `--profile local`（unsigned 模式）与 `--stage-dsh-docs`，确保 `.dsh-build/client-build-environment.json` 与 `apps/cli/docs` 完全满足 `pack-local-packages.ts` 与 `release:pack` 校验。
     - 顺带为 Linux 补充默认并发度（`packConcurrency = ... ?? 4`），解除 Linux 打包 `pack.ts` 单线程串行限制。
  2. **在 `validate` 与 `contracts` 补跑上游 `host-check` 消除类型盲区**：
     - 在 `.github/workflows/release.yml` 的 `validate` 作业与 `.github/workflows/ci.yml` 的 `contracts` 作业（`runner.os == 'Linux' && needs.scope.outputs.run_upstream_lint == 'true'`）中，在 `prepare-upstream-host` 之后增加步骤：
       ```yaml
       - name: 上游宿主聚合类型检查 / Upstream host aggregate typecheck
         working-directory: upstream/deepseek-harness
         env:
           DSH_TYPESCRIPT_COMPILER: typescript6
         run: corepack pnpm exec tsc-compat -p tsconfig.host.json
       ```
     - 该步骤固定使用 `typescript6`（携带 `--max-old-space-size=8192`），覆盖 `03`/`04`/`07` 修改的 `apps/desktop/scripts/**/*.ts` 与 `apps/desktop/tests/**/*.ts`，彻底消除跳过打包期 `aggregate check` 带来的任何类型校验缺失。
  3. **在 CI/Release 打包步骤启用开关并落地 CI 桌面打包分层**：
     - 在 `release.yml` 的 `build` 作业与 `ci.yml` 的 `package-linux` / `package-macos` / `package-windows` 作业设置 `DSH_PACKAGE_SKIP_TYPECHECK: "1"`（本地直接运行 `pnpm run package:desktop` 默认保持 `0` 即完整构建，可通过环境变量按需开启；`scripts/package-desktop.mjs` 在前置阶段对 `DSH_PACKAGE_SKIP_TYPECHECK` 与 `DSH_TYPESCRIPT_COMPILER` 执行 fail-closed 校验）。
     - 在 `scripts/detect-ci-scope.mjs` 新增 `run_desktop_package_macos` 与 `run_desktop_package_windows` 输出，并在 `.github/workflows/ci.yml` 调整触发条件：日常 `push main` 仅运行 `package-linux`（覆盖插件打包模块解析、沙箱 preload 校验、资源解包与主进程启动冒烟）；`package-macos` 与 `package-windows` 仅在命中各自平台专属文件（如 `scripts/sign-mac.mjs`、`scripts/check-mac-signature.mjs`、`scripts/create-mac-signing-cert.mjs`、`scripts/mac-signing-cert.sha1`、`scripts/stage-macos-cua-helper.mjs`、`resources/icon-mac.png`、`resources/iconMenuTemplate*.png`；或 `scripts/prepare-pro-windows-installer.ps1`、`05-windows-installer-polish.patch`、`resources/icon-win.png`、`resources/iconTray*.png`）、共享跨平台打包/运行时文件（`04-packaging-pro-overlay.patch`、`scripts/package-desktop.mjs`、`scripts/pro-builder-overlay.mjs`、`scripts/extend-primary-runtime.mjs`、`scripts/stage-bundled-market.mjs`、`scripts/smoke-upstream-desktop.mjs`、`runtime-packs/**`、`resources/iconTrayWhite*.png`、`.github/workflows/ci.yml`、`upstream/deepseek-harness`、`.gitmodules`）、手动 `workflow_dispatch`（默认 `full_package=true`）或 PR `ci:package-all` 标签时触发（外部 fork PR 的自动触发路径须由维护者打 `ci:package-all` 放行），且 `package-macos` 每次运行均生成本地一次性临时自签名证书并执行 `check-mac-signature.mjs`；`v*` 发版标签仍由 `release.yml` 构建全量四平台。

#### 工作流 C2：非 `host-check` 链路切换 `DSH_TYPESCRIPT_COMPILER=typescript7`（`7.1.2`）

- **改动文件**：
  - `scripts/package-desktop.mjs`
  - `scripts/prepare-upstream-host.mjs`
  - `.github/workflows/release.yml`、`.github/workflows/ci.yml`、`.github/workflows/release-console.yml`
- **实施细节**：
  1. **强前置条件**：随 C1 同批落地，确保所有默认切换至 `typescript7` 的打包与预处理链路均不执行 `host aggregate check`；本地直接运行 `pnpm run package:desktop` 且未开启 `DSH_PACKAGE_SKIP_TYPECHECK=1` 时，`resolvePackageDesktopCompiler()` 仍默认回退 `typescript6`（显式传入 `DSH_TYPESCRIPT_COMPILER=typescript7|tsrs` 时按显式值执行）。
  2. **分作用域编译器策略**：
     - 四平台 CI/Release 桌面打包（`release.yml:build`、`ci.yml:package-*` 及 `DSH_PACKAGE_SKIP_TYPECHECK=1` 模式下的 `scripts/package-desktop.mjs`）：默认使用 `DSH_TYPESCRIPT_COMPILER=typescript7`。
     - `prepare-upstream-host.mjs` 与三份工作流默认环境（`ci.yml`、`release.yml`、`release-console.yml`）：默认切换至 `typescript7`（依赖 B3 中 `schema: 4` 的编译器维度缓存隔离）；推送后首次远端 CI 运行须核验 `ubuntu-24.04`、`windows-latest`、`macos-26` 三平台 `contracts` 中 `build:lib:client` 的时长与稳定性。
     - `validate` / `contracts` 中的上游 `host-check`（`tsc-compat -p tsconfig.host.json`）：固定显式覆盖 `DSH_TYPESCRIPT_COMPILER=typescript6`，规避上游已记录的标准 GitHub runner 内存上限问题。
  3. **一键回退能力与本地实测记录**：所有脚本与工作流均尊重外部传入的 `DSH_TYPESCRIPT_COMPILER` 环境变量；遇编译器异常时可在 workflow 层切回 `typescript6` 立即恢复。Windows x64 本机实测：`prepare-upstream-host` 默认 `typescript7 7.1.2` 全量冷编通过并写入 `schema: 4` / `compiler: "typescript7"` 缓存印记；随后以 `typescript6` 执行 `tsc-compat -p tsconfig.host.json` 跨编译器消费 `typescript7` 生成的 `.d.ts` 零报错通过；`scripts/build.ts --scope artifacts --profile local --stage-dsh-docs` 在 `typescript7` 下 9 项门禁全绿（`host compiler` 0.82s、`client compiler` 0.69s，生成 560 个客户端产物并完成 `apps/cli/docs` 暂存），`pnpm run check:pro` 全绿。

---

### 3.3 第三阶段（可选）：消除 `cua-animations` 双重编译

- **问题实证**：在 macOS 与 Windows 上，`package-target.ts` 调用 `scripts/build.ts` 时会触发一次 `cua-animations` 原生编译（`macOS Intel` 实测 **175s**、`Windows x64` 实测 **56s**、`macOS arm64` 实测 **43s**），随后 `prepare-dsh.ts:194` 的 `buildCuaAnimator()` 在 `DSH_OUTPUT_ROOT` 中新建临时目录再次从零编译第二遍，首轮编译产物未被打包链路消费。
- **治理边界**：`upstream/deepseek-harness/scripts/build.ts` 不在当前 `upstream-patches/patch-manifest.json` 的 `allowedTargets` 内，且 `packages/computer-use/cua-animations/native/build.mjs` 目前尚未提供跳过环境变量。
- **演进路径**：
  1. 优先在跟随上游升级时关注上游是否引入 `DSH_SKIP_CUA_ANIMATOR_BUILD=1`（与上游现有 `DSH_SKIP_CUA_HELPER_BUILD=1` 对称）；一旦上游具备该变量，零补丁即可在 `package-target.ts` 的 `buildEnv` 中传入。
  2. 若前两阶段落地后仍需继续压缩 `macOS Intel` 约 3 分钟且上游尚未提供开关，再按 `AGENTS.md` 第 1 节流程说明原因并经确认后，在 `04-packaging-pro-overlay.patch` 中增加 `scripts/build.ts` 最小 2 行跳过钩子。

---

## 四、验证矩阵、量化目标与回滚策略

### 4.1 分阶段验证清单

| 阶段 | 本地验证命令 | 远程 CI / Release 验证项 |
|---|---|---|
| **第一阶段（A1–A4, B1–B3）** | 1. `pnpm run lint && pnpm run check:ci:static`（含 `check:ci-tooling` 与 `check:identity`）<br>2. `pnpm run check:pro`（确认 `03`/`07` 补丁保留后 `preload-app.js` 沙箱契约全绿）<br>3. `docker build -f deploy/Dockerfile.{web,runner,virtual-desktop} .` 本地自包含直建（验证无需宿主机预打补丁、无 `.git` 上下文）<br>4. `node scripts/smoke-execution-docker.mjs --target <web\|runner\|virtual-desktop> --image <img_ref>`（含 `cua-driver-mcp` 与内置插件加载校验）<br>5. `docker compose -f deploy/docker-compose.yml --profile runner build runner`（验证 Compose 自包含构建） | 1. `ci.yml` 全套 `execution-docker`（5 镜像）与 `contracts`（三平台）全绿<br>2. 连续两次推 `main` 验证 `upstream-builder` 100% 缓存命中与单层体积缩减<br>3. `release-console.yml` 实测 `cache-exec-base` + 6 路执行面双架构构建、清单合并与启动冒烟<br>4. `release.yml` 实测 `-rc` `UDZO` DMG 签名校验（`check-mac-signature.mjs`）与 `smoke-upstream-desktop` |
| **第二阶段（C1–C2）** | 1. `pnpm run upstream:apply && pnpm run upstream:check`（确认 `04` 补丁 `<= 65/65` 行）<br>2. `pnpm run check:architecture && pnpm run lint && pnpm run check:ci:static`<br>3. `DSH_PRO_ROOT=/nonexistent pnpm --dir upstream/deepseek-harness exec vitest run apps/desktop/tests/preload-app.spec.ts apps/desktop/tests/desktop-policy-environment.spec.ts apps/desktop/tests/package-target-stages.spec.ts`（屏蔽根目录 `extend-primary-runtime.mjs` 注入的 `pro:extend-primary-runtime` 阶段以免与上游 `stages.slice(-5)` 断言冲突，另在 `scripts/checks/pro-extensions/` 补 Pro 侧断言）<br>4. `DSH_TYPESCRIPT_COMPILER=typescript6 pnpm --dir upstream/deepseek-harness exec tsc-compat -p tsconfig.host.json`<br>5. `DSH_PACKAGE_SKIP_TYPECHECK=1 DSH_TYPESCRIPT_COMPILER=typescript7` 本地执行 `prepare:upstream-host` 与打包验证 | 1. `ci.yml` 中 `contracts`（含上游 `host-check`）及四平台 `package-linux`/`package-windows`/`package-macos` 全部通过 `smoke-upstream-desktop`<br>2. 对比 `typescript7` 与 `typescript6` 打包后的桌面冒烟、安装器体积与更新清单（`dsmatrix-latest.json`）<br>3. `release.yml` 全量预发布实测四平台端到端耗时、签名、冒烟与资产完整性 |

### 4.2 量化验收目标

| 指标 | 基线实测（`2.3.0-rc.13`） | 第一阶段目标 | 第二阶段目标 |
|---|---:|---:|---:|
| 执行面镜像单路耗时（上游未变更，缓存命中） | 15.5–18.8m | **3–5m** | **3–5m** |
| 执行面镜像单路耗时（上游变更，冷构建） | 15.5–18.8m | **6–9m**（共享预热 + TS7） | **6–9m** |
| 执行面镜像 `/repo/upstream/deepseek-harness` 压缩层体积 | 895.8 MB | **<= 350 MB** | **<= 350 MB** |
| `console-v*` 端到端发布总耗时 | ~23m | **~8–11m** | **~8–11m** |
| `macOS Intel` 桌面构建耗时 | 36.7m | ~34m（B1+B2） | **~16–20m**（C1+C2） |
| `macOS Apple Silicon` 桌面构建耗时 | 22.0m | ~21m（B1+B2） | **~10–13m**（C1+C2） |
| `Windows x64` 桌面构建耗时 | 20.1m | ~19.5m（B1） | **~11–14m**（C1+C2） |
| `Linux x64` 桌面构建耗时 | 11.7m | ~11.5m（B1） | **~7–9m**（C1+C2） |
| GitHub Actions 仓库总缓存增量 | 基线 | 增量可控（< +0.5 GB，不触及 10 GB 上限） | 升级 `schema: 4` 替换旧缓存，无净膨胀 |

### 4.3 风险与快速回滚机制

| 风险场景 | 预防措施 | 回滚方式 |
|---|---|---|
| `typescript7` 在某平台编译报错或内存超限 | C1 与 C2 严格分离；`host-check` 始终锁定 `typescript6`；四平台先在 CI 实测后推主干 | 将工作流或构建命令中的 `DSH_TYPESCRIPT_COMPILER` 设为 `typescript6` 即刻恢复 |
| 镜像生产依赖裁剪误删动态加载模块 | 维护显式保留白名单并在 `smoke-execution-docker.mjs` 实测加载 `cua-driver-mcp`、内置插件与 `dsh web` | 回退 `prune-upstream-container-tree.mjs` 裁剪规则或临时关闭裁剪步骤重新构建镜像 |
| `UDZO` 预发布包掩盖 `ULMO` 正式版打包问题 | 正式版构建默认锁定 `ULMO`；定版前候选 RC 显式执行一次 `DSH_DMG_FORMAT=ULMO` 验证 | 设置 `DSH_DMG_FORMAT=ULMO` 立即切回原格式 |
| `upstream-host-cache` 缓存指纹与 workflow 漂移 | `check-ci-tooling.mjs` 自动校验 workflow key 与 `prepare-upstream-host.mjs` 同源 | 递增 `prepare-upstream-host.mjs` 中 `schema` 版本号并同步更新 workflow key 前缀 |
