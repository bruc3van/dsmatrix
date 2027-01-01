# Enterprise deployment guide

English | [中文](enterprise.zh.md)

For IT administrators: make **DSMatrix** work the moment it is installed, with models, plugins, skills and tool permissions set centrally.

DSMatrix is built on DeepSeek Harness (`dsh`) and licensed under the [DSMatrix Open Source License](../LICENSE) (modified Apache-2.0; [中文版](../LICENSE.zh.md)): internal single-organisation self-hosting with DSMatrix branding intact is free with no seat limit; brand/logo white-labeling, multi-tenant or OEM resale, and commercial modules require a commercial license.

## Two ways to manage

| | File mode | Server mode |
|---|---|---|
| Fits | Small teams whose configuration rarely changes | Organisations that need SSO, per-department settings, off-boarding and audit |
| Deploy | Nothing | The management server (Docker, with a built-in model gateway), optionally LiteLLM |
| Sign-in | None | Company SSO (any OpenID Connect provider) |
| Model keys | One shared gateway key | One gateway key per device, revoked when the device or member is disabled |
| Changes | Redistribute the file | Edit in the console; online devices apply within seconds |

Both use the same desired-state document and the same client logic, so a file-mode pilot moves to server mode without changes on the desktop.

### Intranet architecture

In server mode, administrators assign permissions by role in the console (`/console/`). When an employee signs in, the desktop client syncs the assigned models and tools and uses a device-specific gateway key for requests.

[![DSMatrix intranet architecture. The dashed line shows access policies from the console. Solid lines trace requests from desktop clients through the management server to internal models and MCP services.](images/dsmatrix-architecture-en.png)](images/dsmatrix-architecture-en.png)

The built-in gateway accepts model requests at `/llm/v1/*` and proxied remote MCP requests at `/mcp/:id`. It checks device identity, permissions and applicable quotas before forwarding requests with credentials stored on the server.

## What employees experience

With an organisation configuration present, the client is in **enterprise mode**:

- File mode works immediately. Server mode shows "Sign in to <organisation>" with what signing in sets up, completed in the system browser.
- The default model is preselected; no API-key prompt appears.
- The runtime is always the bundled DSH (the version IT tested), in the client's own directory (`~/.dsmatrix/enterprise/dsh`). **Neither personal `~/.dsh` nor personal mode `~/.dsmatrix/dsh` is touched.**
- Runtime environment and managed data directory are governed by the organisation; settings show who manages them.
- The tray adds "Export Diagnostics…" (names and states only, never secrets) and, in server mode, "Sign Out of Organisation…".
- Offline, the last configuration keeps working for a grace period (7 days by default).

