# Development guide

[中文](development.zh.md)

This document covers source setup, upstream submodule workflow, verification commands, platform packaging, and releases for `dsmatrix` (DSMatrix). For the client architecture and boundary between the upstream shell and Pro extensions see [Desktop client architecture](desktop-client-architecture.md).

## Source setup

Source development requires Node.js `^22.19.0 || >=24.0.0`, [pnpm](https://pnpm.io/) (via Corepack), and Git with submodules.

```sh
git clone --recurse-submodules https://github.com/bruc3van/dsmatrix.git
cd dsmatrix
# Or on an existing clone:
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

If upstream desktop packages in the submodule need rebuilding after patch changes before packaging:

```sh
(cd upstream/deepseek-harness && CI=true corepack pnpm run build)
```

## Repository structure

- `upstream/deepseek-harness`: pinned upstream `deepseek-harness` submodule (`apps/desktop`, `apps/desktop-host`, official runtime packages).
- `upstream-patches/`: 7 ordered minimal integration patches (`01-desktop-host-pro-hooks.patch` through `07-desktop-welcome-optional-account.patch`) governed by `upstream-patches/patch-manifest.json`, applied by `scripts/upstream-apply.mjs` and verified by `scripts/upstream-check.mjs` (reversibility, IPC contract, allowed targets, per-patch added-line budget, and `<= 180` line diff budget on `apps/desktop/src/main.ts`).
- `src/pro/`: standalone Pro main/preload/enterprise/security/migration extensions compiled with `esbuild` via `scripts/build-pro.mjs` into `.build/`. `src/pro/` never statically imports `upstream/deepseek-harness` or `@deepseek-ai/*` internals.
- `src/workbench-plugin/`: unified Enterprise Workbench & Desktop Settings UI plugin built via `scripts/build-workbench-plugin.mjs` into `.build/workbench-plugin`.
- `packages/knowledge-plugin/`: standard Cordis Host + Client knowledge base plugin built via `scripts/build-knowledge-plugin.mjs` into `.build/knowledge-plugin`.
- `packages/runtime-reconciler/`: pure Node multi-profile desired-state reconciler shared by `desktop`, `headless`, and `web`.
- `packages/enterprise-host-plugin/`: host-only Cordis runtime governance plugin (`auth`, `telemetry`, `scheduleSync`, `remoteApproval`) with zero client bundle and zero static `@deepseek-ai/*` imports.
- `packages/runner/`: isolated headless task runner, Linux `dsmatrix` Web CLI, local control bridge, and authenticated virtual-desktop noVNC bridge.
- `packages/orchestrator/`: least-privilege container orchestrator proxy supporting both `docker` and `kubernetes` drivers (isolated from `apps/server`); Kubernetes manifests live in `deploy/k8s/`.
- `packages/protocol/`, `apps/server/`, `apps/console/`: shared enterprise desired-state protocol (`PROTOCOL_VERSION = 18`, including `cua.mode`, `schedule`, knowledge self-service, cloud workspace, and cloud isolated browser policies), management server, LLM/MCP proxy, IM webhook gateway, `/app/:workspaceId/*` reverse proxy, and TypeScript + `esbuild` Web Admin Console.

## Verification

```sh
pnpm run upstream:apply                 # apply patches into upstream/deepseek-harness
pnpm run upstream:check                 # verify patches, IPC contract, and diff budget
pnpm run build                          # compile Pro extensions and workbench plugin
pnpm run build:knowledge-plugin         # compile enterprise knowledge base Cordis plugin
pnpm run typecheck                      # TypeScript check across server, console, pro, workbench
pnpm run lint                           # root oxlint and upstream lint:upstream checks

pnpm run check:dco                      # verify DCO 1.1 Signed-off-by commit trailer
pnpm run check:identity                 # appId, productName, NOTICE / license alignment
pnpm run check:architecture             # verify surface isolation and upstream-patches budget
pnpm run check:pro                      # Pro extension static boundary and behavior checks
pnpm run check:web-to-desktop-migration # idempotent profiles/web -> profiles/desktop migration
pnpm run check:legacy-update-feed       # legacy update feed compatibility checks
pnpm run check:workbench-plugin         # workbench plugin UI, locales, and capabilities
pnpm run check:runtime-network          # upstream/enterprise network override and bypass list
pnpm run check:mac-folder-access        # macOS folder access check helpers

pnpm run check:protocol                 # shared protocol & CUA policy tests
pnpm run check:enterprise               # enterprise reconciler and plugin policy cache tests
pnpm run check:legacy-import            # client legacy import verification
pnpm run check:server                   # server integration suite (SQLite or DSMATRIX_CHECK_DATABASE_URL)
pnpm run check:gateway                  # LLM gateway proxy tests
pnpm run check:mcp-gateway              # remote MCP gateway tests
pnpm run check:market                   # private plugin market tests
pnpm run check:office-catalog           # office skill catalog tests
pnpm run check:preset-catalog           # preset skills manifest & license tests
pnpm run check:oidc                     # OIDC sign-in tests
pnpm run check:directory                # directory sync tests (Feishu / DingTalk / WeCom)
pnpm run check:role-workflows           # role workflow templates tests
pnpm run check:security                 # security controls & enterprise policy plugin tests
pnpm run check:console-tokens           # console UI tokens tests
pnpm run check:console-routes           # full-route bilingual browser smoke across all 18 console pages
pnpm run check:console                  # admin console build & integration tests
pnpm run check:knowledge-server         # enterprise knowledge base server & permissions suite
pnpm run check:knowledge-plugin         # enterprise knowledge base real Loader plugin suite
pnpm run check:knowledge-console        # enterprise knowledge base console UI checks
pnpm run check:automation-server        # Phase 1 automation control-plane & runner pool checks
pnpm run check:web-platform             # Phase 2 web platform, Docker/K8s orchestrator & proxy checks
pnpm run check:phase3-autonomous        # Phase 3 computer nodes, approvals, noVNC & IM checks
pnpm run check:runner                   # headless runner, control bridge & isolation checks
pnpm run check:upstream-cordis-seams    # real upstream Loader service seam integration checks
pnpm run check:ci:postgres              # auto-provision isolated databases and run PostgreSQL server suites
pnpm run check:coverage                 # emit source coverage report across core node:test suites
pnpm run smoke:server-docker            # build production Dockerfile and verify container /healthz & console
pnpm run smoke:execution-docker         # build and smoke-test orchestrator/runner/web/virtual-desktop images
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
- **Management console and server (`console-v*`)**: Keep `apps/server/package.json` and `apps/console/package.json` at the same version and push a `console-v*` tag to trigger `.github/workflows/release-console.yml`, which runs server and gateway checks against PostgreSQL before building, smoke-testing, and publishing all 6 container images (`dsmatrix-server`, `dsmatrix-orchestrator`, `dsmatrix-runner`, `dsmatrix-web`, `dsmatrix-virtual-desktop`, `dsmatrix-browser-pool`) to GHCR and the GitHub Release. Kubernetes manifests are provided in `deploy/k8s/`.
