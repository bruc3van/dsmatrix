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

If FUSE 2 is missing, Ubuntu 24.04 users can install `libfuse2t64`. Alternatively, pass `--appimage-extract-and-run` when launching the AppImage. If double-clicking opens no window, run the file from a terminal to see the error. For user-namespace or Chromium sandbox restrictions, follow the [Linux installation and system requirements](development.md#linux-x64) to configure AppArmor. The client requires renderer sandboxing.

The current validation environment is Ubuntu 24.04 under WSL, with X11 and WSLg Wayland checks. Other distributions and full native GNOME/KDE desktop behavior need separate validation; the AppImage format does not establish compatibility with every Linux system. Tray integration, system notifications, and input methods depend on the desktop environment.

**Enterprise mode keyring requirement:** Joining an organisation on Linux requires a working system keyring service (such as GNOME Keyring, KWallet, or a `libsecret`-compatible daemon) to encrypt enterprise credentials. Without an active keyring, the client refuses plaintext fallback and asks you to enable a system keyring first.

## Local runtime and settings

The client runs the bundled official `@deepseek-ai/dsh` runtime (`desktop-host`) against its isolated `~/.dsmatrix/dsh` directory on a loopback address with an OS-assigned port. It does not reuse external CLI or browser instances running on `~/.dsh`, and requires no separate Node.js installation or manual port setup.

Open **Desktop settings** from the sidebar, the tray menu, the macOS/Linux application menu, or with `Cmd+,` on macOS and `Ctrl+,` on Windows/Linux. Settings are organised into six horizontal tabs — **General & network**, **Security**, **Runtime**, **Organisation**, **Diagnostics**, and **Updates & about** — covering personal data and legacy import, the built-in plugin market, network proxy (System / No Proxy / Custom), plugin download source, local security toggles, Python & office runtime, organisation onboarding, and client updates. When changing the network proxy or plugin download source requires restarting the local runtime, the settings page displays a restart prompt.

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
   - **Enterprise** — Join your organisation and sign in first, then open **Enterprise Workbench → Client Settings**. Sources are listed in order of preference, starting with the old enterprise directory, followed by the isolated directory and the shared directory. The shared directory requires legacy settings. Current client settings stay intact.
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
- **Offline Agent Python & office libraries (Windows x64 / macOS Apple Silicon)**:
  - In personal mode, when no usable local Python 3.10+ is found (or only Windows Store / macOS CLT stubs exist), the client automatically imports the built-in Python 3.12 and office libraries in the background after the window opens. If a local Python 3.10+ is already installed, nothing is imported automatically; if it lacks office libraries, switch **Python source** to **Prefer built-in** under **Desktop settings → Runtime**.
  - **Desktop settings → Runtime** shows Python status, office library availability, pack version and origin, and actions to **Import runtime pack** (signed packs only), **Repair**, and **Remove** (which disables auto-import). To copy a full environment and diagnostics summary, open **Desktop settings → Diagnostics & troubleshooting**.
  - **Do not extract runtime zip files manually in Finder or File Explorer** — that attaches macOS quarantine attributes or Windows MOTW markers; always import through Desktop settings.
  - **Known limitations**: LibreOffice (`soffice`) and Poppler (`pdftoppm`) are not bundled; the runtime directory is read-only under the sandbox so Agent commands cannot `pip install` extra packages offline; macOS Intel (x64) and Linux installers do not bundle the offline office-library Python pack; matplotlib's first run builds its font cache in the temp directory and may take a few extra seconds.

See [Desktop client architecture](desktop-client-architecture.md) and the [development guide](development.md) for implementation details.

## Preset plugin subscription

Official DSH ships a Custom plugin market (the **Discover** tab on the Plugins page), but it is off by default and has no index sources. The first time the client starts a local runtime, it does two things for you:

1. turns on the Custom plugin market;
2. adds the index `https://dsh-market-pro.com/index.json`.

You can then browse, filter, and install plugins under **Plugins** → **Discover**; installation is done by the official plugin manager.

![After the first launch, the Plugins page's Discover tab already lists the curated plugins](images/dsh-desktop-discover.png)

The index comes from [awesome-dsh-plugin-pro](https://github.com/bruc3van/awesome-dsh-plugin-pro): repositories tagged `dsh-plugin` are collected daily, maintainers verify eligibility, exclude archived, disabled, and ineligible projects, and publish curated subscription entries ranked by stars. Counts follow source updates. **Being listed is not a security endorsement; review the source and permissions before installing.**

Rules:

- **Added once.** Once on first initialization of the personal data directory (`~/.dsmatrix/dsh`). If you remove the subscription or turn the Custom plugin market off, the client does not add it back.
- **Your configuration wins.** If the profile already configures the Custom plugin market, the client changes nothing.
- The edits are the bundle list in `~/.dsmatrix/dsh/profiles/desktop/package.json` and one commented block appended to `cordis.patch.yml`; existing content and comments are kept as they are.

**Bundled plugin marketplace & upgrading:** the installer bundles [DSH Market Pro](https://github.com/bruc3van/dsh-market-pro) (`dsh-market-pro`). When the client starts the local service it seeds the market into the desktop profile and registers its exact version as a profile dependency, so it appears in the official **Plugins → Installed** list and supports official update checks, upgrades, disabling, and uninstalling. Client upgrades update copies still owned by the client; once you upgrade it through the official plugin manager, ownership transfers to you and the client will not overwrite or downgrade it. If you disable or uninstall it from the official Plugins page, the client respects that across restarts; reinstall it from Plugins or toggle the switch off and back on under **Desktop settings → General & network → Plugin market & download source** to restore the bundled copy. To opt out, turn that switch off and the next client-managed launch removes the client-owned copy. Legacy `safer-dsh-market` is not carried into DSMatrix automatically; if present manually, uninstall it from the Plugins page first so it does not block DSH Market Pro.
