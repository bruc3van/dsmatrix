# DSMatrix user guide

[中文](user-guide.zh.md) | English

This guide covers the desktop client in detail: installing on Linux, local runtime and settings, data and security, importing from a legacy install, background operation and updates, the bundled runtime, and the preset plugin subscription. For an overview and downloads see the [README](../README_EN.md); for company rollouts see the [enterprise deployment guide](enterprise.md).

## Install on Linux x64

**Ubuntu 24.04 installer (DEB, verified on Debian 13):** Download the file ending in `linux-amd64.deb` and run `sudo apt install ./actual-filename.deb` from its folder. Open **DSMatrix** from the application menu or run `dsmatrix`. Installation sets up the launcher, icons and an application-scoped AppArmor profile; FUSE is not required. Quit the client before upgrading with the same command. `sudo apt remove dsmatrix` removes the app while preserving settings and session data.

**Portable AppImage:**

1. Download the package whose filename ends in `linux-x86_64.AppImage`.
2. Place it in `~/Applications/` (create the directory if needed) and keep the original filename.
3. Allow execution in the file's properties, then double-click it. Alternatively, grant executable permission with:

   ```sh
   chmod +x ~/Applications/dsmatrix-*-linux-x86_64.AppImage
   ```

If FUSE 2 is missing, Ubuntu 24.04 users can install `libfuse2t64`, or pass `--appimage-extract-and-run` when launching the AppImage. The `.deb` installer configures sandboxing conditionally based on AppArmor user-namespace restrictions; AppImage automatically falls back to `--no-sandbox` when unprivileged user namespaces are restricted and shows AppArmor guidance in Diagnostics (see [Linux installation and system requirements](development.md#linux-x64)).

On headless Linux machines, the runner CLI also provides managed Web workspace access via `dsmatrix login --server <url>` (device-code auth) and `dsmatrix web`.

The current validation environment is Ubuntu 24.04 under WSL, with X11 and WSLg Wayland checks. Other distributions and full native GNOME/KDE desktop behavior need separate validation; the AppImage format does not establish compatibility with every Linux system. Tray integration, system notifications, and input methods depend on the desktop environment.

**Enterprise mode keyring requirement:** Joining an organisation on Linux requires a working system keyring service (such as GNOME Keyring, KWallet, or a `libsecret`-compatible daemon) to encrypt enterprise credentials. Without an active keyring, the client refuses plaintext fallback and asks you to enable a system keyring first.

## Local runtime and settings

The client runs the bundled official `@deepseek-ai/dsh` runtime (`desktop-host`) against its isolated `~/.dsmatrix/dsh` directory on a loopback address with an OS-assigned port. It does not reuse external CLI or browser instances running on `~/.dsh`, and requires no separate Node.js installation or manual port setup.

Open **Desktop settings** from the sidebar, the tray menu, the macOS/Linux application menu, or with `Cmd+,` on macOS and `Ctrl+,` on Windows/Linux. Personal-mode settings are organised into six horizontal tabs — **General & network**, **Security**, **Runtime**, **Organisation**, **Diagnostics**, and **Updates & about**. In enterprise mode, the sidebar **Enterprise Workbench** exposes five top-level views (**Overview**, **Capabilities**, **Execution & Approvals**, **Knowledge**, and **Settings**), covering account/devices, message channels (personal WeChat binding), cloud workspace handoff, local dedicated computer-node toggle & global emergency-stop hotkey (default `CommandOrControl+Alt+Shift+Escape`), self-service project knowledge bases with chunked uploads & on-demand `@` fetch, and two-tier redacted `.zip` diagnostic bundle export. When changing the network proxy or plugin download source requires restarting the local runtime, settings displays a restart prompt.

### Local security guardrails & trusted allowances

- **Personal mode (5 independent toggles)**: **Desktop settings → Security** provides five toggles: sensitive credential read protection (`protectSensitiveRead`), `.env` file protection (`protectEnvFiles`, covering read, write, and delete), dangerous command blocking (`blockDangerousCommands`), outbound secret leakage prevention (`preventSecretLeakage`), and remote plaintext HTTP prompts (`promptRemotePlaintextHttp`). From security records, you can grant **single-session temporary allowances** or **persistent read-only trusted allowances** (stored in `<clientHome>/security-trusted-allowances.json` with tamper protection; strictly read-only and never relaxes write/delete blocks) for paths, current-workspace `.env` reads, and plaintext HTTP hosts.
- **Enterprise single source of truth**: In enterprise mode, server-issued security policy applies exclusively (`locked: true`) without layering personal guardrail toggles or local trusted allowances; Computer Use (CUA) follows the scene pack's three-state policy (`Disabled` / `Approval required` / `Enabled`).

See the [development guide](development.md#source-setup) for source build and runtime details.

## Data and security

| Data | Default location | Owner |
|---|---|---|
| Desktop settings, command shims, and update downloads | `~/.dsmatrix` | Desktop client |
| Personal conversations, credentials, model settings, and plugins | `~/.dsmatrix/dsh` | Official dsh |
| Enterprise conversations and managed data directory | `~/.dsmatrix/enterprise/dsh` | Enterprise policy |

DSMatrix uses a single dedicated home `~/.dsmatrix` (overridable via `DSMATRIX_HOME`) and keeps personal and enterprise data separate. Packaged builds and enterprise mode ignore external `DSH_HOME` environment overrides so runtime data stays isolated from other local CLI or Web instances; use `DSMATRIX_HOME` to relocate the client data root. The shared `~/.dsh` directory is read only for legacy detection and import.

### Import from legacy DSH Desktop Pro

1. Quit the old client, running `dsh` CLI and Web processes, and plugin installers. Active locks stop the import.
2. Enter the destination mode in DSMatrix and select **Sync legacy data**.
   - **Personal** — Open **Desktop settings → General & network → Personal Data**. The old `~/.bruc3van-dsh-desktop/settings.json` file is required. Choose the isolated or shared directory. The previous data mode determines the default. General settings such as proxy, plugin registry and Python source are merged. If only settings exist, conversations stay intact.
   - **Enterprise** — Join your organisation and sign in first, then open **Enterprise Workbench → Settings → General & network**. Sources are listed in order of preference, starting with the old enterprise directory, followed by the isolated directory and the shared directory. The shared directory requires legacy settings. Current client settings stay intact.
3. Check the source path and estimated size. Choose one source and select **Sync & Restart**. The client restarts, backs up the current directory and replaces its contents. The source stays intact. Backups are listed in settings under `~/.dsmatrix/dsh.backup-<timestamp>` for personal mode or `~/.dsmatrix/enterprise/dsh.backup-<timestamp>` for enterprise mode.
4. Verify conversations, personal skills and plugins. The import removes old managed credentials, skills and policies. The organisation provisions its own resources again. Other permitted plugins are reinstalled using the configured registries. Offline installs retry at the next launch. A notification and the settings page list blocked plugins and failed installs.

An official `~/.dsh` installation alone does not enable import. Once you have verified the data, you can uninstall the old app and remove unneeded directories or backups.

Security controls include:

- Starts the local service through the bundled `desktop-host` runtime and interacts through the Web UI's `/api` interfaces. The one-time preset subscription calls the runtime's own profile initialisation and updates `profiles/desktop`.
- Enables Electron sandboxing and context isolation and disables Node integration.
- Restricts navigation to the current Web UI origin and opens external links in the system browser.
- Ignores environment overrides for update sources, data directories, and connection probes in packaged builds by default, unless unsafe debugging is explicitly enabled.
- Validates update metadata and installer filenames and verifies installer SHA-256.
- Allows capabilities such as file picking and voice input for client-managed local Web UIs; cross-origin frames, USB/HID/serial, geolocation, display capture, and storage escalation are denied by default.
- The preset subscription only writes an index address. The plugin list is fetched only when you open the Discover page, and the client never installs a plugin for you.

Windows installers support system notifications. Linux uses Chromium notifications. Current macOS packages are not fully signed, so notifications fall back to Dock badges, Dock attention, and in-app notices.

Use of this client remains subject to the terms and privacy policies of DeepSeek, model providers, and connected services. Users and those services are responsible for API keys, requests, charges, generated content, and Agent actions on local files and commands.

## Desktop behavior

- Closing the main window keeps the app running; reopen it from the tray or menu bar. On Linux without a tray, launch the installed app or the same AppImage again to restore the window. Use **Application → Quit** in the window menu or `Ctrl+Q` to exit.
- **Restart client** restarts the client-managed local runtime.
- A local Web UI that exits unexpectedly receives a limited number of restart attempts.
- After system resume or a long idle, an invalid page reloads after the service becomes available.
- Uses runtime locks to avoid starting duplicate runtimes on the same `DSH_HOME`. If it cannot safely adopt or stop an old process, it refuses to start a new one.
- If plugins prevent startup, remove the confirmed problematic plugins and retry.

Release builds check GitHub Releases (`dsmatrix-latest.json`) after startup and do not repeat automatic checks within 12 hours. Manual checks are available from settings, the tray, and the macOS/Linux application menu.

The update window shows download, verification, and the next action. Failed downloads can be retried, and downloads can continue after the window closes.

On Windows, after downloading and verifying the installer, the client performs a silent in-place update with a status banner and restarts automatically; per-machine installations prompt for elevation once, and declining elevation or an early installer failure restores the local runtime. On macOS, the client can replace and restart an app installed in a writable directory and attempts to restore the previous app if replacement fails. Updates on both platforms interrupt client-managed local tasks.

On Linux, updates download and verify the current package format (DEB or AppImage), then reveal the file. For DEB, quit the client and run `sudo apt install ./actual-filename.deb`; for AppImage, replace the original file. Tasks keep running during the download. Use **Application → Quit** or `Ctrl+Q` to exit, finish installing the update for your package format, and reopen it. Closing the main window only hides it; it does not quit the client. Verified downloads remain reusable after a client restart.

## Bundled runtime environment

- When starting a local runtime, release builds generate `node`, `dsh`, and `pnpm` command wrappers under `~/.dsmatrix/bin` and append that directory to the runtime's PATH, inherited by Agent commands. User tools already on PATH take priority; the client does not modify the system PATH.
- The `node` command uses Electron's bundled Node.js, and `pnpm` ships with the installer. The client does not bundle `npm` or `npx`. If those commands are needed, install a complete Node.js distribution that includes npm/npx and ensure they are available on the PATH of the client-started runtime.
- The bundled `dsh` wrapper supports plugin management, version queries, and configuration exports. It rejects commands that start another runtime instance, such as `dsh web`.
- At runtime startup, the client clears its internal `ELECTRON_RUN_AS_NODE` setting so ordinary Agent shell commands do not accidentally use Electron's Node mode.
- The app does not use the macOS App Sandbox. Electron's window sandbox is separate from any Agent command sandbox; Agent actions also depend on the runtime's permission policy, sandbox configuration, and operating-system grants.
- The bundled runtime ships with the client and cannot be upgraded separately.
- **Offline Agent Python & office libraries (all 4 platforms: `win-x64` / `mac-arm64` / `mac-x64` / `linux-x64`)**:
  - Installers extend the unified upstream `primary-runtime` with offline `Python 3.12.14`, `Node 24.22.3`, and office/data libraries (Python `defusedxml`, `lxml`, `python-docx`, `openpyxl`, `python-pptx`, `pypdf`, `pdfplumber`, `reportlab`, `Pillow`, `pandas`, `numpy`, `matplotlib`; Node `docx`, `pptxgenjs`, `pdf-lib`, `sharp`, etc.) ready out of the box with no first-launch zip extraction or manual import.
  - **Personal mode**: Switch **Python source** under **Desktop settings → Runtime** between **Prefer local (`local-first`)** (uses local Python 3.10+ when present and not a Windows Store / macOS CLT stub, while keeping bundled office libraries available) and **Prefer built-in (`bundled`)**. If a legacy `<clientHome>/runtimes/agent/` directory remains from an older release, settings offers a one-click cleanup button.
  - **Enterprise mode**: Defaults to `bundled`, or allows opting into bundled office coexistence under **Enterprise Workbench → Settings → Runtime** when the org sets `local-first`; organisations can also deliver 4-platform custom runtime archives verified by SHA-256 into `<clientHome>/runtimes/custom-agent/`.
  - **Diagnostics & known limitations**: Export redacted `.zip` diagnostic bundles (anonymous or IT troubleshooting tier, including the last 3 days of redacted guardrail events) from **Diagnostics**. Desktop installers omit LibreOffice (`soffice`) and Poppler (`pdftoppm`) (both are included in cloud workspace and runner containers); the runtime directory is read-only under sandboxing so `pip install` cannot modify it; matplotlib's first run builds its font cache in the temp directory.

See [Desktop client architecture](desktop-client-architecture.md) and the [development guide](development.md) for implementation details.

## Preset plugin subscription

Official DSH ships a Custom plugin market (the **Discover** tab on the Plugins page), but it is off by default and has no index sources. The first time the client starts a local runtime, it does two things for you:

1. turns on the Custom plugin market;
2. adds the index `https://dsh-market-pro.com/index.json`.

You can then browse, filter, and install plugins under **Plugins** → **Discover**; installation is done by the official plugin manager.

The index comes from [awesome-dsh-plugin-pro](https://github.com/bruc3van/awesome-dsh-plugin-pro): repositories tagged `dsh-plugin` are collected daily, maintainers verify eligibility, exclude archived, disabled, and ineligible projects, and publish curated subscription entries ranked by stars. Counts follow source updates. **Being listed is not a security endorsement; review the source and permissions before installing.**

Rules:

- **Added once.** Once on first initialization of the personal data directory (`~/.dsmatrix/dsh`). If you remove the subscription or turn the Custom plugin market off, the client does not add it back.
- **Your configuration wins.** If the profile already configures the Custom plugin market, the client changes nothing.
- The edits are the bundle list in `~/.dsmatrix/dsh/profiles/desktop/package.json` and one commented block appended to `cordis.patch.yml`; existing content and comments are kept as they are.

**Bundled plugin marketplace & upgrading:** the installer bundles [DSH Market Pro](https://github.com/bruc3van/dsh-market-pro) (`dsh-market-pro`). When the client starts the local service it seeds the market into the desktop profile and registers its exact version as a profile dependency, so it appears in the official **Plugins → Installed** list and supports official update checks, upgrades, disabling, and uninstalling. Client upgrades update copies still owned by the client; once you upgrade it through the official plugin manager, ownership transfers to you and the client will not overwrite or downgrade it. If you disable or uninstall it from the official Plugins page, the client respects that across restarts; reinstall it from Plugins or toggle the switch off and back on under **Desktop settings → General & network → Plugin market & download source** to restore the bundled copy. To opt out, turn that switch off and the next client-managed launch removes the client-owned copy. Legacy `safer-dsh-market` is not carried into DSMatrix automatically; if present manually, uninstall it from the Plugins page first so it does not block DSH Market Pro.
