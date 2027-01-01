# DSMatrix

[中文](README.md) | English

**Open-source enterprise desktop client and self-hosted management platform based on DeepSeek Harness (`dsh`).**  
Provides unified identity authentication, server-side LLM and remote MCP proxies, periodic quota governance, an enterprise knowledge base, scene-pack distribution (skills, plugins, tool and computer-use policies), cloud Web workspaces and virtual desktops, autonomous execution nodes and scheduled tasks, a multi-platform IM long-connection gateway, an offline Python runtime, optional three-admin separation, intranet update hosting with a download portal, and tamper-evident chained audit logs. On machines without an organisation config, the same installer runs directly as a personal desktop client.

[Community Group](#community-group) · [Target Organisations](#target-organisations--use-cases) · [Architecture](#architecture--editions) · [Enterprise Deployment & AI-Assisted Setup](#enterprise-deployment--onboarding) · [Hardware Edition (Pre-order)](#open-source-community-hardware-edition-pre-order) · [Download & Personal Use](#download--personal-use) · [Prerequisites & Known Limitations](#prerequisites--known-limitations) · [Documentation & Support](#documentation--support)

![DSMatrix management console overview](docs/images/console-overview-en.png)

---

## Community Group

Scan the QR code in WeChat to join the **DSMatrix Community Group** for self-hosting tips, scene-pack setups, office IM integrations, and feedback:

<img src="docs/images/wechat-group-qr.jpg" alt="DSMatrix WeChat Group" width="220" />

> WeChat group QR codes are valid for 7 days (until Jan 7). If expired, open a [GitHub Issue](https://github.com/bruc3van/dsmatrix/issues) or email [brucevan@foxmail.com](mailto:brucevan@foxmail.com) for a fresh invite.

---

## Target Organisations & Use Cases

DSMatrix is built for organisations with clear requirements around data security, predictable cost, and company-wide rollout, including research institutes, public-sector agencies, state-owned enterprises, and private companies.

| Organisational Need | How DSMatrix Addresses It |
|---|---|
| **Adopting agent harnesses with strict self-hosting and data residency**<br>Teams recognize the productivity gains of harness tools such as WorkBuddy and DeepSeek Harness (`dsh`), and require prompts, skill libraries, usage records, and audit logs to remain on internal servers and databases | Core stack open-sourced under the [DSMatrix Open Source License](LICENSE) (modified Apache-2.0; [中文版](LICENSE.zh.md)) with air-gapped self-hosting. The management server image bundles 74 MIT / Apache-2.0 open-source skills offline and supports internal hosting of desktop installers, Python runtimes, and plugin registries without external SaaS dependencies. |
| **Rolling out to non-technical roles without per-machine setup**<br>Manually configuring Node.js, Python, office libraries, and API keys on every employee workstation is difficult to scale, and ad-hoc third-party downloads introduce security risks | Distribute one unified installer (bundling a pinned official `@deepseek-ai/dsh` runtime, plus offline `Python 3.12.14`, `Node 24.22.3`, and office libraries across all four platforms: `win-x64` / `mac-arm64` / `mac-x64` / `linux-x64`), with custom org branding and server-hosted mandatory upgrades. Employees sign in once to enter their role-scoped **Enterprise Workbench**. |
| **Controlling agent tool permissions for everyday staff**<br>Deploying agents across general office roles requires preventing unintended shell commands, network scans, risky scripts, or credential leaks | Layer role-based Scene Packs across everyone, departments, and individuals to enforce tool policies (**Office Safe** blocks shell/terminal tools; **Strict** also intercepts code execution), paired with server-held upstream keys, concurrent device caps, idle session timeouts, and tamper-evident audit logs. |
| **Controlling total cost compared to per-seat commercial subscriptions**<br>Per-seat pricing on closed products such as WorkBuddy scales steeply, while individual employee reimbursements obscure spend and leave keys unrevoked after offboarding | Personal Mode and single-organisation self-hosting with DSMatrix branding intact are free with zero seat licensing. Organisations procure upstream or self-hosted models centrally by actual usage, issue revocable per-device gateway keys, enforce 4-tier periodic quotas (with optional fallback downgrade), and export UTF-8 CSV reports for finance reconciliation. |

---

## Architecture & Editions

DSMatrix consists of two independently versioned components that work together:

- **Desktop Client (tags `v*`)**: Built on the upstream `deepseek-harness` official desktop base, bundling a pinned official `@deepseek-ai/dsh` runtime so workstations need no separate Node.js or `dsh` CLI installation, with an isolated data home at `~/.dsmatrix`; headless Linux environments also ship with `dsmatrix login` / `dsmatrix web` managed Web CLI commands.
- **Management Server, Web Console & Execution Containers (tags `console-v*`)**: Self-hosted backend (`apps/server`) and single-page admin console (`apps/console`) handling directory sync, policy composition, proxy gateways, metering, package hosting, and audit logging, accompanied by optional container images for the orchestrator (`dsmatrix-orchestrator`), cloud Web workspaces (`dsmatrix-web`), cloud virtual desktops (`dsmatrix-virtual-desktop`), isolated browser pool (`dsmatrix-browser-pool`), headless runners (`dsmatrix-runner`), and decoupled IM long-connection gateway (`dsmatrix-im-gateway`)—7 dual-arch images in total, all running as non-root `10001:10001`.

In an [intranet deployment](docs/enterprise.md#intranet-architecture), administrators assign models, skills and tools by role. When employees sign in with their work accounts, the desktop client syncs their settings automatically. Employees never need to enter upstream API keys.

[![DSMatrix intranet architecture. Administrators set permissions in the console. Desktop clients access internal models and MCP services through the management server.](docs/images/dsmatrix-architecture-en.png)](docs/images/dsmatrix-architecture-en.png)

### Organisation Mode vs. Personal Mode

| Dimension | Organisation Mode | Personal Mode |
|---|---|---|
| **UI & Branding** | Native sidebar **Enterprise Workbench** (Overview, Tasks & Approvals, Knowledge, Capabilities, plus Settings) with custom org name, app title, nav label, and live-synced logo across desktop and `/app/` cloud workspaces | Default **Desktop Settings** panel on top of the official Web UI |
| **Auth & Onboarding** | Feishu (Lark) / DingTalk / WeCom / OIDC SSO / three-state password policy, device-code login, or signed offline `managed.json` | Enter your own API key, or attach to a local / custom server URL |
| **Models & MCP** | Central Model Library and remote Streamable HTTP MCP proxy with server-held upstream keys, per-device keys, and gateway hard DLP | Personal API keys and local or custom MCP servers |
| **Skills & Plugins** | 19 department & office IM templates, 70 curated open-source preset skills, 4 bundled office document skills, batch folder import, multi-file script skill submissions, and in-chat `/company-skill` review; 4-tier plugin policies and internal `.tgz` hosting | Preset curated plugin index subscription and bundled [DSH Market Pro](https://github.com/bruc3van/dsh-market-pro) |
| **Knowledge Base** | Department & project spaces, nested folder trees, content-addressed deduplication, cross-space full-text search & Agent tools, resumable chunked upload & CAS instant upload, auto-sync file limits & on-demand `@` fetch, per-space quotas and retention, folder/file ACLs, self-service project spaces, and cross-space move | Local workspace files |
| **Cloud Workspaces & Execution** | `/app/` cloud Web workspaces, cloud virtual desktops with timed HTML5 noVNC takeover, isolated browser pool, department headless runners & desktop dedicated node mode, service accounts, 7 schedule rule types, remote approvals, and artifact archiving | Interactive local execution only |
| **Multi-Platform IM** | Isolated IM long-connection gateway for Feishu/Lark, DingTalk, WeCom, and personal WeChat (iLink), supporting group/DM dispatch, inbound image & whitelisted document attachments, interactive questions, and slash-command approvals | No server-side IM gateway |
| **Python Runtime & Updates** | Extended offline `primary-runtime` (`Python 3.12.14`, `Node 24.22.3`, and office libraries) bundled across all 4 platforms (defaults to `bundled` in org mode with `local-first` coexistence switching and 4-platform custom runtime delivery); server-hosted installers, unauthenticated download portal (Range resume and rate limits), Ed25519-signed intranet HTTP updates, and mandatory upgrades | Same offline `Python 3.12.14` and office libraries across all 4 platforms, with local-first / bundled switching |
| **Quotas, Security & Audit** | Unified 4-tier periodic quotas for models and MCPs, limit blocking or downgrade, CSV export; three-state CUA policy, optional three-admin separation, device concurrency caps, idle timeout, in-app private CA trust, and chained audit logs | Local security guardrails (with independent `.env` protection toggle), single-session temporary allowlist, and persistent read-only trusted allowances; no centralized quotas or audit |
| **Data Directory** | Dedicated organisation directory `~/.dsmatrix/enterprise/dsh`, governed by org Personal Mode Policy | Dedicated personal directory `~/.dsmatrix/dsh` |

---

## Enterprise Capabilities

### 1. Native Enterprise Workbench & Live Branding

In organisation mode, both the desktop client and `/app/` cloud Web workspaces mount the **Enterprise Workbench** into the official Web UI sidebar with 4 primary views (**Overview**, **Tasks & Approvals**, **Knowledge**, and **Capabilities**) plus a header **Settings** entry, govern Computer Use (CUA) with a three-state scene-pack policy (**Disabled** / **Approval required** / **Enabled**), and hide personal API key onboarding and model editing:

- **Overview & Self-Service**: Displays assigned profiles, available models, restricted tools, periodic quota progress, cloud workspace status, and 3 quick-jump status cards (**Security**, **Runtime**, **Account & Organisation**) covering active protection rules, signed-in devices (with self-service removal of stale devices), and local password changes.
- **Capabilities, Tasks & Approvals**: Search, browse, and toggle company Skills, MCP servers, and plugins under **Capabilities** (including employee skill submissions); inspect online physical/cloud execution nodes, dispatch remote runs, track cursor-paginated run logs and downloadable outputs, resolve redacted tool approvals / interactive questions / timed takeovers, and manage personal IM bindings under **Tasks & Approvals**.
- **Status Banner & Branding Hot-Sync**: Displays an actionable footer banner during offline grace periods, config issues, or blocking quota exhaustion. Saving organisation name, app title, nav label, and sanitized logo under **Branding & Personalization** hot-syncs page titles and favicons to online desktop clients and `/app/` cloud Web workspaces without a restart.

![Desktop client native Enterprise Workbench](docs/images/dsmatrix-workbench.png)

### 2. Scene Packs, Skill Library & Tool Policies

- **Profile Composition & Distribution**: Group models, MCP servers, plugin policies, skills, tool policies, and Agent Python runtime policies into Scene Packs assigned to everyone, departments (inheriting sub-departments), or individuals. Supports version rollback, soft archiving, and optimistic locking. Online devices converge quickly over long-polling and continue operating within a grace window when offline.
- **19 Preset Department & IM Templates**: Covers All-Staff Baseline (1), Office IM CLI Suites (Feishu / DingTalk / WeCom official open-source CLIs, 3), Function Departments (Admin / HR / Finance / Legal / Procurement, 5), Business Departments (Sales / Marketing / Customer Service / Operations, 4), and Product & Tech (Product / Design / Engineering / QA / IT Ops / Data, 6). Templates match department trees by keyword and select default models from real catalog capability fields.
- **Air-Gapped Open-Source Skill Library & Script Submissions**: The server image bundles 4 official Anthropic Office skills (Word / Excel / PPT / PDF) and 70 curated open-source skills (MIT / Apache-2.0, pinned upstream commits with SHA-256 manifests) for zero-internet activation. Supports batch folder uploads and employee submission review queues with `.zip`, local folder, and inline edit modes (up to 200 files, 512 KB per file, 2 MB total text), automatic filtering of build/secret files, and hardcoded-secret blocking; in server mode, `/company-skill` and `dsmatrix_company_skill` enable in-chat validation and approval-gated submission, while the console review modal renders multi-file previews, static risk indicators, and `.zip` offline audit downloads.
- **Three-Tier Tool Policies**:
  - `standard`: Keeps shell, terminal, and code execution enabled (for technical roles and IM CLI workflows).
  - `office`: Disables `bash`, `pwsh`, and terminal tools while keeping code execution enabled.
  - `strict`: Disables shell, terminal, and code execution, leaving reading, writing, and search.

### 3. Model Library, Remote MCP Proxy, Plugin Hosting & Unified Quotas

- **Model Proxy Gateway**: Connects to any OpenAI-compatible upstream or LiteLLM with centralized context window, max output tokens, input modalities (`text` / `image`), reasoning efforts, and pricing metadata. Rejects unlisted models and protects active models referenced by profiles or fallbacks from deletion.
- **Remote Streamable HTTP MCP Proxy**: The add-MCP modal includes an inline JSON snippet importer supporting Claude Desktop / Cursor `mcpServers` JSON (including Markdown code fences), multi-server switcher pills, one-click batch import, and warnings for unsupported transports (such as legacy SSE), with per-profile scoping. When proxied through the server, upstream URLs and headers remain encrypted on the server while devices call `/mcp/<mcpId>` using per-device keys, preserving JSON/SSE streaming, `Mcp-Session-Id`, and tamper-proof identity HTTP headers rendered from member attributes and OIDC claims.
- **Internal Plugin Market & 4-Tier Policies**: Hosts uploaded `.tgz` packages on a built-in read-only npm registry alongside custom org/profile internal mirrors. Profiles support `exact` (pinned required), `min` (minimum required), `seed` (pre-installed once), and `manual` (opt-in from Workbench) policies. Index URLs use 24-hour rotating signed tokens, and disabling a risky plugin uninstalls it across online devices.
- **Unified Quotas & Reconciliation**: One quota engine governs model calls (cost / tokens / requests, with hard block or automatic downgrade to a fallback model) and proxied MCP calls (counting `tools/call` only; `initialize` and `tools/list` are exempt) across 4 scopes (org, department tree, member default, member override) and 5 windows (per-minute, rolling 5-hour, daily, weekly, monthly). Both model and MCP usage support status filters and UTF-8 CSV export.

### 4. Offline Python Runtime & Hosted Client Updates

- **Offline Python & Office Libraries**: Desktop installers across all 4 platforms (`win-x64`, `mac-arm64`, `mac-x64`, `linux-x64`) extend upstream `primary-runtime` with offline `Python 3.12.14`, `Node 24.22.3`, and office/data libraries (Python `defusedxml`, `lxml`, `python-docx`, `openpyxl`, `python-pptx`, `pypdf`, `pdfplumber`, `reportlab`, `Pillow`, `pandas`, `numpy`, `matplotlib`; Node `docx`, `pptxgenjs`, `pdf-lib`, `sharp`, etc.); cloud workspace and headless runner containers additionally include LibreOffice and Poppler.
- **Runtime Policy & Intranet Hosting**: Organisation mode defaults to `bundled` (built-in Python runtime), while profiles can switch to `local-first` (prefers local Python 3.10+ with optional end-user coexistence for the 5 bundled office libraries). The server exposes `/admin/api/runtime-packs` uploads for all 4 platforms and authenticated `/v1/runtime-packs` streaming downloads, reporting per-device runtime policy and office dependency readiness under **Endpoints & workspaces → Local devices**.
- **Hosted Client Releases, Download Portal & Mandatory Upgrades**: Upload installers per platform (default limit `512 MiB`, configurable up to `2048 MiB`), deduplicate by SHA-256, track platform coverage, and publish or roll back versions. Optionally enable the unauthenticated download portal (`/download` and `/download/latest/:platform`) with HTTP `Range` resume (`206` / `416`), concurrency caps, and live-tunable per-connection/total bandwidth rate limits; draft and archived installers require admin authentication. Organisations switch between **Server-hosted (air-gapped intranet)** and **Official GitHub Releases**, with Ed25519-signed manifests enabling verified same-origin intranet HTTP updates and mandatory upgrades for `v2.0.6+`, plus two-stage background download and non-modal optional update windows.
- **In-App Enterprise Private CA Trust**: When `DSMATRIX_TLS_CA_FILE` is configured on the server, clients joining via `#key=` enrollment links fetch and verify `/v1/tls-ca`, trusting the root CA strictly within the client session and Host/plugin subprocesses without modifying the OS trust store.

### 5. Enterprise Knowledge Base

- **Knowledge Bases, Folder Trees, Cross-Space Move & Safe Preview**: Create department and project knowledge bases, manage nested folders (multi-level creation, inline rename, cross-space move for files and folders with automatic ACL and profile reference updates), drag-and-drop file/folder uploads, unified safe previews (1 MB UTF-8 truncation notice for text, 20 MB images, 50 MB PDFs), and review employee contribution queues. Content is deduplicated on disk (`knowledge-blobs/<tenant>/<sha256>`).
- **Cross-Space Full-Text Search, Chunked Upload & On-Demand Sync**: Built-in PostgreSQL GIN / SQLite FTS5 cross-space full-text search (extracting UTF-8 text and OpenXML/ZIP64 document bodies) exposed to agents via `dsmatrix_kb_search`, `dsmatrix_kb_list`, and `dsmatrix_kb_read` (with on-demand materialization and byte-range reads); supports resumable chunked uploads for files over 8 MB with permission-checked CAS instant upload, 120-second signed tickets for HTTP Range streaming downloads, and tenant/space-level auto-sync file size thresholds (`autoSyncMaxFileBytes`) so oversized or unsubscribed optional files materialize on demand from the sidebar or `@` mentions.
- **Quotas, Auto-Retention & Volume Monitoring**: Configure per-knowledge-base storage quotas and document expiration (`1–3650` days with scheduled soft deletion and audit events). The server checks free capacity on the `DSMATRIX_KNOWLEDGE_DIR` mount via `statfs` and raises warnings below 10% or 1 GB.
- **Folder/File ACLs, Self-Service Project Spaces & Unified Permissions**: Access rules use `path_prefix` to grant `read`, `maintain`, or `manage` permissions across everyone, department trees, users, or profiles down to individual files. Supports self-service project knowledge base creation and member management across both client and console, with unified folder-sharer permission endpoints and parent-folder boundary enforcement. Desktop clients sync incrementally with isolated `kb-dsmatrix-*` tokens and local hardlink/CoW deduplication.

### 6. Identity Auth, Session Controls & Audit

- **Flexible Sign-In & Anti-Lockout**: Supports Feishu / DingTalk / WeCom directory sync & SSO, any OIDC provider, CSV user import (with optional random initial passwords and distribution sheets), and a three-state password policy (**Off / Admins only / Everyone**). Removing the final password fallback requires at least one active admin to have completed a real sign-in against the current SSO config.
- **Optional Three-Admin Separation**: Enabling `three_admin_mode` splits administrative duties into mutually exclusive System Admin (`sysadmin`), Security Admin (`secadmin`), and Security Auditor (`auditor`) roles. Privileged accounts cannot be auto-claimed across external identity providers, and `admins_only` mode blocks auditors and delegated KB managers from local password sign-in.
- **Device Concurrency & Idle Timeout**: Cap simultaneous signed-in devices per user (default `1`, configurable `1–100` or unlimited) by evicting the oldest device or rejecting new sign-ins. Configure org-wide idle timeouts (`15–1440` minutes); only real user activity and LLM/MCP requests renew sessions while background polling does not.
- **Credential Hardening & Chained Audit**: Every enrolled device uses a unique gateway key. macOS probes keychain access silently and halts sign-in on denial; non-macOS platforms fail closed by default; plugin policy caches are integrity-signed. Admin actions and endpoint tool denials are recorded in a tamper-evident hash-chained audit log with read-only auditor views, filtering, and CSV / hash-chained JSON exports.

### 7. Cloud Workspaces, Autonomous Execution Nodes & Multi-Platform IM

- **Cloud Web Workspaces, Virtual Desktops & Isolated Browser Pool**: `@dsmatrix/orchestrator` (supporting both Docker and Kubernetes drivers) provisions isolated `/app/:workspaceId/` cloud Web workspaces on demand with zero desktop installation, supporting one-click handoff from desktop chats to the cloud, in-place auto-escalation to cloud virtual desktops (`dsmatrix-virtual-desktop`) with automatic resume, idle demotion, and an isolated browser pool (`dsmatrix-browser-pool`) behind an SSRF/DLP-enforced egress proxy; login or CAPTCHA interruptions open a CSP-hardened, audited, time-limited HTML5 noVNC takeover session.
- **Autonomous Execution Nodes, Service Accounts, Schedules & Remote Approvals**: Deploy department-scoped headless runners (`dsmatrix-runner`) or opt desktop workstations into dedicated computer node mode (with everyday workstation `approval-required` protection and a global emergency-stop latch); includes owner-bound service accounts, org and personal scheduled tasks across 7 rule types (with optimistic-lock conflict checks and automatic KB artifact archiving), run-scoped dual-branch gateway isolation, and remote tool approvals/questions with redacted payloads and screenshots.
- **Multi-Platform IM Long-Connection Gateway & ChatOps**: The isolated `dsmatrix-im-gateway` service (zero third-party protocol dependencies) connects natively to WeChat (iLink QR & long-polling), WeCom AI Bot (WSS), Feishu/Lark (WebSocket), and DingTalk (Stream) while preserving enhanced webhook endpoints; supports serialized group/DM queues, inbound images and 11 whitelisted document formats (PDF/DOCX/XLSX/PPTX/TXT, etc.), structured multi-question replies, dual-track card & slash-command decisions (`/approve`, `/reject`, `/answer`, `/resume`, `/cancel`), and full outbound DLP redaction.

<details>
<summary>Expand more console and workbench screenshots</summary>

| Module | Screenshot |
|---|---|
| Branding & Personalization | ![Console Branding & Personalization with live sidebar preview](docs/images/console-branding.png) |
| Workbench Capabilities Center | ![Enterprise Workbench unified Capabilities center for Skills, MCP, and Plugins](docs/images/dsmatrix-workbench-plugins.png) |
| Workbench Tasks & Approvals | ![Enterprise Workbench Tasks & Approvals with pending tool approval, cloud workspaces, and run history](docs/images/dsmatrix-workbench-execution.png) |
| Desktop Settings (Personal Mode) | ![Personal mode Desktop Settings with horizontal navigation tabs](docs/images/dsmatrix-desktop-settings.png) |
| Desktop Security & Privacy | ![Desktop Security & Privacy controls with standalone .env protection and persistent trusted allowances](docs/images/dsmatrix-security.png) |
| Console Security & Leak Protection | ![Console Cloud Leak Protection and Default Client Security Rules](docs/images/console-security-policy.png) |
| 19 Scene-Pack Templates | ![19 preset enterprise department and office IM scene-pack templates](docs/images/console-templates.png) |
| Skill Library & Office Core | ![Company Skill Library with bundled Safe Office Core](docs/images/console-skills.png) |
| Preset Open-Source Skills | ![Browse, preview, and import from the curated open-source preset skill catalog](docs/images/console-preset-skills.png) |
| MCP Library & Server Proxy | ![MCP library and server proxy configuration](docs/images/console-mcps.png) |
| MCP Usage & Latency | ![MCP usage analytics and breakdown](docs/images/console-mcp-usage.png) |
| Unified Quotas | ![Unified model and MCP quota management](docs/images/console-quotas.png) |
| Devices & Agent Runtime | ![Enrolled devices and endpoint Agent runtime status (v2.3.0 / bundled Python 3.12.14)](docs/images/console-devices.png) |
| Cloud Workspaces & Virtual Desktops | ![Console cloud Web workspaces and virtual desktop session management](docs/images/console-workspaces.png) |
| Multi-Platform IM Gateway | ![Multi-platform IM long-connection bots and personal WeChat bindings](docs/images/console-im-bindings.png) |
| Autonomous Scheduled Tasks | ![Enterprise scheduled tasks, triggers, and run status](docs/images/console-schedules.png) |
| Headless Execution Runners | ![Department headless runner pool, concurrency limits, and label routing](docs/images/console-runners.png) |
| Enterprise Knowledge Base | ![Enterprise knowledge base folder tree, quotas, and ACLs](docs/images/console-knowledge.png) |
| Hosted Client Updates | ![Hosted client installers and mandatory upgrade policy](docs/images/console-updates.png) |
| Client Download Portal | ![Unauthenticated intranet client download portal](docs/images/console-download-portal.png) |
| Members & Org Tree | ![Members and organisation directory tree](docs/images/console-members.png) |
| Identity & Password Auth | ![Identity providers and standalone password authentication](docs/images/console-identity.png) |
| Device Caps, Idle Timeout & Three-Admin | ![Per-user device concurrency limit, idle session timeout, and three-admin governance](docs/images/console-security.png) |
| Runtime Config Inspector | ![Read-only server runtime configuration, protocol version, outbound policy, and execution planes](docs/images/console-runtime-config.png) |

</details>

---

## Enterprise Deployment & Onboarding

DSMatrix supports **Server Mode** (recommended for full console and gateway governance) and **File Mode** (zero-server static distribution via signed `managed.json`). Full setup details are in the [Enterprise Deployment Guide](docs/enterprise.md).

This [offline deployment](docs/enterprise.md#offline-deployment) runs on a single Linux x86-64 host. Administrators configure an HTTPS reverse proxy on the host and start DSMatrix and PostgreSQL with Docker Compose.

[![DSMatrix offline deployment. A reverse proxy forwards requests to the local server. PostgreSQL stores records and a separate volume stores files.](docs/images/dsmatrix-deployment-en.png)](docs/images/dsmatrix-deployment-en.png)

### Option 1: AI-Native Deployment (Stage Files & Client Locally, Let Harness Deploy the Server)

For intranet or air-gapped environments where servers cannot reach GitHub or public registries, download the required files in advance, place them in a local folder, and let DeepSeek Harness deploy directly from that workspace:

1. **Stage a Local Deployment Folder**: Download and transfer the following files into one folder on the admin workstation (for example, `dsmatrix-deploy/`):
   - The DSMatrix desktop installer for your OS;
   - The extracted repository archive (containing `docs/enterprise.md`, `deploy/docker-compose.yml`, and `deploy/.env.example`);
   - If the target server cannot pull public container images, export offline image tarballs on an internet-connected machine and copy them into the same folder:
     ```bash
     docker pull ghcr.io/bruc3van/dsmatrix-server:latest
     docker pull postgres:16-alpine
     docker save -o dsmatrix-server.tar ghcr.io/bruc3van/dsmatrix-server:latest
     docker save -o postgres-16-alpine.tar postgres:16-alpine
     ```
2. **Install Personal Mode & Open the Folder**: Install DSMatrix, configure an available model API (an internal model endpoint or personal API key), and open the staged deployment folder as your workspace.
3. **Assign the Deployment Task**: Prompt Harness inside DSMatrix to deploy from the local workspace files (for a remote intranet Linux server, configure SSH access from the admin workstation beforehand, and review each command/file approval prompt):
   ```text
   Deploy the self-hosted DSMatrix management server using the files already in this workspace (do not rely on GitHub or internet access):
   1. Read docs/enterprise.md, deploy/docker-compose.yml, and deploy/.env.example in this workspace;
   2. Check Docker and Docker Compose on the target environment (local machine or SSH host <user@host>); if offline .tar image archives are present in the workspace, transfer and run docker load, and replace build: in the server service of docker-compose.yml with the loaded image;
   3. Copy deploy/.env.example to deploy/.env, generate random 32+ character values for DSMATRIX_SERVER_SECRET, POSTGRES_PASSWORD, and DSMATRIX_BOOTSTRAP_TOKEN, and set DSMATRIX_PUBLIC_URL to my target intranet URL;
   4. Start PostgreSQL and the DSMatrix server, verify /healthz and /console/ respond normally, and summarize the console URL, bootstrap token, and secret paths I need to back up.
   ```
4. **Initialize and Roll Out**: Open the `/console/` URL returned by Harness to complete the three-step setup wizard, then distribute the client installer and enrollment link to employees. The admin workstation can enroll into the same organisation afterward.

### Option 2: Single-Host Local Trial (Docker Desktop)

Recommended for evaluating the full console, scene packs, and client onboarding on a Windows or macOS workstation without installing Node.js or configuring PostgreSQL manually:

1. Install and start [Docker Desktop](https://www.docker.com/products/docker-desktop/).
2. Configure local trial variables under `deploy/` and start PostgreSQL and the management server:
   ```bash
   cd deploy
   cp .env.example .env
   # Edit .env for local evaluation:
   #   DSMATRIX_PUBLIC_URL=http://127.0.0.1:8080
   #   DSMATRIX_SERVER_SECRET=<32+ random characters>
   #   POSTGRES_PASSWORD=<database password>
   #   DSMATRIX_BOOTSTRAP_TOKEN=<one-time setup token>
   #   DSMATRIX_DEV_LOGIN=1   # Optional for local trial only; keep disabled in production
   docker compose up -d --build
   ```
3. Open `http://127.0.0.1:8080/console/` in your browser to initialize the console and enroll your local DSMatrix client. Stop the stack afterward with `docker compose down`.

### Option 3: Production Server Deployment (Docker Compose + PostgreSQL)

For production Linux servers, generate a minimal `.env` with the interactive helper `deploy/init-env.sh` and launch [deploy/docker-compose.yml](deploy/docker-compose.yml) (keep `DSMATRIX_DEV_LOGIN` disabled, point `DSMATRIX_PUBLIC_URL` to your HTTPS reverse proxy, and back up `DSMATRIX_SERVER_SECRET` alongside the `server-data` and `postgres` volumes):

```bash
cd deploy
./init-env.sh --profiles core
# Optionally combine cloud workspaces, isolated browser pool, IM gateway, and headless runners:
#   ./init-env.sh --profiles core,web,browser,im,runner
docker compose up -d --build
```

Notes:
- [deploy/docker-compose.yml](deploy/docker-compose.yml) runs `server` and `postgres` by default, with optional Compose profiles `--profile web`, `--profile browser`, `--profile im`, and `--profile runner` for cloud workspaces, the isolated browser pool, the IM long-connection gateway, and headless runners. Health status is exposed at `/healthz`.
- To use prebuilt multi-arch images (`linux/amd64` + `linux/arm64`), set `DSMATRIX_IMAGE_PREFIX=ghcr.io/bruc3van/` and `DSMATRIX_IMAGE_TAG=<version>` in `deploy/.env` and start without building:
  ```bash
  docker compose pull && docker compose up -d --no-build
  ```
- Air-gapped deployments can bundle selected profiles with `scripts/package-offline-server.sh --profiles core|web|runner|browser|im|all <version> <output-dir>`, and Kubernetes deployments can use the complete manifests under `deploy/k8s/`.
- Starting with `2.3.0`, all server and execution-plane container images run as fixed non-root UID `10001:10001`. When upgrading in place from `<= console-v2.2.0` (or `<= console-v2.3.0-rc.7`) with the official Compose files, the `server-data-init` and `runner-data-init` init containers migrate existing volume ownership automatically (manual commands for custom deployments or external NAS mounts are documented in [Enterprise Deployment Guide](docs/enterprise.md#upgrading-and-rolling-back-within-2x)).
- For Docker-free local development with built-in SQLite (demos and development only), see the [Enterprise Deployment Guide](docs/enterprise.md#server-mode).

### Rollout Steps

1. **Initialize Console**: Open `http://<host>:<port>/console/` (default `http://127.0.0.1:8080/console/`), complete the three-step wizard to configure Feishu / DingTalk / WeCom / OIDC or password login, and create an admin account. The bootstrap token expires once formal sign-in is verified.
2. **Configure Resources & Policies**: Register model and MCP upstreams, enable the bundled office skills in **Skill Library**, initialize department packs from **Profiles → Templates**, and adjust branding, device limits, idle timeout, and update sources as needed.
3. **Onboard Employees**: Distribute `enrollment.json` or share the join address and public-key fingerprint. Employees launch the client, sign in, and immediately receive their role-assigned Enterprise Workbench and policies.

---

## Open-Source Community Hardware Edition (Pre-order)

For teams looking to skip server procurement, Linux hardening, and offline package staging, **DSMatrix Box Open-Source Community Hardware Edition** delivers a compact turnkey management appliance ready for on-site rollout:

<img src="docs/images/dsmatrix-box-hero.jpg" alt="DSMatrix Box Open-Source Community Hardware Edition concept render" width="680" />

- **Pre-order Pricing**: **¥6,999 (CNY) per unit** (limited first-batch pre-order, provisioned and repackaged to ship within 15 days after confirmation).
- **All Open-Source Features Included**: Built on curated brand-new commercial mini-PC hardware pre-installed with every open-source DSMatrix capability (gateway DLP & endpoint guardrails, model & MCP proxies, four-tier quotas, enterprise knowledge base, 19 templates, 74 offline skills, optional three-admin separation, and chained audit logs) with no per-seat fees for single-org internal use.
- **Plug In and Onboard on Site**: Pre-installed with hardened Linux Server, PostgreSQL, cross-platform desktop installers, and offline Python runtime. Connect power and LAN, configure your intranet address (with 1-on-1 remote onboarding assistance), and let employees install directly via the built-in `/download` portal.
- **Reference Hardware Baseline**: Compact quiet desktop mini-PC with quad-core+ x86_64 CPU (AVX2), 16GB RAM, 512GB / 1TB NVMe SSD (upgradeable / dual-bay optional), and 1GbE / 2.5GbE wired Ethernet; hardware carries original manufacturer warranty (illustrative render; exact model confirmed prior to dispatch).

View multi-angle renders, full hardware specifications, and reservation details: [DSMatrix Box Open-Source Hardware Edition](https://dsmatrix.app/en/box/)

---

## Download & Personal Use

Download the installer for your OS from [GitHub Releases](https://github.com/bruc3van/dsmatrix/releases) (includes the pinned official `@deepseek-ai/dsh` runtime; no `npm install` on first launch):

| Platform | Package Suffix | First-Launch Note |
|---|---|---|
| macOS (Apple Silicon) | `mac-arm64.dmg` | Currently unnotarized: drag to Applications, open, then allow via **System Settings → Privacy & Security → Open Anyway** (or run `xattr -dr com.apple.quarantine "/Applications/DSMatrix.app"`) |
| macOS (Intel) | `mac-x64.dmg` | Same as above |
| Windows (64-bit) | `win-x64.exe` | In Microsoft Defender SmartScreen, click **More info → Run anyway** |
| Linux (64-bit) | `linux-x86_64.AppImage` | See [User Guide · Install on Linux x64](docs/user-guide.md#install-on-linux-x64) |
| Ubuntu 24.04 (64-bit) | `linux-amd64.deb` | See [User Guide · Install on Linux x64](docs/user-guide.md#install-on-linux-x64) |

![DSMatrix personal desktop client](docs/images/dsmatrix-home.png)

Without an organisation config, the installer runs directly as a standalone personal desktop client:
- Enter your [DeepSeek Open Platform](https://platform.deepseek.com/api_keys) API key on first launch (or attach to a local / custom server URL) and select a workspace directory to begin.
- Stays resident in the tray/menu bar when closed; in-app auto-updates verify HTTPS, host allowlists, code-signing continuity, and SHA-256 via `dsmatrix-latest.json`.
- Subscribes to a curated plugin index (`https://dsh-market-pro.com/index.json`, subscription only) and bundles [DSH Market Pro](https://github.com/bruc3van/dsh-market-pro) for plugins, skills, and curated MCP servers.

> [!NOTE]
> **Upgrading from legacy DSH Desktop Pro (`0.13.x` / `console-v1.x`) is a breaking change**: DSMatrix uses separate app IDs, `DSMATRIX_*` environment variables, and an isolated data directory (`~/.dsmatrix`), installing side-by-side without overwriting legacy installs.
> - **Personal users**: Launch DSMatrix, run **Sync legacy data** under **Desktop Settings → General & Network → Personal Data**, verify the result, then uninstall the legacy app.
> - **Enterprise deployments**: Back up your database and `/data` volume, update environment variables per [Enterprise Deployment Guide · Upgrading from Legacy DSH Desktop Pro](docs/enterprise.md#upgrading-from-legacy-dsh-desktop-pro), and run the one-time migration inside the server container:
>   ```bash
>   docker compose -f deploy/docker-compose.yml run --rm server node src/migrate-legacy.ts
>   ```

---

## Prerequisites & Known Limitations

Review the following boundaries before production rollout (full list in [Enterprise Deployment Guide · Known Limitations](docs/enterprise.md#known-limitations)):

- **Independent Releases & Upgrade Order**: The desktop client (`v*`) and management server (`console-v*`) release independently; see [Client CHANGELOG](CHANGELOG.md) and [Console CHANGELOG](apps/console/CHANGELOG.md) (in Chinese). Always upgrade the management server and execution-plane images before upgrading desktop clients (for example, `2.3.0` advances to `PROTOCOL_VERSION = 20`, adds `Migration 36–47`, and standardizes containers on non-root `UID 10001:10001`, requiring the server upgrade first). Use tagged releases for production.
- **Offboarding Latency**: Manually disabling a member in the console revokes keys and sessions immediately. Offboarding detected via Feishu / DingTalk / WeCom directory sync takes up to one sync interval (default 15 minutes), as real-time directory push events are not yet integrated. Multi-department users inherit their primary department.
- **Tool Denial Boundaries**: `run_code` cannot be removed from the model tool list and is intercepted at invocation time with audit logging. Disabling `bash` / `pwsh` terminal tools prevents the agent from executing Python scripts regardless of offline Python runtime settings.
- **Offline Python Scope**: All four desktop platforms bundle the extended `primary-runtime` (`Python 3.12.14`, `Node 24.22.3`, and office libraries). Desktop installers omit LibreOffice (`soffice`) and Poppler (`pdftoppm`), so Excel formula recalculation, PPT thumbnail rendering, and Word accept-changes require host installation or running inside cloud workspaces / headless runners. The bundled runtime serves as an environment-consistency soft control.
- **Quota & Cost Precision**: Quotas account for completed requests, so concurrent in-flight bursts may slightly exceed caps. Console cost figures are catalog estimates; upstream provider invoices remain authoritative.
- **Multi-Instance & Infrastructure**: Production deployments require PostgreSQL and a front-end HTTPS reverse proxy. Multi-instance deployments support PostgreSQL advisory locks, `LISTEN/NOTIFY` revision broadcasts, and cross-instance device-proof replay protection (avoid PgBouncer transaction pooling so session-level advisory locks and listeners remain active).

---

## Documentation & Support

### Documentation

- [Enterprise Deployment Guide](docs/enterprise.md): File mode, Docker Compose / Kubernetes, identity providers, LLM/MCP gateways, execution planes, offline runtime delivery, legacy migration, and troubleshooting.
- [Environment Variables Reference (Chinese)](docs/environment-variables.zh.md): Complete catalog of public environment variables and defaults across server, orchestrator, browser pool, IM gateway, runner, Compose, and desktop (inspect live read-only values under **System → Runtime configuration** in Console).
- [Security & Compliance Guide (Chinese)](docs/security-compliance.zh.md): Security baseline, outbound SSRF policy (`DSMATRIX_OUTBOUND_POLICY` / `DSMATRIX_ALLOWED_PRIVATE_HOSTS`), container sandboxing, and DAST/SAST/EDR review notes.
- [User Guide](docs/user-guide.md): Personal connection modes, data directories, Linux installation, security guardrails, tray operation, bundled runtime, and preset subscriptions.
- [Client CHANGELOG](CHANGELOG.md) · [Console & Server CHANGELOG](apps/console/CHANGELOG.md) (in Chinese)
- [Desktop Client Architecture](docs/desktop-client-architecture.md) · [Development Guide](docs/development.md) · [ADRs](docs/adr) · [Roadmap](docs/roadmap.md) (in Chinese) · [Contributing](CONTRIBUTING.md)

### FAQ

- **Can we deploy the enterprise edition without Feishu, DingTalk, WeCom, or OIDC?**  
  Yes. Start the server with `DSMATRIX_BOOTSTRAP_TOKEN` and enable password sign-in (**Admins only** or **Everyone**) under **Members & identity → Sign-in & Directory**. It supports standalone air-gapped operation with password complexity rules, 5-attempt 15-minute lockouts, and forced initial password resets.
- **Does organisation mode read or modify personal `~/.dsh` data?**  
  No. Organisation mode uses `~/.dsmatrix/enterprise/dsh`, isolated from `~/.dsmatrix/dsh` and `~/.dsh`. When the org allows switching back to personal mode, personal sessions and plugins remain untouched.
- **How can I contribute to DSMatrix?**  
  We encourage contributing by opening [GitHub Issues](https://github.com/bruc3van/dsmatrix/issues) with bug reports, feature requests, self-hosting deployment feedback, and real-world organisational workflows. Maintainers design and implement changes centrally; see [CONTRIBUTING.md](CONTRIBUTING.md).
- **How do I inquire about commercial licensing and paid support?**  
  DSMatrix is licensed under the [DSMatrix Open Source License](LICENSE) (modified Apache-2.0; [中文版](LICENSE.zh.md)): Personal Mode and internal single-organisation self-hosting with DSMatrix branding intact are free with no seat limits. For brand/logo white-label licenses, multi-tenant or OEM licenses, commercial add-on modules, or paid support covering deployment assistance and incident response, email [brucevan@foxmail.com](mailto:brucevan@foxmail.com) (scope, pricing, and response terms are agreed per engagement).

### Community & Contact

- WeChat group: see the [Community Group](#community-group) QR code near the top of this page.
- Bug reports and feature requests: open a [GitHub Issue](https://github.com/bruc3van/dsmatrix/issues).
- Email: [brucevan@foxmail.com](mailto:brucevan@foxmail.com).

### Related Projects & License

- [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness): Upstream project for the official `dsh` runtime and Web UI.
- [DSH Market Pro](https://github.com/bruc3van/dsh-market-pro): Bundled marketplace for plugins, skills, and curated MCP servers.
- [awesome-dsh-plugin-pro](https://github.com/bruc3van/awesome-dsh-plugin-pro): Data source for the preset plugin subscription in personal mode.

Licensed under the [DSMatrix Open Source License](LICENSE) (modified Apache-2.0; [中文版](LICENSE.zh.md)). This license covers code and assets maintained in this repository; the bundled `@deepseek-ai/dsh` runtime and third-party components follow their respective licenses, and related names and marks belong to their respective owners.
