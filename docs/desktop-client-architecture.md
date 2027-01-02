# Desktop client architecture

[中文](desktop-client-architecture.zh.md)

## Overview

`dsmatrix` builds its desktop client on top of the official `upstream/deepseek-harness` Electron shell (`apps/desktop`) and headless daemon host (`apps/desktop-host`), rather than maintaining an independent Electron shell or `dsh web` reverse-proxy wrapper. Enterprise governance, macOS privacy/keychain hardening, custom data paths, profile migration, Agent Python runtime wiring, built-in marketplace, in-app updater, dedicated local node bridging, and tray/dock controls live in a decoupled extension and package layer (`src/pro/`, `src/workbench-plugin/`, `packages/runtime-reconciler/`, `packages/security-policy/`, `packages/knowledge-plugin/`, `packages/enterprise-host-plugin/`) connected through eight minimal, audited upstream patches (`upstream-patches/`).

See [Intranet architecture](enterprise.md#intranet-architecture) for how the client connects to the management server, model gateway and MCP proxy. The diagram below shows the desktop client's internal extension layers.

```mermaid
flowchart LR
  U["upstream/deepseek-harness (apps/desktop + apps/desktop-host)"] -->|"8 minimal upstream-patches/"| H["Runtime Pro Hooks (.build/pro-extension.mjs)"]
  H --> P["src/pro/ (compiled with esbuild, zero @deepseek-ai/* imports)"]
  P --> E["@dsmatrix/runtime-reconciler + @dsmatrix/security-policy"]
  P --> M["profiles/web -> profiles/desktop Idempotent Migration"]
  P --> W["Cordis Plugins (workbench-plugin / knowledge-plugin / enterprise-host-plugin)"]
  R["upstream primary-runtime"] -->|"scripts/extend-primary-runtime.mjs"| E
```

## Architectural boundaries

1. **Upstream Submodule Base (`upstream/deepseek-harness`)**
   - `apps/desktop`: owns Electron window lifecycle, native frame-forwarding/shared-texture rendering, `desktop-host` child process supervision, local profile management (`profiles/desktop`), and cross-platform installer targets.
   - `apps/desktop-host`: owns the IPC/stdio host daemon and Cordis plugin container that boots the user profile and official Web UI.

2. **Minimal Patch Layer (`upstream-patches/`)**
   - `01-desktop-host-pro-hooks.patch`: adds absolute-path-validated `--patch-file` overlay support and subprocess env overrides to `desktop-host`, and redacts streamed token query values in host diagnostics.
   - `02-plugin-manager-and-recovery-enterprise-guard.patch`: guards plugin installation, removal, and recovery against the HMAC-verified `DSH_DESKTOP_PLUGIN_POLICY` cache in enterprise mode (fail-closed on tamper/corruption), and recognizes DSMatrix bundled-seat bundles.
   - `03-main-and-preload-pro-hooks.patch`: exposes `ProExtensionHooks` via `apps/desktop/src/paths.ts`, application menu filtering, `dsh-app://shell` routing, single-instance/IPC/quit-without-confirmation/preload hooks, keeping changes in `apps/desktop/src/main.ts` within budget (`<= 190` lines, verified by `scripts/upstream-check.mjs`).
   - `04-packaging-pro-overlay.patch`: invokes `scripts/pro-builder-overlay.mjs` and `scripts/extend-primary-runtime.mjs` during `apps/desktop` packaging (`scripts/stage-macos-cua-helper.mjs` is invoked by `scripts/package-desktop.mjs`).
   - `05-windows-installer-polish.patch`: polishes Windows NSIS installer encoding, sizing, and restart banner alignment.
   - `06-subprocess-runner-electron-node-mode.patch`: supports packaged Electron Node mode in `subprocess-local` and `ptc-runtime-node` workers.
   - `07-desktop-welcome-optional-account.patch`: lets users bypass optional DeepSeek platform account sign-in during onboarding to enter local or enterprise workspaces directly.
   - `08-linux-flock-fast-libc-detect.patch`: detects Linux libc from executable `/proc/self/maps` mappings before falling back to a diagnostic report when lazily loading the POSIX flock native addon.

3. **Compiled Pro Extensions (`src/pro/`) & Client Packages**
   - `src/pro/` is bundled separately with `esbuild` into `.build/pro-extension.mjs`, `.build/pro-preload.cjs`, `.build/pro-shell-preload.cjs`, and `.build/pro-plugin-manager-guard.cjs`.
   - Must not import `upstream/deepseek-harness` or `@deepseek-ai/*` modules; cross-surface isolation is enforced by `pnpm run check:architecture` and `scripts/upstream-check.mjs`.
   - Owns:
     - `data-home.ts`, `client-settings.ts`, `tray-and-dock.ts`, `resources.ts`, `ipc-validation.ts`, `host-launch.ts`, `host-overlays.ts`, `host-output-redactor.ts`, `desktop-runner-bridge.ts`: client data directory defaults (`~/.dsmatrix` or `DSMATRIX_HOME`, ignoring external `DSH_HOME` overrides in packaged builds and enterprise mode), tray/dock customization, IPC validation, host launch overlays & output redaction, and local dedicated execution-node / emergency-stop latch bridging.
     - `migration/` & `diagnostics/`: `web-to-desktop.ts` (idempotent `profiles/web -> profiles/desktop` migration), `legacy-import.ts` (explicit manual import from legacy DSH Desktop Pro), and tiered redacted `.zip` diagnostic bundle export (`desktop-diagnostics.ts`).
     - `enterprise/`, `security/`, `@dsmatrix/runtime-reconciler`, `@dsmatrix/security-policy`: core desired-state reconciliation lives in `@dsmatrix/runtime-reconciler` (shared across desktop, headless runner, and cloud Web; `src/pro/enterprise/reconcile.ts` re-exports it), enforcing three-state `cua.mode` (`disabled` / `approval` / `enabled`), `denyCapabilities` locks, HMAC-authenticated `DSH_DESKTOP_PLUGIN_POLICY` cache, fail-closed `secret-codec.ts`, and `mac-folder-access.ts`.
     - `network/`, `agent-runtime/`, `bundled-market/`, `updater/`, `shell-pages/`: enterprise proxy/NO_PROXY injection, 4-platform bundled Agent Python runtime, DSH Market Pro overlay, HTTPS + SHA-256 verified `dsmatrix-latest.json` updater flow (plus Ed25519-signed same-origin intranet HTTP enterprise feeds), OS CA inheritance (`electron-net.ts` + `NODE_USE_SYSTEM_CA=1`), in-app enterprise custom CA trust (`enterprise/tls-ca.ts`), and auxiliary shell pages.
     - Cordis plugin layer: `src/workbench-plugin/` (Enterprise Workbench & Desktop Settings), `packages/knowledge-plugin/` (dual-sided KB plugin), and `packages/enterprise-host-plugin/` (host-only enterprise runtime governance plugin).

4. **Single Extended Runtime (`primary-runtime`)**
   - Packaging extends one `primary-runtime` tree across all four platforms with locked Python and Node office dependencies from `runtime-packs/agent/requirements.lock` and `runtime-packs/agent/pnpm-lock.yaml` via `scripts/extend-primary-runtime.mjs`; Pro resources (`pro-plugin-manager-guard.cjs`, `workbench-plugin`, `knowledge-plugin`, `enterprise-host-plugin`, `pro-overlay.patch.yml`, `bundled-plugins`, `pro-icons`, `NOTICE`) are bundled into the app resources directory by `scripts/pro-builder-overlay.mjs`.