In **server mode**, organisations allow switching to personal mode by default (`allow_personal = 1`). To keep company-owned machines strictly managed after sign-in, set **Personal mode policy** to disallowed under **Security → Access & governance** in the console; to also hide the personal-mode entry on the pre-sign-in screen before any server state is cached, deploy an MDM `enrollment.json` with personal mode disabled (deploying MDM `enrollment.json` alone is overridden once the client signs in and fetches the server's `allowPersonal` policy). In **file mode**, switching to personal mode is disallowed by default unless `managed.json` explicitly sets `"allowPersonal": true`. When allowed, the sign-in page, tray, and settings offer "Use personal mode" — the person's own model key and isolated `~/.dsmatrix/dsh`, with no organisation configuration — while the organisation's data waits untouched until they switch back. The console marks such a device as switched to personal mode.

Machines without an organisation configuration behave exactly as the personal client.

## Where configuration goes

IT places files in a system directory (not writable by standard users), via MDM, a configuration profile, software distribution, or the installer:

| System | Directory |
|---|---|
| macOS | `/Library/Application Support/DSMatrix/` |
| Windows | `%ProgramData%\DSMatrix\` |
| Linux | `/etc/dsmatrix/` |

`enrollment.json` selects server mode; `managed.json` alone selects file mode. A file that is present but invalid stops the client with a message to contact IT — it never silently falls back to personal mode.

### Without MDM: people join themselves

Server mode also works without distributing any file. **Endpoints & workspaces → Employee onboarding** in the console shows a **join address** such as `https://dsmatrix.example.com/#key=7F3A-92C1-…` (or a `dsmatrix://join` deep link), ending in the check code of the organisation's signing keys. Send it to people through chat or email. After installing the client, a person opens Desktop settings → Organisation, pastes the join address and clicks "Sign in and join":

1. The client asks for confirmation, naming the organisation and its server.
2. The browser opens the company sign-in page, and the person signs in with their company account.
3. Only after that sign-in does the client receive the organisation's signing keys, and it checks them against the code in the join address. Only on a match does it restart in enterprise mode, without a second sign-in.

**No HTTPS on the internal network**: the server can use HTTP, but people must use the join address with its check code; a typed `http://` address is refused. The code guarantees the keys are the organisation's own, so nobody on the same network can pose as it. Sign-in tokens and gateway keys still cross that network unencrypted; switch to HTTPS when you can. The hosted client update feed (`/v1/client-updates/dsmatrix-latest.json`) is signed with the organisation's Ed25519 key and carries a `revision` anti-replay check, so clients on `v2.0.6` and later can verify and download updates over the enrolled server's plain HTTP origin with SHA-256 verification; if the server is restored from an older database backup whose `config_revision` falls below a client's cached revision, the client refuses the feed until the server revision catches up. Clients on `v2.0.5` and earlier still enforce HTTPS and must be upgraded manually once or placed behind HTTPS.

**Internal self-signed HTTPS and private CA**:
- **OS trust store inheritance**: clients on `v2.0.6` and later inherit the operating system root CA store across both the Electron main process (`net.fetch`) and Node.js host/plugin subprocesses (`NODE_USE_SYSTEM_CA=1` by default). Deployments pushing an internal CA via AD/MDM or SSL-inspection gateways work without extra client flags.
- **In-app enterprise CA (no OS trust store edits)**: set `DSMATRIX_TLS_CA_FILE` on the server to point at your internal root CA PEM (the server leaf certificate must include matching DNS or IP SANs). At startup, the server validates the file strictly (valid PEM, up to 16 certificates, max 256 KiB, currently within validity dates, and CA or self-signed) and refuses to start if validation fails. The server publishes an Ed25519-signed bundle at `/v1/tls-ca` and an admin download at `/admin/api/tls-ca.pem`. During self-service join with `#key=`, the client verifies the CA bundle against the check code, persists it in `<DSMATRIX_HOME>/enterprise/ca.pem`, trusts it solely for the enrolled server host via `session.setCertificateVerifyProc`, and passes `NODE_EXTRA_CA_CERTS` to host/plugin subprocesses without altering the OS store or relaxing public HTTPS validation. For MDM rollouts, place `ca.pem` beside `enrollment.json`; an invalid `ca.pem` in the managed directory fails closed and stops client startup. External system-browser sign-in still requires one certificate confirmation if the OS does not trust the CA.

Only members in the console can sign in, so only members can join. Someone who joined can "Leave organisation" from settings or the tray at any time and return to personal use; the organisation's conversations stay on the computer. When IT has placed configuration in the system directory, that wins and settings no longer offer joining. On Linux, joining an organisation requires an active system keyring (GNOME Keyring, KWallet, or `libsecret`) to encrypt credentials; without one, sign-in is refused rather than falling back to plaintext. See [ADR-0009](adr/0009-join-from-settings.md) for the reasoning.

## File mode

`managed.json` is a desired-state document; see the Chinese guide for a full example and the field table below.

Sign it so a modified file is refused:

```bash
node scripts/org-key.mjs generate ./org-keys
```

```bash
node scripts/org-key.mjs sign managed.json ./org-keys/organization-key.pem
```

Distribute the signed `managed.json` with `organization-keys.json`; keep `organization-key.pem` with IT. With `organization-keys.json` present, only a `managed.json` signed by one of those keys is accepted.

## Server mode

### Offline deployment

On a Linux x86-64 host, follow the [offline bundle instructions (Chinese)](../deploy/offline/README.zh.md) to load the DSMatrix and PostgreSQL 16 images. The bundle binds the server to `127.0.0.1:8080` by default. Configure an HTTPS reverse proxy on the host to forward requests to that address. Set `DSMATRIX_PUBLIC_URL` to the HTTPS address employees use.

[![Single-host DSMatrix deployment with Docker Compose. PostgreSQL 16 stores settings, usage and audit records. The /data volume holds knowledge base files, client installers and runtime packs.](images/dsmatrix-deployment-en.png)](images/dsmatrix-deployment-en.png)

Before upgrading, back up `.env`, the PostgreSQL database and the file volume mounted at `/data`.

### Server setup & optional execution planes

To deploy from the repository, generate `.env` with `deploy/init-env.sh` and launch `deploy/docker-compose.yml`:

```bash
cd deploy
./init-env.sh --profiles core
# Optionally add cloud workspaces, browser pool, IM gateway, and headless runners:
# ./init-env.sh --profiles core,web,browser,im,runner
docker compose up -d --build
```

- **Optional execution-plane profiles**: By default Compose starts `server` + `postgres`. Enable optional services via `--profile web` (`dsmatrix-orchestrator`, `dsmatrix-web`, `dsmatrix-virtual-desktop` with timed noVNC takeover), `--profile browser` (`dsmatrix-browser-pool`), `--profile im` (`dsmatrix-im-gateway` for Feishu/Lark, DingTalk, WeCom, and personal WeChat long connections), `--profile runner` (`dsmatrix-runner`), and `--profile litellm`. Kubernetes manifests live in [deploy/k8s/README.zh.md](../deploy/k8s/README.zh.md); offline profile bundles are built with `scripts/package-offline-server.sh --profiles core|web|runner|browser|im|all <version> <dir>`.
- **Outbound SSRF policy**: Defaults to `DSMATRIX_OUTBOUND_POLICY=public` (blocking private IPs and cloud metadata; private hosts declared in `.env` `DSMATRIX_UPSTREAM_URL` / `LITELLM_URL` / `OIDC_ISSUER` are allowlisted automatically). For targeted internal services, set `DSMATRIX_ALLOWED_PRIVATE_HOSTS=host:port,...`; for full enterprise intranets, set `DSMATRIX_OUTBOUND_POLICY=intranet` (allows RFC1918 while hard-blocking cloud metadata, loopback, and internal sidecars). See the [Environment Variables Reference (Chinese)](environment-variables.zh.md) and inspect live redacted values under **System → Runtime configuration** (`#/runtime-config`).

Set at least `DSMATRIX_PUBLIC_URL`, `DSMATRIX_SERVER_SECRET` (32+ random characters; it encrypts stored keys — back it up), `POSTGRES_PASSWORD`, and `DSMATRIX_BOOTSTRAP_TOKEN` for first-time setup (or pre-configure a sign-in method: OpenID Connect via `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET`, Feishu/DingTalk/WeCom via `DSMATRIX_DIRECTORY`, `DSMATRIX_PASSWORD_LOGIN=1`, or `DSMATRIX_DEV_LOGIN=1` for an internal trial only). With `DSMATRIX_BOOTSTRAP_TOKEN`, you can start with zero `.env` SSO settings, test and save company SSO or configure the three-state password policy (**off / admins_only break-glass / all**; `admins_only` permits local password sign-in only for `admin`, `sysadmin`, and `secadmin`, excluding `auditor` and delegated space managers) in the console wizard, and once a formal administrator signs in successfully, the bootstrap token is permanently closed. The OIDC *Test connection* button verifies only Discovery/JWKS connectivity (directory tests verify app credentials and contact permissions), so always complete one real administrator sign-in before treating SSO as usable. When `DSMATRIX_DEV_LOGIN=1` is enabled, a persistent warning banner is shown across the console; passwordless login is not a formal sign-in method and does not bypass lockout protection. Set `DSMATRIX_DEV_LOGIN=0` and restart before production use. Put an HTTPS reverse proxy in front for real use.

A member is first recognised by e-mail, **only when the provider marks it verified** (`email_verified`), and by the provider's subject after that. Once a privileged account (any role other than `member`) is linked to an external identity provider, automatic email or attribute claiming from another provider is refused (`identity_conflict`, audited as `privileged_cross_provider_claim`); verify or unlink the existing binding before migrating such accounts across providers. For a provider that never sends `email_verified` and lets only its administrators set addresses, set `OIDC_TRUST_EMAIL=1`; otherwise anyone able to register at the provider could claim a member's address. To collect employee IDs or other custom claims from `id_token` and `userinfo_endpoint`, configure `OIDC_SCOPES`, `OIDC_CLAIM_MAPPINGS` (e.g. `employee_id=employeeNumber`), `OIDC_CAPTURE_EXTRA_CLAIMS=1`, or optional `OIDC_MATCH_ATTRIBUTE` (either in `.env` or in the console). Proxied Streamable HTTP MCP servers (`proxy: true`) can forward these attributes as server-injected, tamper-proof HTTP headers (such as `X-Employee-Id: {{user.attr.employee_id}}`) to downstream internal systems.

Deployments run on **PostgreSQL**. To run the server directly from source without Docker, install **Node.js 24** and **`corepack pnpm`**:

```bash
corepack enable
pnpm install --frozen-lockfile
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/dsmatrix \
  DSMATRIX_PUBLIC_URL=https://dsmatrix.example.com \
  DSMATRIX_SERVER_SECRET=$(openssl rand -base64 48) \
  DSMATRIX_BOOTSTRAP_TOKEN=change-me \
  pnpm run server
```

Omit `DATABASE_URL` to use built-in SQLite for single-machine trials and demos (with no upgrade or backup promises):

```bash
DSMATRIX_PUBLIC_URL=http://127.0.0.1:8080 DSMATRIX_SERVER_SECRET=$(openssl rand -base64 48) DSMATRIX_DEV_LOGIN=1 DSMATRIX_BOOTSTRAP_TOKEN=change-me pnpm run server
```

**Identity sources: Feishu, DingTalk, WeCom.** Set `DSMATRIX_DIRECTORY` to `feishu`, `dingtalk` or `wecom` and **members come from that directory**: joiners appear, moves change department, leavers are disabled (sessions end, every device key and device is revoked), and people sign in with the same app. See [ADR-0008](adr/0008-identity-sources.md).

- People are matched by the platform's own ID (Feishu `union_id`, DingTalk `unionId`, WeCom `userid`), never by e-mail: Feishu documents its e-mail as admin-entered and unverified, and newer WeCom apps do not receive it.
- Signing in with the platform requires being in the synced directory; nobody is created at sign-in.
- An existing member with the same e-mail as someone in the directory is adopted on the first sync, keeping role, devices and history.
- Name, e-mail and department of managed people are read-only in the console; role, disabling and profiles are not.
- Leaving (or leaving the app's visible range) disables, never deletes; coming back restores, unless an administrator disabled them.
- A full comparison runs every `DSMATRIX_DIRECTORY_SYNC_MINUTES` (default 15); the console's **Members & identity → Sign-in & Directory** page previews and syncs on demand.
- A run that would disable more than `DSMATRIX_DIRECTORY_MAX_DISABLE_PERCENT` (default 20%, at least 3) of managed, active people — or all of them — is held until an administrator forces it.
- Feishu: a self-built app with web app enabled; redirect URL `<DSMATRIX_PUBLIC_URL>/v1/auth/feishu/callback`; read-only contact permissions (departments, basic member info, member departments, member status, optionally e-mail) with the contact scope set to everyone; `FEISHU_APP_ID`, `FEISHU_APP_SECRET` (Lark: also `FEISHU_API_URL`, `FEISHU_ACCOUNTS_URL`).
- DingTalk: an internal app; callback `<DSMATRIX_PUBLIC_URL>/v1/auth/dingtalk/callback`; read permissions for departments, members and personal info (`Contact.User.Read`); `DINGTALK_CLIENT_ID`, `DINGTALK_CLIENT_SECRET`, `DINGTALK_CORP_ID` (other organisations are refused).
- WeCom: a self-built app whose visible range is what gets synced; the server's domain as trusted domain for web authorization (callback `<DSMATRIX_PUBLIC_URL>/v1/auth/wecom/callback`) and its outbound IP as trusted IP; `WECOM_CORP_ID`, `WECOM_AGENT_ID`, `WECOM_SECRET`.

Either way, employees only ever hold a key the server issues to their device: revoking the device ends that key, disabling the person ends all of theirs.

- **Built-in gateway** (`DSMATRIX_GATEWAY=direct`, the default): the server forwards to any OpenAI-compatible API (DeepSeek, Qwen, Kimi, Zhipu, an internal vLLM). Set a default upstream with `DSMATRIX_UPSTREAM_URL` and `DSMATRIX_UPSTREAM_KEY`, or add upstreams in the console's **Models & gateway** page; `DSMATRIX_TIMEZONE` (default `Asia/Shanghai`) sets the days, weeks and months that usage and limits follow. Profiles route models to `<DSMATRIX_PUBLIC_URL>/llm/v1`; only the models in the person's profiles are allowed, checked on every request. Every request is recorded — member, department, model, the model that answered, tokens (input, cache hits, output, reasoning), cost, time to first token, duration and result — never the conversation. Interrupted (`stream_interrupted`) and timed-out (`upstream_timeout`) streams that already produced output are included in token and cost quotas (estimated from streamed output bytes when SSE omits `usage`); the MCP proxy gateway likewise enforces streaming idle timeouts and backpressure handling. When requests cannot be recorded the gateway stops forwarding (`503`) until they can; each person may run `DSMATRIX_GATEWAY_MAX_CONCURRENT` requests at once (default 16).
  - **Model catalog**: upstreams (address and an API key encrypted on the server; *Test connection* lists what they serve) and models: the ID and name people use, the upstream and the name it knows the model by, prices in yuan per million tokens (input, output, cache hit), context window and tags. A turned-off model stops at once; a model outside the catalog goes to the default upstream unpriced.
  - **Usage**: today, 7, 30 or 90 days of requests, tokens, cache-hit rate, cost, active members, time to first token and output speed; a daily trend; rankings by member, department, model and client; a request log filterable by failed, refused and switched requests; CSV export for finance and compliance (the export itself is audited). Cost is estimated from catalog prices, and unpriced calls are counted apart.
  - **Limits**: for the company total, a department total (including sub-departments), each member by default, or one member; on cost, tokens or requests; per minute, per rolling 5 hours, per day, week (from Monday) or month (from the 1st). When one is used up, requests are refused with a `429` that names the limit and its reset, with `Retry-After` — or continue on a chosen cheaper model. A request goes ahead only while every limit that applies has something left; a member's own limit replaces the member default with the same period and measure.
- **LiteLLM** (`DSMATRIX_GATEWAY=litellm`): when you already run LiteLLM or need its guardrails and provider protocols. The model catalog, usage and limits apply to the built-in gateway; with LiteLLM, use its own admin UI for usage and budgets. The server issues each person a LiteLLM key (`/key/generate`) limited to their profile's models. Real provider keys stay in LiteLLM (`deploy/litellm.env`).

**Hard limits live in the gateway**; the client's tool denials and locked settings prevent accidents but are not a security boundary.

The console is at `<DSMATRIX_PUBLIC_URL>/console/`, organised into **Overview**, **Profiles**, **Capabilities** (Skills, MCP, Plugin Market), **Knowledge Base**, **Models & gateway**, **Usage and limits**, **Members & identity**, **Endpoints & workspaces** (Local devices, Cloud workspaces, Employee onboarding, Releases & updates), **IM bots**, **Tasks & approvals**, **Execution resources** (Runners & service accounts), **Security** (cloud DLP, locked client rules, device limits & idle timeout), **Audit logs** (append-only, hash-chained, kept permanently unless `DSMATRIX_AUDIT_RETENTION_DAYS` is set), **Branding & Personalization**, and **Runtime configuration** (`#/runtime-config`, live redacted server env inspection). In the default single-admin mode, administrators (`admin`) edit all settings and auditors (`auditor`) read; with optional three-admin separation enabled, duties split across system admins (`sysadmin`), security admins (`secadmin`), and auditors (`auditor`, exclusive access to audit logs), alongside scoped knowledge base space managers (see below). The bootstrap token opens an 8-hour session and stops working for good once an administrator signs in through a formal method — SSO or a local password. After bootstrap closes, removing the last password fallback requires at least one active administrator who has successfully signed in with the current SSO configuration; merely saving that configuration or passing its connectivity test is not enough. Changing the configuration requires a fresh proof, and when no password fallback is available the server refuses to replace the last verified SSO configuration until the administrators-only fallback is restored. Existing SSO-only deployments upgrading to migration 22 should have at least one active administrator complete one fresh SSO sign-in afterwards to backfill the verification proof. Legacy `passwordLoginEnabled: true` still means password sign-in for everyone, but writing `false` is rejected while the mode is `admins_only`; automation should use `passwordLoginMode`.

If directory sync deactivates the last administrator, a server operator can promote an active member who can sign in through the organisation's identity provider. Run the command without a member ID to list candidates, then supply the chosen ID.

```sh
docker compose -f deploy/docker-compose.yml exec server node src/main.ts recover-admin <member-id> [admin|sysadmin|secadmin]
```

For a source deployment, run `pnpm run server -- recover-admin <member-id> [admin|sysadmin|secadmin]` from the repository root with the server's database and tenant configuration. In default mode, recovery restores `admin` only when zero active administrators exist; in three-admin mode, it accepts `sysadmin` (default) or `secadmin` only when that target role has zero active users and refuses to overwrite a member holding another split role. Recovery writes an audit event, and the new administrator signs in with their organisation account.

**Plugin market.** Add public plugin indexes as sources (the format the Discover page reads, such as the community picks at `https://dsh-market-pro.com/index.json`); the server reads them and you search and pick in the console. Each approved plugin is pinned to one version, with a review note and an optional recommendation; later changes at the source do not reach it until you change the version. Admins can also upload `.tgz` plugin packages directly in the console (packed with `npm pack` / `pnpm pack`, max 32 MB by default via `DSMATRIX_MARKET_PACKAGE_MAX_MB`) — the management server hosts them through a built-in read-only npm registry without requiring external Internet, Git, or a separate registry server. Organisation-wide default npm mirrors and fallback registries (kept empty for air-gapped intranets) are configured under *Plugin market → Mirrors & registries*, and profile-level registry settings override them. Internal plugins (an intranet npm registry or a Git repository pinned to a commit) can also be added by hand. Once something is approved, everyone's Discover page lists "<organisation> plugins" first. People decide what to install; to install a plugin for a group, use *Choose from the plugin market* under a profile's required plugins. Blocked plugins join everyone's blocked list, so they are removed, never installed, and blocked from the built-in registry. Each person has their own rotating 24-hour token for the market index and built-in registry, which stops working when they are disabled. The list itself is not signed and only recommends; required and blocked plugins come from the signed configuration.

**Skill library.** Edit `SKILL.md` and its reference files in the console. The server image vendors two SHA-256 verified offline catalogs so air-gapped deployments never depend on GitHub or pull silent upgrades:
- **Safe Office Core**: Anthropic's official Word (`docx`), Excel (`xlsx`), PowerPoint (`pptx`), and PDF (`pdf`) skills (Apache-2.0), seeded as *Everyone* in one click without overwriting same-name customisations.
- **70 Curated Open-Source Preset Skills**: Official IM CLI suites from Feishu (`larksuite/cli`, MIT), DingTalk (`dingtalk-workspace-cli / dws`, Apache-2.0), and WeCom (`wecom-cli`, MIT), plus canonical `skills.sh` repositories—all strictly MIT or Apache-2.0 with verbatim upstream licenses and used by the 19 scene-pack templates. Search, preview `SKILL.md`, and import from **Import from presets** with any distribution mode.

Scripts inside these skills are delivered as text, and whether they can run remains governed by profile tool permissions. A **Per profile** skill links to profiles via `spec.skillLibrary` so library edits automatically update every bound profile (and inline profile skills can be promoted to the library in one click). A skill for **Everyone** is installed on every computer and cannot be removed there; an **Optional** skill is installed or removed by each person under **Enterprise Workbench → Capabilities → Skills** within seconds. Changing the files raises the version; an inline skill of the same name inside a profile wins over a library reference. Approvals, withdrawals, blocks, skill changes and people installing or removing skills are all audited.

Profiles apply everyone → departments (top down) → person. Settings follow the most specific profile; **denied tools and blocked plugins only accumulate**; the shortest offline grace wins. Disabling a member ends their sessions, revokes their gateway key and devices; online clients learn within seconds (others when they reconnect), remove the organisation's credentials, plugin settings and skills and returns to sign-in, keeping the person's sessions.

## Fields

| Field | Effect |
|---|---|
| `models.providers` / `models.default` | Model routes (OpenAI-compatible, Responses, Anthropic) and the default model |
| `credentials` | Credential values written to DSH's credential file; profiles name them, never contain them |
| `plugins.indexes` | Plugin index sources on the Discover page |
| `plugins.registry` / `fallbackRegistries` | npm registry for plugin installation (intranet mirrors) |
| `plugins.required` / `blocked` | Plugins installed at an exact version, Git commit, or http(s) `.tgz` URL / removed and never installed |
| `skills` | Skills written to `<data home>/skills` |
| `tools.deny` / `message` | Tools refused before they run, and the reason the model sees |
| `updates.feedUrl` / `autoCheck` | Intranet update feed, or no automatic checks |
| `offline.graceDays` | Days a cached configuration keeps working offline |
| `allowPersonal` | Allow enrolled devices to switch to personal mode: set in `managed.json` for file mode (default `false`); governed in server mode under **Security → Access & governance** and synced via desired state (default `true`), with `enrollment.json` controlling only the pre-sign-in prompt |
| `agentRuntime.python` | Offline Python policy: `bundled` (enterprise default, uses the bundled extended `primary-runtime`) or `local-first` (prefer local Python 3.10+ with optional end-user bundled office coexistence) |
| `agentRuntime.packages` | Optional per-platform (`win-x64` / `mac-arm64` / `mac-x64` / `linux-x64`) `{ sha256, url? }` overriding the client's built-in runtime pack |
| `security` / `cua` / `schedule` | Locked enterprise guardrail rules (`locked: true`), three-state Computer Use (`cua.mode`: `disabled` / `approval` / `enabled`), and personal schedule toggle |
| `knowledge` / `workspace` / `remoteApproval` | Knowledge base spaces (including `autoSyncMaxFileBytes`, folder/file ACLs, and project space policy), cloud workspaces, and remote approval settings |

Denied tools are taken out of the model's tool list. A call that still arrives (a tool from a plugin installed mid-session) is refused with the configured reason and reported to the audit log — tool name and time only, never arguments. `run_code`, the code-mode transport, cannot be unlisted, only refused. If a profile denies terminal tools such as `bash` or `pwsh`, Python scripts cannot run regardless of the offline Python runtime setting.

### Offline Agent runtime (Python + office libraries)

- **Default behavior & platform coverage**: Desktop installers across all four platforms (`win-x64`, `mac-arm64`, `mac-x64`, `linux-x64`) extend upstream `primary-runtime` with offline `Python 3.12.14`, `Node 24.22.3`, and office/data libraries (Python `defusedxml`, `lxml`, `python-docx`, `openpyxl`, `python-pptx`, `pypdf`, `pdfplumber`, `reportlab`, `Pillow`, `pandas`, `numpy`, `matplotlib`; Node `docx`, `pptxgenjs`, `pdf-lib`, `sharp`, `react`, `react-dom`, `react-icons`). Enterprise mode defaults to `bundled` for consistency; when a profile sets `local-first`, local Python 3.10+ is preferred and employees may still opt into bundled office coexistence under **Enterprise Workbench → Settings → Runtime**.
- **Soft control (ADR-0004)**: Enforcing the built-in pack keeps Python and library versions consistent across employee machines as an environment soft control (see [agent-runtime-pack.md](agent-runtime-pack.md)).
- **4-platform custom runtime hosting**: Upload `.zip` or `.tar.gz` archives under **Endpoints & workspaces → Releases & updates** (`/admin/api/runtime-packs`, default max `512 MiB` via `DSMATRIX_RUNTIME_PACK_MAX_MB`) and pin `sha256` / `url` per platform (`win-x64`, `mac-arm64`, `mac-x64`, `linux-x64`) in profile `agentRuntime.packages`. Clients stream, verify SHA-256 and archive path/symlink safety, extract atomically into `<clientHome>/runtimes/custom-agent/<version>-<sha12>/`, and activate via `DSH_PRIMARY_RUNTIME`.
- **Device reporting**: Clients report Python kind, version, trust (`official-signed` / `org-pinned`), integrity, and readiness of the 5 office libraries under **Endpoints & workspaces → Local devices**.

## Known limitations

- On the very first start, required plugins install once the runtime has created its data directory; on later starts they are in place before the window opens.
- Limits count completed requests as well as interrupted (`stream_interrupted`) and timed-out (`upstream_timeout`) streams that already produced output (estimated from streamed output bytes when SSE omits `usage`), so requests sent at the same moment can overshoot a limit slightly (the per-person concurrency cap bounds by how much).
- Per-request usage records are kept 400 days by default (`DSMATRIX_REQUEST_RETENTION_DAYS`, 0 keeps them).
- Multi-instance PostgreSQL deployments synchronize state and enforce cross-instance device-proof replay protection via advisory locks, `LISTEN/NOTIFY`, and the `used_device_proofs` table (avoid PgBouncer transaction pooling).
- Cost is an estimate from catalog prices; the provider's bill is authoritative.
- The Discover page caches the plugin list for about 10 minutes, so approvals and withdrawals can take a while to show; blocks and required plugins arrive with the configuration within seconds.
- Sign-in supports OpenID Connect and Feishu, DingTalk and WeCom with directory sync. Directory change events are not connected yet, so a departure takes effect within one sync interval (15 minutes by default). A person in several departments gets their primary department.
- Staged rollout is planned.
- **Offline runtime limitations**: Desktop installers omit LibreOffice (`soffice`) and Poppler (`pdftoppm`), so tasks requiring them need host installation or execution in cloud workspaces / headless runners (where both are bundled). `PYTHONNOUSERSITE=1` is inherited by stdio MCP servers spawned by `dsh` when bundled Python is active (configure an absolute interpreter path for MCP servers that rely on user-site packages).

## Upgrading from Legacy DSH Desktop Pro

DSMatrix does not interoperate with legacy server environment variables, encryption salts, legacy client protocol headers, or legacy desktop installers. Follow these steps when upgrading an existing server deployment:

1. **Stop the service and back up**: shut down legacy containers and take a full backup of PostgreSQL (or SQLite database file) and the `/data` volume.
2. **Rename `.env` variables**: rename all `DSH_*` variables to their `DSMATRIX_*` equivalents while keeping `DSMATRIX_SERVER_SECRET` unchanged (e.g., `DSH_GATEWAY` → `DSMATRIX_GATEWAY`). Leftover `DSH_*` environment variables cause the DSMatrix server to refuse startup.
3. **Preserve existing Compose volumes and database names**: keep these overrides in `.env` so Compose mounts the existing PostgreSQL volume and database:
   ```dotenv
   COMPOSE_PROJECT_NAME=dsh-desktop-pro
   POSTGRES_USER=dsh
   POSTGRES_DB=dsh
   ```
4. **Switch container image**: update the server image to `ghcr.io/bruc3van/dsmatrix-server`.
5. **Run the offline migration script, then start**:
   ```bash
   docker compose -f deploy/docker-compose.yml run --rm server node src/migrate-legacy.ts
   docker compose -f deploy/docker-compose.yml up -d --build
   ```
   The migration runs in a single transaction to re-encrypt stored secrets under the new salt, rewrite `DSH_ORG_GATEWAY_KEY` and preset index references, revoke legacy device sessions and device keys (printing LiteLLM key hints when applicable), remove legacy installers and runtime packs, and rename `dsh-server.sqlite` to `dsmatrix-server.sqlite` when using SQLite. Starting the new server against an unmigrated database fails closed on key decryption.
6. **Re-upload assets & redistribute enrollment**: sign in to the console, re-upload DSMatrix installers and runtime packs, and share fresh `enrollment.json` / join addresses with employees.
7. **Re-onboard endpoints**: employees install DSMatrix and re-join the organisation.

**Rollback**: stop the DSMatrix containers, restore the database and `/data` volume backups from step 1, restore `.env`, and start the previous server image.

## Upgrading and Rolling Back within 2.x

- **Routine upgrades**: back up the database and `/data` volume, pull the new server and execution-plane images, and restart; incremental database migrations (through Migration 47 in `console-v2.3.0`) run automatically on startup. When a release bumps `PROTOCOL_VERSION` (such as `2.3.0`, advancing from `13` to `20`), always upgrade the management server first and desktop clients second; older desktop clients remain supported via `ComposeCapabilities` field trimming. When enabling signed intranet HTTP updates or `DSMATRIX_TLS_CA_FILE`, `v2.0.5` and earlier clients must be upgraded manually once or routed behind HTTPS.
- **PostgreSQL statement timeout**: the PostgreSQL pool defaults to `statement_timeout = 60000` ms (startup migration transactions disable this limit locally). Set `DSMATRIX_DB_STATEMENT_TIMEOUT_MS` to raise the limit or `0` to disable it for deployments running heavy usage aggregations or large audit scans.
- **Skipping `console-v2.0.6` from `console-v2.0.5`**: the container image and `deploy/docker-compose.yml` now default `DSMATRIX_KNOWLEDGE_DIR` to `/data/knowledge-blobs`. If an existing PostgreSQL container stored blobs under relative `./data/knowledge-blobs`, move those files to the mounted volume or pin `DSMATRIX_KNOWLEDGE_DIR` to the original path before upgrading.
- **Upgrading in place from `<= console-v2.2.0` (or `<= console-v2.3.0-rc.7`) to UID `10001:10001`**: starting with `2.3.0`, the management server and all execution-plane container images run as fixed non-root user `10001:10001` (replacing Alpine's dynamic `100:101`). When upgrading with the official `deploy/docker-compose.yml` or `deploy/offline/compose.yaml`, the minimal one-shot `server-data-init` and `runner-data-init` init containers run `find ... -xdev \( ! -user 10001 -o ! -group 10001 \) -exec chown -h 10001:10001 {} +` to migrate local named volumes on the same filesystem without following symlinks or crossing mount points. If you mount an external disk or NAS sub-mount under `/data`, or use a custom Compose file, standalone `docker run`, or existing Kubernetes PVC, stop the old container and run a one-time ownership migration per mount before starting the new image:
  - Docker Compose (without `server-data-init`): `docker compose run --rm --user 0:0 --entrypoint sh server -c 'chown -R -P -h 10001:10001 /data'`
  - Standalone container / volume: `docker run --rm --user 0:0 -v <volume>:/data --entrypoint sh <server-image> -c 'chown -R -P -h 10001:10001 /data'`
  - Host bind directory / Kubernetes PVC: `chown -R -P -h 10001:10001 <data-dir>` (same for `runner-data`)
- **Rollback requirements**: rollback to `console-v2.0.6` works directly when three-admin mode is off and no `manage` entries exist in `kb_permissions`. If those features are active, revert `sysadmin` / `secadmin` accounts back to `admin` and remove `kb_permissions.permission = 'manage'` rows before rolling back. If restoring an older database backup lowers `config_revision`, signed update feed replay protection refuses older feeds until the revision catches up.

## Knowledge Base External Storage & Three-Admin Governance

### External Disk / NAS Deployment

- **Recommended layout**: keep the SQLite database (`DATABASE_URL`) or PostgreSQL data directory on local SSD storage (avoid placing SQLite databases on NFS/SMB shares to prevent file-locking issues), and point `DSMATRIX_KNOWLEDGE_DIR` to an attached data disk or intranet NAS mount (for example `/mnt/nas/dsmatrix-knowledge`).
- **Same-mount atomic writes**: all upload staging files (`.tmp-*.bin`) are written inside `DSMATRIX_KNOWLEDGE_DIR/<tenant_id>/` to avoid cross-device `EXDEV` rename errors.
- **Volume monitoring & backups**: the Console **Knowledge base** page displays live free space on the mounted volume and warns when free space drops below 10% or 1 GB. Back up both the database and `DSMATRIX_KNOWLEDGE_DIR` together.

### Delegated Space Managers & Three-Admin Separation Mode

- **KB managers (`manage`) & self-service creation**: security or global administrators can delegate KB managers per knowledge base under **Knowledge base → Permissions**, or enable **Allow self-service knowledge base creation** on individual members under **Members & Organisation**. Delegated members enter a scoped console showing only the Knowledge base module and their managed knowledge bases; cross-department sharing is gated by **Security → Access & governance → Knowledge delegation policy**.
- **Three-admin separation mode**: before enabling, ensure at least one active **system admin** (`sysadmin`), **security admin** (`secadmin`), and **auditor** (`auditor`) exist with no remaining legacy `admin` accounts. In three-admin mode, duties are strictly separated and only auditors can view or export audit logs.

### Client Download Portal & Transfer Limits

- Under **Endpoints & workspaces → Employee onboarding** (portal toggle) and **Endpoints & workspaces → Releases & updates** (rate limits), administrators can enable the unauthenticated download portal on demand (disabled by default) for initial installs or manual upgrades.
- Employees visit `<DSMATRIX_PUBLIC_URL>/download` (or stable platform redirects at `/download/latest/<platform>`). Only assets belonging to the currently `published` release with present files on disk are listed and served unauthenticated; draft and archived installers require administrator authentication.
- Downloads support HTTP `Range` resumable transfers (`206 Partial Content`), concurrency capping, and per-connection / aggregate bandwidth limits shared with in-app auto-updates. Configure defaults via `DSMATRIX_CLIENT_DOWNLOAD_MAX_CONCURRENT` (default `32`), `DSMATRIX_CLIENT_DOWNLOAD_RATE_LIMIT_MBPS` (default `0`), and `DSMATRIX_CLIENT_DOWNLOAD_TOTAL_RATE_LIMIT_MBPS` (default `0`), or override live in the console without restarting.
- For large intranet deployments, put Nginx in front of `/v1/client-updates/files/` with `proxy_cache` (responses already include `Cache-Control: public, max-age=31536000, immutable` and `ETag`) and optional `limit_rate`. Use `ngx_http_slice_module` (`slice 1m;` and include `$slice_range` in `proxy_cache_key` and `Range`) when caching `206` responses; otherwise cache `200` only and set `proxy_no_cache $http_range; proxy_cache_bypass $http_range;` so partial fragments never pollute the full-file cache key.

## Troubleshooting

- **Inspect effective environment variables**: Check [environment-variables.zh.md](environment-variables.zh.md) for all defaults, or open **System → Runtime configuration** (`#/runtime-config`) in the console for a live redacted view of active values and risk warnings.
- **Management server `/healthz` is unreachable or restarts in a loop**: check `docker compose logs server` first. On startup the server logs `[db] connecting to database at <host>:<port>/<db>` (without credentials); if it stalls there or fails to connect, verify the PostgreSQL container is healthy, both containers share the Docker Compose network, and the host/port in `DATABASE_URL` are reachable.
- **Standalone SQLite fails to start**: confirm Node.js matches `>=24.0.0` (`node:sqlite` and server package require Node 24+) and the directory for `DATABASE_URL` (default `sqlite:./data/dsmatrix-server.sqlite`) is writable.
- **Client reports signature or public-key mismatches**: verify that `enrollment.json` or the join address check code matches the running server under **Endpoints & workspaces → Employee onboarding** in the console, and that `DSMATRIX_PUBLIC_URL` matches the URL employees actually reach.
