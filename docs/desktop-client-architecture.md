# Desktop client architecture

[中文](desktop-client-architecture.zh.md)

## Overview

`dsmatrix` builds its desktop client on top of the official `upstream/deepseek-harness` Electron shell (`apps/desktop`) and headless daemon host (`apps/desktop-host`), rather than maintaining an independent Electron shell or `dsh web` reverse-proxy wrapper. Enterprise governance, macOS privacy/keychain hardening, custom data paths, profile migration, Agent Python runtime wiring, built-in marketplace, in-app GitHub updater, and tray/dock controls live in a decoupled extension layer (`src/pro/` + `src/workbench-plugin/`) connected through seven minimal, audited upstream patches (`upstream-patches/`).

See [Intranet architecture](enterprise.md#intranet-architecture) for how the client connects to the management server, model gateway and MCP proxy. The diagram below shows the desktop client's internal extension layers.

```mermaid
flowchart LR
  U["upstream/deepseek-harness (apps/desktop + apps/desktop-host)"] -->|"7 minimal upstream-patches/"| H["Runtime Pro Hooks (.build/pro-extension.mjs)"]
  H --> P["src/pro/ (compiled with esbuild, zero @deepseek-ai/* imports)"]
  P --> E["Enterprise Reconciler & Managed Boot (profiles/desktop + CUA guard)"]
  P --> M["profiles/web -> profiles/desktop Idempotent Migration"]
  P --> W["src/workbench-plugin/ (Enterprise Workbench + Desktop Settings)"]
  R["upstream primary-runtime"] -->|"scripts/extend-primary-runtime.mjs"| E
```

## Architectural boundaries

1. **Upstream Submodule Base (`upstream/deepseek-harness`)**
   - `apps/desktop`: owns Electron window lifecycle, native frame-forwarding/shared-texture rendering, `desktop-host` child process supervision, local profile management (`profiles/desktop`), and cross-platform installer targets.
   - `apps/desktop-host`: owns the IPC/stdio host daemon and Cordis plugin container that boots the user profile and official Web UI.

2. **Minimal Patch Layer (`upstream-patches/`)**
   - `01-desktop-host-pro-hooks.patch`: adds absolute-path-validated `--patch-file` overlay support to `desktop-host` and scrubs `ELECTRON_RUN_AS_NODE` from inherited subprocess environments.
   - `02-plugin-manager-and-recovery-enterprise-guard.patch`: guards plugin installation, removal, recovery, and CUA enablement against the HMAC-verified `DSH_DESKTOP_PLUGIN_POLICY` cache in enterprise mode (fail-closed on tamper/corruption).
   - `03-main-and-preload-pro-hooks.patch`: exposes `ProExtensionHooks` via `apps/desktop/src/paths.ts`, single-instance/IPC/quit-without-confirmation/preload extension hooks, and keeps changes in `apps/desktop/src/main.ts` within budget (verified automatically by `scripts/upstream-check.mjs`).
   - `04-packaging-pro-overlay.patch`: invokes `scripts/pro-builder-overlay.mjs`, `scripts/extend-primary-runtime.mjs`, and `scripts/stage-macos-cua-helper.mjs` during `apps/desktop` packaging.
   - `05-windows-installer-polish.patch`: polishes Windows installer layout and localization integration.
   - `06-subprocess-runner-electron-node-mode.patch`: preserves `ELECTRON_RUN_AS_NODE` with canonicalized path matching when spawning the current Electron executable in Node mode.
   - `07-desktop-welcome-optional-account.patch`: lets users bypass optional DeepSeek platform account sign-in during onboarding to enter local or enterprise workspaces directly.

3. **Compiled Pro Extensions (`src/pro/`)**
   - Bundled separately with `esbuild` into `.build/pro-extension.mjs`, `.build/pro-preload.cjs`, `.build/pro-shell-preload.cjs`, and `.build/pro-plugin-manager-guard.cjs`.
   - Must not import `upstream/deepseek-harness` or `@deepseek-ai/*` modules (`scripts/upstream-check.mjs` enforces this boundary).
   - Owns:
     - `data-home.ts`, `client-settings.ts`, `tray-and-dock.ts`, `resources.ts`, `ipc-validation.ts`: client data directory defaults (`~/.dsmatrix` or `DSMATRIX_HOME`, with `resolveEffectiveDshHome` ignoring external `DSH_HOME` overrides in packaged builds and enterprise mode so runtime data stays under `<DSMATRIX_HOME>/dsh` or `<DSMATRIX_HOME>/enterprise/dsh`), tray toggle, dock/menu customization, IPC sender/payload validation, and legacy runtime cleanup.
     - `migration/`: `web-to-desktop.ts` (one-time idempotent migration from `profiles/web` using `.dsmatrix-migrated-from-web.json`) and `legacy-import.ts` (explicit manual import from legacy DSH Desktop Pro installs).
     - `enterprise/` + `security/`: file/server/SSO desired-state reconciliation targeting `profiles/desktop`, `LOCKED_PATCH_IDS` including optional `cua.disabled` policy (`ui-cua` / `cua-runtime`), HMAC-authenticated `DSH_DESKTOP_PLUGIN_POLICY` cache, fail-closed `secret-codec.ts` (`mac-keychain.ts` / `safeStorage`), and `mac-folder-access.ts`.
     - `network/`, `agent-runtime/`, `bundled-market/`, `updater/`, `shell-pages/`: enterprise HTTP proxy/NO_PROXY injection, bundled Agent Python runtime setup, DSH Market Pro overlay, HTTPS + SHA-256 verified `dsmatrix-latest.json` updater flow (plus Ed25519-signed same-origin intranet HTTP enterprise feeds), OS CA inheritance (`net.fetch` + `NODE_USE_SYSTEM_CA=1`) and in-app enterprise custom CA trust (`enterprise/tls-ca.ts`), and auxiliary shell pages.

4. **Single Extended Runtime (`primary-runtime`)**
   - Packaging extends one `primary-runtime` tree with locked Python and Node office dependencies from `runtime-packs/agent/requirements.lock` and `runtime-packs/agent/pnpm-lock.yaml` via `scripts/extend-primary-runtime.mjs`; Pro resources (`pro-plugin-manager-guard.cjs`, `workbench-plugin`, `knowledge-plugin`, `pro-overlay.patch.yml`, `bundled-plugins`) are bundled into the app resources directory by `scripts/pro-builder-overlay.mjs`.
