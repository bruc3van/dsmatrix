# Development guide

[中文](development.zh.md)

This document covers source setup, upstream submodule workflow, verification commands, platform packaging, and releases for `dsmatrix` (DSMatrix). For the client architecture and boundary between the upstream shell and Pro extensions see [Desktop client architecture](desktop-client-architecture.md).

## Source setup

Source development requires Node.js `^22.19.0 || >=24.0.0` (Node 24+ recommended for the server's built-in `node:sqlite` and upstream submodule), [pnpm](https://pnpm.io/) via Corepack (`pnpm@11.16.0` at root), and Git with submodules (pinned upstream `dsh-v0.4.0-rc.2`, `electron 44.11.5`).

```sh
git clone --recurse-submodules https://github.com/bruc3van/dsmatrix.git
cd dsmatrix
# Or on an existing clone:
git submodule update --init --recursive

pnpm install --frozen-lockfile
(cd upstream/deepseek-harness && CI=true corepack pnpm install --frozen-lockfile)

# Apply/verify patches and build upstream host libraries & required bundles
pnpm run prepare:upstream-host

pnpm run build
pnpm run build:knowledge-plugin
pnpm run build:enterprise-host-plugin
pnpm run build:console
```

If upstream desktop packages in the submodule need rebuilding after patch changes before packaging:

```sh
(cd upstream/deepseek-harness && CI=true corepack pnpm run build)
```

## Repository structure

- `upstream/deepseek-harness`: pinned upstream `deepseek-harness` submodule (`dsh-v0.4.0-rc.2`: `apps/desktop`, `apps/desktop-host`, official runtime packages).
- `upstream-patches/`: 7 ordered minimal integration patches (`01-desktop-host-pro-hooks.patch` through `07-desktop-welcome-optional-account.patch`) governed by `upstream-patches/patch-manifest.json`, applied by `scripts/upstream-apply.mjs` and verified by `scripts/upstream-check.mjs` (reversibility, IPC contract, allowed targets, per-patch added-line budget, and `<= 190` line diff budget on `apps/desktop/src/main.ts`).
- `src/pro/`: standalone Pro main/preload/enterprise/security/migration extensions compiled with `esbuild` via `scripts/build-pro.mjs` into `.build/`. `src/pro/` never statically imports `upstream/deepseek-harness` or `@deepseek-ai/*` internals.
- `src/workbench-plugin/`: unified Enterprise Workbench & Desktop Settings UI plugin built via `scripts/build-workbench-plugin.mjs` into `.build/workbench-plugin`.
- `packages/` (10 workspace packages):
  - `packages/protocol/`: shared enterprise desired-state protocol (`PROTOCOL_VERSION = 20`, covering `cua.mode`, `schedule`, self-service knowledge & on-demand sync, cloud workspaces, isolated browser pool, remote approvals, and user questions).
  - `packages/security-policy/`: shared guardrail catalog, command/DLP normalization, and effective-policy derivation across client and server.
  - `packages/runtime-reconciler/`: pure Node multi-profile desired-state reconciler shared by `desktop`, `headless`, and `web`.
  - `packages/knowledge-plugin/`: standard Cordis Host + Client knowledge base plugin built via `scripts/build-knowledge-plugin.mjs` into `.build/knowledge-plugin`.
  - `packages/enterprise-host-plugin/`: host-only Cordis runtime governance plugin (`auth`, `telemetry`, `scheduleSync`, `remoteApproval`, cloud escalation & browser-pool tools), built via `scripts/build-enterprise-host-plugin.mjs` with zero client bundle and zero static `@deepseek-ai/*` imports.
  - `packages/runner/`: isolated headless task runner, Linux `dsmatrix` Web CLI, local control bridge, and authenticated virtual-desktop noVNC bridge.
  - `packages/orchestrator/`: least-privilege container orchestrator proxy supporting both `docker` and `kubernetes` drivers (isolated from `apps/server`); Kubernetes manifests live in `deploy/k8s/`.
  - `packages/browser-pool/`: stateless isolated cloud browser pool with built-in SSRF/DLP egress proxy.
  - `packages/im-adapters/` & `packages/im-gateway/`: zero-third-party-dep multi-platform IM long-connection adapters and decoupled gateway (WeChat iLink, WeCom AI Bot, Feishu/Lark, DingTalk, with inbound image/whitelisted doc attachments and DNS/IP pinning).
- `apps/server/` & `apps/console/`: management server (portable PostgreSQL / SQLite schema through `Migration 47`), LLM/MCP proxy & hard DLP gateway, env catalog & read-only runtime-config snapshot (`env-catalog.ts` / `runtime-config.ts`), `/app/:workspaceId/*` reverse proxy, and TypeScript + `esbuild` Web Admin Console (26 page modules, 34 routes, including **System → Runtime configuration** `#/runtime-config`).

## Verification

```sh
pnpm run prepare:upstream-host          # apply/verify patches and build upstream host libs & bundles
pnpm run build:pro                      # compile Pro extensions and workbench plugin (alias: pnpm run build)
pnpm run build:knowledge-plugin         # compile enterprise knowledge base Cordis plugin
pnpm run build:enterprise-host-plugin   # compile host-only enterprise governance plugin
pnpm run build:console                  # compile TypeScript Web Admin Console
pnpm run typecheck                      # repository-wide TypeScript typecheck
pnpm run lint                           # root oxlint and upstream patched-file lint

# Layered & full CI gates
pnpm run check:ci                       # full layered suite shared with CI/Release (static + client + server)
pnpm run check:ci:affected              # affected-only incremental runner with local pass cache
pnpm run check:ci:static                # static boundaries, DCO, file-size, empty-catch, no-unknown-casts
pnpm run check:ci:client                # desktop extensions, workbench & knowledge plugin suites
pnpm run check:ci:server                # server, gateway, KB, automation, IM & console suites
pnpm run check:ci:postgres              # auto-provision isolated databases and run PostgreSQL server suites

# Common targeted checks (full list in package.json)
pnpm run check:architecture             # verify surface isolation and upstream-patches budget
pnpm run check:empty-catch              # empty-catch guardrail & baseline ratchet
pnpm run check:no-unknown-casts         # forbid new `as unknown` casts
pnpm run check:file-size                # file-size baseline ratchet
pnpm run check:dco                      # verify DCO 1.1 Signed-off-by commit trailer
pnpm run check:identity                 # appId, productName, NOTICE / license alignment
node scripts/check-env-catalog.mjs      # verify env-catalog.ts against source and env docs
pnpm run check:security-policy          # guardrail rules, command/DLP & policy merge checks
pnpm run check:gateway-dlp              # LLM & MCP gateway hard DLP checks
pnpm run check:im-gateway               # decoupled IM long-connection gateway & adapter checks
pnpm run check:console-routes           # full-route bilingual browser smoke across all 26 console pages
pnpm run check:console                  # admin console build, security & integration tests
pnpm run check:knowledge-console        # knowledge console UI suite (supports --section=<name>)
pnpm run check:upstream-cordis-seams    # real upstream Loader service seam integration checks
pnpm run check:coverage                 # emit source coverage report across core node:test suites
pnpm run smoke:server-docker            # build production Dockerfile and verify container /healthz & console
pnpm run smoke:execution-docker         # build and smoke-test execution-plane images
```

## Packaging and smoke verification

Packaging delegates to the upstream target pipeline (`upstream/deepseek-harness/apps/desktop/scripts/package-target.ts`) wrapped with `scripts/pro-builder-overlay.mjs` and extended with the Pro runtime (`scripts/extend-primary-runtime.mjs`) and macOS CUA helper staging (`scripts/stage-macos-cua-helper.mjs`):

```sh
# Build unpacked directory for the current platform (unsigned local smoke)
DSH_DESKTOP_UNSIGNED=1 node scripts/package-desktop.mjs --dir

# Explicit target: mac-arm64 | mac-x64 | win-x64 | linux-x64
DSH_DESKTOP_UNSIGNED=1 node scripts/package-desktop.mjs mac-arm64 --dir

# macOS packaged desktop host + Pro extension smoke
node scripts/smoke-upstream-desktop.mjs
```

### Linux x64

Linux builds target x64 AppImage and DEB on Ubuntu 24.04. Ubuntu 24.04 restricts unprivileged user namespaces by default; the DEB package stages [resources/dsmatrix-deb.apparmor](../resources/dsmatrix-deb.apparmor) to `/opt/DSMatrix/resources/apparmor-profile` and installs `/etc/apparmor.d/dsmatrix-deb` via `resources/deb-after-install.sh` when the host AppArmor ABI supports it.

### macOS signing certificate

Release macOS builds use `scripts/sign-mac.mjs` as the `electron-builder` `mac.sign` hook to sign with a pinned self-signed certificate (`scripts/mac-signing-cert.sha1`) passed via `DSH_MAC_SIGN_P12_BASE64` and `DSH_MAC_SIGN_P12_PASSWORD` with `DSH_MAC_SIGN_REQUIRED=1`, preserving macOS privacy grants across updates. Verify a packaged `.app` with:

```sh
pnpm run check:mac-signature
```

## Releasing a version

- **Desktop client (`v*`)**: Push a `v*` tag to trigger `.github/workflows/release.yml`, which validates the tag, builds and tests all four targets (`mac-arm64`, `mac-x64`, `win-x64`, `linux-x64`) using `node scripts/package-desktop.mjs <target> --release`, generates `SHA256SUMS.txt` and `dsmatrix-latest.json`, and publishes the GitHub Release. Pre-release macOS builds (versions containing `-` before any `+` build metadata, such as `-rc`) default to `UDZO` for faster DMG creation, while stable releases default to `ULMO` (unless explicitly overridden via `dmg_format` / `DSH_DMG_FORMAT`); before cutting a stable release, run the final candidate RC once via `workflow_dispatch` with `dmg_format=ULMO` (or locally with `DSH_DMG_FORMAT=ULMO`) to verify formal LZMA DMG packaging.
- **Management console and server (`console-v*`)**: Keep `apps/server/package.json`, `apps/console/package.json`, and `packages/runner/package.json` at the same version and push a `console-v*` tag to trigger `.github/workflows/release-console.yml`, which runs server and gateway checks against PostgreSQL before building, smoke-testing, and publishing all 7 multi-arch container images (`dsmatrix-server`, `dsmatrix-orchestrator`, `dsmatrix-runner`, `dsmatrix-web`, `dsmatrix-virtual-desktop`, `dsmatrix-browser-pool`, `dsmatrix-im-gateway`, all non-root `10001:10001`) to GHCR and the GitHub Release. Kubernetes manifests are provided in `deploy/k8s/`.
