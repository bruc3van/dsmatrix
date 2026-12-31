/**
 * Schema migrations, applied in order and recorded in `schema_migrations`.
 * @module @dsmatrix/server/migrations
 */

import { leaderLockId, type Db } from './db.ts'
import { MIGRATIONS_POST44 } from './migrations-post44.ts'

export interface Migration {
  readonly id: number
  readonly statements: readonly string[]
  readonly sqliteStatements?: readonly string[]
  readonly postgresStatements?: readonly string[]
  readonly postApply?: (tx: Db) => Promise<void>
}

const MIGRATIONS_BASE: readonly Migration[] = [
  {
    id: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, config_revision BIGINT NOT NULL DEFAULT 1, created_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS org_keys (
        tenant_id TEXT NOT NULL, key_id TEXT NOT NULL, public_key TEXT NOT NULL, private_key_sealed TEXT NOT NULL,
        active INTEGER NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (tenant_id, key_id))`,
      `CREATE TABLE IF NOT EXISTS departments (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL, external_id TEXT, created_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, email TEXT, role TEXT NOT NULL, status TEXT NOT NULL,
        department_id TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users (tenant_id, email)`,
      `CREATE TABLE IF NOT EXISTS external_identities (
        tenant_id TEXT NOT NULL, provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL, created_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, provider, subject))`,
      `CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, current_version INTEGER NOT NULL,
        created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS profile_versions (
        tenant_id TEXT NOT NULL, profile_id TEXT NOT NULL, version INTEGER NOT NULL, spec TEXT NOT NULL, note TEXT,
        created_by TEXT, created_at BIGINT NOT NULL, PRIMARY KEY (profile_id, version))`,
      `CREATE TABLE IF NOT EXISTS profile_bindings (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, profile_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
        priority INTEGER NOT NULL, created_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, public_key TEXT NOT NULL, platform TEXT, arch TEXT,
        hostname TEXT, client_version TEXT, dsh_version TEXT, status TEXT NOT NULL, applied_revision BIGINT, applied_result TEXT,
        applied_problems TEXT, applied_at BIGINT, served_revision BIGINT, created_at BIGINT NOT NULL, last_seen_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS login_flows (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, client_redirect TEXT, client_state TEXT, code_challenge TEXT,
        oidc_state TEXT, oidc_nonce TEXT, oidc_verifier TEXT, expires_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS auth_codes (
        code_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, client_redirect TEXT NOT NULL,
        code_challenge TEXT NOT NULL, expires_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, refresh_hash TEXT,
        created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, revoked INTEGER NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS sessions_refresh ON sessions (refresh_hash)`,
      `CREATE TABLE IF NOT EXISTS access_tokens (
        token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at BIGINT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS gateway_keys (
        tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, gateway TEXT NOT NULL, key_sealed TEXT NOT NULL, expires_at BIGINT,
        created_at BIGINT NOT NULL, PRIMARY KEY (tenant_id, user_id, gateway))`,
      `CREATE TABLE IF NOT EXISTS audit_events (
        seq BIGINT NOT NULL, tenant_id TEXT NOT NULL, at BIGINT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT, action TEXT NOT NULL,
        target TEXT, detail TEXT, source TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (tenant_id, seq))`,
    ],
  },
  {
    id: 2,
    statements: [
      // Personal keys of the built-in gateway, stored only as hashes.
      `CREATE TABLE IF NOT EXISTS proxy_keys (
        key_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS proxy_keys_user ON proxy_keys (tenant_id, user_id)`,
      // Requests through the built-in gateway, per person and day.
      `CREATE TABLE IF NOT EXISTS gateway_usage (
        tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT NOT NULL, requests BIGINT NOT NULL,
        prompt_tokens BIGINT NOT NULL, completion_tokens BIGINT NOT NULL, PRIMARY KEY (tenant_id, user_id, day))`,
      // Whether a device is in personal mode (the person opted out on an enrolled machine).
      `ALTER TABLE devices ADD COLUMN mode TEXT`,
    ],
  },
  {
    id: 3,
    statements: [
      // Upstream model services the built-in gateway forwards to. The key is
      // sealed with the server secret; `default` is DSMATRIX_UPSTREAM_URL and lives
      // in the environment, not here.
      `CREATE TABLE IF NOT EXISTS upstreams (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, base_url TEXT NOT NULL, key_sealed TEXT,
        created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
      // The model catalog: the names people use, where each goes, and what it costs.
      // Prices are micro-yuan per million tokens (2.5 yuan → 2500000); NULL is unpriced.
      `CREATE TABLE IF NOT EXISTS catalog_models (
        tenant_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, upstream_id TEXT NOT NULL, upstream_model TEXT NOT NULL,
        input_price BIGINT, output_price BIGINT, cache_read_price BIGINT, context_window BIGINT, tags TEXT NOT NULL,
        recommended INTEGER NOT NULL, enabled INTEGER NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, id))`,
      // One row per request through the built-in gateway. `day` is the local
      // day in the server's time zone, so daily totals group without engine-specific date functions.
      `CREATE TABLE IF NOT EXISTS gateway_requests (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, department_id TEXT, started_at BIGINT NOT NULL, day TEXT NOT NULL,
        endpoint TEXT NOT NULL, model TEXT NOT NULL, served_model TEXT, upstream_id TEXT, fallback_from TEXT, client TEXT, stream INTEGER NOT NULL,
        status TEXT NOT NULL, http_status INTEGER NOT NULL, error TEXT, stop_reason TEXT,
        input_tokens BIGINT NOT NULL, cache_read_tokens BIGINT NOT NULL, output_tokens BIGINT NOT NULL, reasoning_tokens BIGINT NOT NULL,
        cost_micros BIGINT, ttft_ms BIGINT, duration_ms BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS gateway_requests_time ON gateway_requests (tenant_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS gateway_requests_user ON gateway_requests (tenant_id, user_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS gateway_requests_department ON gateway_requests (tenant_id, department_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS gateway_requests_day ON gateway_requests (tenant_id, day)`,
      // Limits on the built-in gateway: who they cover, over what window, of what, and what happens when spent.
      `CREATE TABLE IF NOT EXISTS quotas (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, scope_type TEXT NOT NULL, scope_id TEXT, period TEXT NOT NULL, metric TEXT NOT NULL,
        amount BIGINT NOT NULL, action TEXT NOT NULL, fallback_model TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
    ],
  },
  {
    id: 4,
    statements: [
      // Public plugin indexes administrators pick plugins from; `document` is the last fetched index.
      `CREATE TABLE IF NOT EXISTS market_sources (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, url TEXT NOT NULL, title TEXT, plugin_count INTEGER NOT NULL,
        document TEXT, fetched_at BIGINT, error TEXT, created_at BIGINT NOT NULL)`,
      // The organisation's plugin catalog: approved plugins pinned to one version, and blocked package names.
      `CREATE TABLE IF NOT EXISTS market_plugins (
        tenant_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, entry TEXT NOT NULL, version TEXT, version_entry TEXT,
        source_id TEXT, featured INTEGER NOT NULL, note TEXT, reviewed_by TEXT, reviewed_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, name))`,
      // The skill library: skills installed for everyone, or that each person chooses.
      `CREATE TABLE IF NOT EXISTS market_skills (
        tenant_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, description TEXT, distribution TEXT NOT NULL, files TEXT NOT NULL,
        version INTEGER NOT NULL, created_by TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (tenant_id, id))`,
      `CREATE TABLE IF NOT EXISTS skill_subscriptions (
        tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, skill_id TEXT NOT NULL, created_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, user_id, skill_id))`,
    ],
  },
  {
    id: 5,
    statements: [
      // Gateway keys belong to a device, so revoking one device ends its key.
      // Keys issued per person before this are dropped: every device gets its
      // own on its next sync. (Keys LiteLLM issued earlier run out on their own.)
      `CREATE TABLE IF NOT EXISTS device_keys (
        tenant_id TEXT NOT NULL, device_id TEXT NOT NULL, user_id TEXT NOT NULL, gateway TEXT NOT NULL, key_sealed TEXT NOT NULL,
        expires_at BIGINT, created_at BIGINT NOT NULL, PRIMARY KEY (tenant_id, device_id, gateway))`,
      `CREATE INDEX IF NOT EXISTS device_keys_user ON device_keys (tenant_id, user_id)`,
      `DROP TABLE gateway_keys`,
      `DELETE FROM proxy_keys`,
      `ALTER TABLE proxy_keys ADD COLUMN device_id TEXT`,
      `CREATE INDEX IF NOT EXISTS proxy_keys_device ON proxy_keys (tenant_id, device_id)`,
      // Which device sent a request through the built-in gateway.
      `ALTER TABLE gateway_requests ADD COLUMN device_id TEXT`,
      // What a device was last given and last applied: a hash of its person's
      // configuration and of its key. Up to date means these match what it should hold.
      `ALTER TABLE devices ADD COLUMN served_fingerprint TEXT`,
      `ALTER TABLE devices ADD COLUMN applied_fingerprint TEXT`,
      // The refresh token a session used before its current one: seeing it again means it was copied.
      `ALTER TABLE sessions ADD COLUMN prev_refresh_hash TEXT`,
      // Set when an administrator first signs in through a formal method (SSO or password); the bootstrap token stops working.
      `ALTER TABLE tenants ADD COLUMN bootstrap_closed_at BIGINT`,
      // Where the audit chain starts after old events were pruned.
      `CREATE TABLE IF NOT EXISTS audit_checkpoints (
        tenant_id TEXT PRIMARY KEY, seq BIGINT NOT NULL, hash TEXT NOT NULL, pruned_at BIGINT NOT NULL)`,
    ],
  },
  {
    id: 6,
    statements: [
      // Identity sources (ADR-0008): which upstream directory manages a person
      // or department, and its own ID for them.
      `ALTER TABLE users ADD COLUMN source TEXT`,
      `ALTER TABLE users ADD COLUMN external_id TEXT`,
      // Who disabled someone: 'admin' stays disabled; 'sync' comes back when the directory does.
      `ALTER TABLE users ADD COLUMN disabled_by TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS users_source_external ON users (tenant_id, source, external_id)`,
      `ALTER TABLE departments ADD COLUMN source TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS departments_source_external ON departments (tenant_id, source, external_id)`,
      // Sign-in flows name the identity source they went to; flows live minutes, so the table is recreated.
      `DROP TABLE login_flows`,
      `CREATE TABLE login_flows (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, client_redirect TEXT, client_state TEXT, code_challenge TEXT,
        idp TEXT, idp_nonce TEXT, idp_verifier TEXT, expires_at BIGINT NOT NULL)`,
      // One row per directory sync run.
      `CREATE TABLE IF NOT EXISTS directory_runs (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, source TEXT NOT NULL, trigger TEXT NOT NULL, started_at BIGINT NOT NULL,
        finished_at BIGINT, status TEXT NOT NULL, summary TEXT, error TEXT)`,
      `CREATE INDEX IF NOT EXISTS directory_runs_time ON directory_runs (tenant_id, started_at)`,
    ],
  },
  {
    id: 7,
    statements: [
      // The MCP library: servers delivered to everyone, or chosen by each person in the client.
      `CREATE TABLE IF NOT EXISTS market_mcps (
        tenant_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, description TEXT, distribution TEXT NOT NULL, config TEXT NOT NULL,
        version INTEGER NOT NULL, created_by TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (tenant_id, id))`,
      `CREATE TABLE IF NOT EXISTS mcp_subscriptions (
        tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, mcp_id TEXT NOT NULL, created_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, user_id, mcp_id))`,
    ],
  },
  {
    id: 8,
    statements: [
      // Console-configured IM directory (Feishu, DingTalk, WeCom) and OIDC SSO credentials, encrypted at rest.
      `CREATE TABLE IF NOT EXISTS identity_settings (
        tenant_id TEXT PRIMARY KEY, directory_sealed TEXT, oidc_sealed TEXT, updated_at BIGINT NOT NULL)`,
    ],
  },
  {
    id: 9,
    statements: [
      // Highest client protocol each device has used. MCP entries are sent only to protocol 3+;
      // devices enrolled before this column existed are conservatively treated as protocol 2.
      `ALTER TABLE devices ADD COLUMN protocol INTEGER NOT NULL DEFAULT 2`,
    ],
  },
  {
    id: 10,
    statements: [
      // Whether a library MCP server is proxied through the built-in gateway.
      `ALTER TABLE market_mcps ADD COLUMN proxy INTEGER NOT NULL DEFAULT 0`,
      // Per-tool-call records through the built-in MCP proxy.
      `CREATE TABLE IF NOT EXISTS mcp_requests (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, device_id TEXT, department_id TEXT,
        started_at BIGINT NOT NULL, day TEXT NOT NULL, mcp_id TEXT NOT NULL, method TEXT NOT NULL, tool_name TEXT,
        client TEXT, status TEXT NOT NULL, http_status INTEGER NOT NULL, error TEXT, duration_ms BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS mcp_requests_time ON mcp_requests (tenant_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS mcp_requests_user ON mcp_requests (tenant_id, user_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS mcp_requests_department ON mcp_requests (tenant_id, department_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS mcp_requests_mcp ON mcp_requests (tenant_id, mcp_id, started_at)`,
      `CREATE INDEX IF NOT EXISTS mcp_requests_day ON mcp_requests (tenant_id, day)`,
      // Quotas apply either to the LLM gateway ('llm') or to proxied MCP tool calls ('mcp').
      `ALTER TABLE quotas ADD COLUMN target_type TEXT NOT NULL DEFAULT 'llm'`,
      `ALTER TABLE quotas ADD COLUMN target_id TEXT`,
    ],
  },
  {
    id: 11,
    statements: [
      // Soft-archived profiles are hidden from default lists and never pushed, while preserving version history and audit links.
      `ALTER TABLE profiles ADD COLUMN archived_at BIGINT`,
    ],
  },
  {
    id: 12,
    statements: [
      // Organisation-level control over whether enrolled / self-joined members may switch to personal mode.
      `ALTER TABLE tenants ADD COLUMN allow_personal INTEGER NOT NULL DEFAULT 1`,
    ],
  },
  {
    id: 13,
    statements: [
      'ALTER TABLE audit_events ADD COLUMN received_at BIGINT',
      // Existing client event timestamps have no trustworthy receive time.
      "UPDATE audit_events SET received_at = at WHERE source = 'server'",
      `DELETE FROM profile_bindings WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY tenant_id, profile_id, target_type, target_id ORDER BY priority, created_at, id
          ) AS duplicate_rank FROM profile_bindings
        ) AS ranked WHERE duplicate_rank > 1
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS profile_bindings_target ON profile_bindings (tenant_id, profile_id, target_type, target_id)',
      'CREATE INDEX IF NOT EXISTS gateway_requests_cursor ON gateway_requests (tenant_id, started_at, id)',
      'CREATE INDEX IF NOT EXISTS mcp_requests_cursor ON mcp_requests (tenant_id, started_at, id)',
    ],
  },
  {
    id: 14,
    statements: [
      'ALTER TABLE tenants ADD COLUMN brand_name TEXT',
      'ALTER TABLE tenants ADD COLUMN workbench_title TEXT',
      'ALTER TABLE tenants ADD COLUMN brand_logo_svg TEXT',
    ],
  },
  {
    id: 15,
    statements: [
      "ALTER TABLE users ADD COLUMN attributes TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE market_mcps ADD COLUMN identity_headers TEXT NOT NULL DEFAULT '[]'",
    ],
  },
  {
    id: 16,
    statements: [
      // Organisation-level default npm mirror and fallback registries.
      'ALTER TABLE tenants ADD COLUMN plugin_registry TEXT',
      'ALTER TABLE tenants ADD COLUMN plugin_fallback_registries TEXT',
      // Admin-uploaded `.tgz` plugin packages and their base64 tarball payloads (portable across SQLite & PostgreSQL).
      `CREATE TABLE IF NOT EXISTS market_packages (
        tenant_id TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL, filename TEXT NOT NULL,
        size_bytes BIGINT NOT NULL, sha1 TEXT NOT NULL, sha256 TEXT NOT NULL, integrity TEXT NOT NULL,
        manifest TEXT NOT NULL, external_deps TEXT NOT NULL DEFAULT '[]', uploaded_by TEXT, uploaded_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, name, version))`,
      `CREATE TABLE IF NOT EXISTS market_package_blobs (
        tenant_id TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL, tarball_b64 TEXT NOT NULL,
        PRIMARY KEY (tenant_id, name, version))`,
    ],
  },
  {
    id: 17,
    statements: [
      // Model capabilities aligned with DSH pi-ai: max output tokens, input modalities, and reasoning efforts.
      'ALTER TABLE catalog_models ADD COLUMN max_tokens BIGINT',
      'ALTER TABLE catalog_models ADD COLUMN input_modalities TEXT',
      'ALTER TABLE catalog_models ADD COLUMN reasoning_efforts TEXT',
      `UPDATE catalog_models SET input_modalities = '["text","image"]' WHERE input_modalities IS NULL AND tags LIKE '%"vision"%'`,
      `UPDATE catalog_models SET reasoning_efforts = '{"off":null,"low":"low","medium":"medium","high":"high"}' WHERE reasoning_efforts IS NULL AND tags LIKE '%"reasoning"%'`,
    ],
  },
  {
    id: 18,
    statements: [
      'ALTER TABLE devices ADD COLUMN agent_runtime TEXT',
      `CREATE TABLE IF NOT EXISTS agent_runtime_packages (
        tenant_id TEXT NOT NULL, sha256 TEXT NOT NULL, platform TEXT NOT NULL,
        runtime_version TEXT NOT NULL, python_version TEXT NOT NULL, filename TEXT NOT NULL,
        size_bytes BIGINT NOT NULL, signed INTEGER NOT NULL DEFAULT 0,
        uploaded_by TEXT, uploaded_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, sha256))`,
    ],
  },
  {
    id: 19,
    statements: [
      // Organisation-level desktop client update policy (server-hosted or official).
      'ALTER TABLE tenants ADD COLUMN client_update_mode TEXT',
      'ALTER TABLE tenants ADD COLUMN client_update_auto_check INTEGER',
      'ALTER TABLE tenants ADD COLUMN client_update_force INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE tenants ADD COLUMN client_update_min_version TEXT',
      // Server-hosted client releases and platform installer assets (for intranet / air-gapped rollouts).
      `CREATE TABLE IF NOT EXISTS client_releases (
        tenant_id TEXT NOT NULL, version TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL, published_at BIGINT,
        created_by TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, version))`,
      `CREATE TABLE IF NOT EXISTS client_release_assets (
        tenant_id TEXT NOT NULL, version TEXT NOT NULL, platform TEXT NOT NULL,
        filename TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes BIGINT NOT NULL,
        uploaded_by TEXT, uploaded_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, version, platform))`,
      'CREATE INDEX IF NOT EXISTS client_release_assets_sha256 ON client_release_assets (tenant_id, sha256)',
    ],
  },
  {
    id: 20,
    statements: [
      // Device concurrency limit, idle session timeout, and password authentication policy per tenant.
      'ALTER TABLE tenants ADD COLUMN max_devices_per_user INTEGER NOT NULL DEFAULT 1',
      "ALTER TABLE tenants ADD COLUMN device_limit_policy TEXT NOT NULL DEFAULT 'kick_oldest'",
      'ALTER TABLE tenants ADD COLUMN idle_timeout_enabled INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE tenants ADD COLUMN idle_timeout_minutes INTEGER NOT NULL DEFAULT 120',
      'ALTER TABLE tenants ADD COLUMN password_login_enabled INTEGER NOT NULL DEFAULT 0',
      // Session-to-device binding, idle activity tracking, and explicit revocation reason.
      'ALTER TABLE sessions ADD COLUMN device_id TEXT',
      'ALTER TABLE sessions ADD COLUMN last_active_at BIGINT',
      'ALTER TABLE sessions ADD COLUMN revoked_reason TEXT',
      'UPDATE sessions SET last_active_at = created_at WHERE last_active_at IS NULL',
      'CREATE INDEX IF NOT EXISTS sessions_device ON sessions (tenant_id, device_id)',
      'CREATE INDEX IF NOT EXISTS devices_user ON devices (tenant_id, user_id, status)',
      // Local password credentials, forced initial password change, and brute-force lockout state.
      'ALTER TABLE users ADD COLUMN password_hash TEXT',
      'ALTER TABLE users ADD COLUMN password_updated_at BIGINT',
      'ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE users ADD COLUMN locked_until BIGINT',
      // Pending user for forced initial password change inside an active login flow.
      'ALTER TABLE login_flows ADD COLUMN pending_user_id TEXT',
    ],
  },
  {
    id: 21,
    statements: [
      'ALTER TABLE tenants ADD COLUMN admin_password_login_enabled INTEGER NOT NULL DEFAULT 0',
    ],
  },
  {
    id: 22,
    statements: [
      // One successful external sign-in proves the exact provider configuration
      // in use at that moment. The anti-lockout guard relies on these proofs,
      // not merely on a provider configuration existing.
      `CREATE TABLE IF NOT EXISTS auth_method_verifications (
        tenant_id TEXT NOT NULL, provider TEXT NOT NULL, user_id TEXT NOT NULL, config_hash TEXT NOT NULL, verified_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, provider, user_id))`,
      'CREATE INDEX IF NOT EXISTS auth_method_verifications_user ON auth_method_verifications (tenant_id, user_id)',
    ],
  },
  {
    id: 23,
    statements: [
      // Employee-contributed skills awaiting administrator review before entering the organisation skill library.
      `CREATE TABLE IF NOT EXISTS skill_submissions (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
        skill_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
        files TEXT NOT NULL, note TEXT, status TEXT NOT NULL,
        review_note TEXT, reviewed_by TEXT, created_at BIGINT NOT NULL, reviewed_at BIGINT)`,
      'CREATE INDEX IF NOT EXISTS skill_submissions_tenant_status ON skill_submissions (tenant_id, status, created_at)',
      'CREATE INDEX IF NOT EXISTS skill_submissions_user ON skill_submissions (tenant_id, user_id, created_at)',
    ],
  },
  {
    id: 24,
    statements: [
      // Fully covered by the leading columns of `gateway_requests_cursor` and `mcp_requests_cursor`.
      'DROP INDEX IF EXISTS gateway_requests_time',
      'DROP INDEX IF EXISTS mcp_requests_time',
    ],
  },
  {
    id: 25,
    statements: [
      `CREATE TABLE IF NOT EXISTS kb_spaces (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        sync_policy TEXT NOT NULL,
        allow_contributions INTEGER NOT NULL DEFAULT 1,
        manifest_revision BIGINT NOT NULL DEFAULT 1,
        manifest_hash TEXT NOT NULL,
        created_by TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        archived_at BIGINT,
        archive_key TEXT NOT NULL DEFAULT 'active')`,
      'CREATE UNIQUE INDEX IF NOT EXISTS kb_spaces_slug ON kb_spaces (tenant_id, slug, archive_key)',
      `CREATE TABLE IF NOT EXISTS kb_permissions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        permission TEXT NOT NULL,
        created_by TEXT,
        created_at BIGINT NOT NULL)`,
      'CREATE UNIQUE INDEX IF NOT EXISTS kb_permissions_unique ON kb_permissions (tenant_id, space_id, target_type, target_id)',
      'CREATE INDEX IF NOT EXISTS kb_permissions_space ON kb_permissions (tenant_id, space_id)',
      `CREATE TABLE IF NOT EXISTS kb_subscriptions (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, user_id, space_id))`,
      'CREATE INDEX IF NOT EXISTS kb_subscriptions_space ON kb_subscriptions (tenant_id, space_id)',
      `CREATE TABLE IF NOT EXISTS kb_blobs (
        tenant_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        created_at BIGINT NOT NULL,
        last_referenced_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, sha256))`,
      'CREATE INDEX IF NOT EXISTS kb_blobs_ref_time ON kb_blobs (tenant_id, last_referenced_at)',
      `CREATE TABLE IF NOT EXISTS kb_documents (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        rel_path_lower TEXT NOT NULL,
        title TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        current_version INTEGER NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        summary TEXT,
        created_by TEXT,
        updated_by TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        deleted_at BIGINT,
        deleted_flag_key TEXT NOT NULL DEFAULT 'active')`,
      'CREATE UNIQUE INDEX IF NOT EXISTS kb_documents_path ON kb_documents (tenant_id, space_id, rel_path_lower, deleted_flag_key)',
      'CREATE INDEX IF NOT EXISTS kb_documents_space_active ON kb_documents (tenant_id, space_id, deleted_at)',
      'CREATE INDEX IF NOT EXISTS kb_documents_sha256 ON kb_documents (tenant_id, sha256)',
      `CREATE TABLE IF NOT EXISTS kb_document_versions (
        tenant_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        mime_type TEXT NOT NULL,
        change_note TEXT,
        created_by TEXT,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, document_id, version))`,
      'CREATE INDEX IF NOT EXISTS kb_document_versions_sha256 ON kb_document_versions (tenant_id, sha256)',
      `CREATE TABLE IF NOT EXISTS kb_submissions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        title TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        note TEXT,
        status TEXT NOT NULL,
        review_note TEXT,
        reviewed_by TEXT,
        created_at BIGINT NOT NULL,
        reviewed_at BIGINT)`,
      'CREATE INDEX IF NOT EXISTS kb_submissions_tenant_status ON kb_submissions (tenant_id, status, created_at)',
      'CREATE INDEX IF NOT EXISTS kb_submissions_user ON kb_submissions (tenant_id, user_id, created_at)',
      'CREATE INDEX IF NOT EXISTS kb_submissions_sha256 ON kb_submissions (tenant_id, sha256)',
      `CREATE TABLE IF NOT EXISTS kb_device_tokens (
        tenant_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        token_sealed TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT,
        PRIMARY KEY (tenant_id, device_id))`,
      'CREATE UNIQUE INDEX IF NOT EXISTS kb_device_tokens_hash ON kb_device_tokens (token_hash)',
      'CREATE INDEX IF NOT EXISTS kb_device_tokens_user ON kb_device_tokens (tenant_id, user_id)',
      'ALTER TABLE tenants ADD COLUMN kb_revision BIGINT NOT NULL DEFAULT 1',
      'ALTER TABLE tenants ADD COLUMN kb_storage_quota_bytes BIGINT',
      'ALTER TABLE tenants ADD COLUMN kb_max_file_bytes BIGINT',
    ],
  },
  {
    id: 26,
    statements: [
      "ALTER TABLE kb_permissions ADD COLUMN path_prefix TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE kb_permissions ADD COLUMN path_prefix_lower TEXT NOT NULL DEFAULT ''",
      'DROP INDEX IF EXISTS kb_permissions_unique',
      'CREATE UNIQUE INDEX IF NOT EXISTS kb_permissions_unique ON kb_permissions (tenant_id, space_id, path_prefix_lower, target_type, target_id)',
      'CREATE INDEX IF NOT EXISTS kb_permissions_space_prefix ON kb_permissions (tenant_id, space_id, path_prefix_lower)',
    ],
  },
  {
    id: 27,
    statements: [
      'ALTER TABLE kb_spaces ADD COLUMN quota_bytes BIGINT',
      'ALTER TABLE kb_spaces ADD COLUMN retention_days INTEGER',
      'ALTER TABLE users ADD COLUMN can_create_kb_space INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE tenants ADD COLUMN kb_space_manager_cross_dept INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE tenants ADD COLUMN kb_max_spaces_per_creator INTEGER NOT NULL DEFAULT 10',
      'ALTER TABLE tenants ADD COLUMN three_admin_mode INTEGER NOT NULL DEFAULT 0',
    ],
  },
  {
    id: 28,
    statements: [
      `CREATE TABLE IF NOT EXISTS skill_device_tokens (
        tenant_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        token_sealed TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT,
        PRIMARY KEY (tenant_id, device_id))`,
      'CREATE UNIQUE INDEX IF NOT EXISTS skill_device_tokens_hash ON skill_device_tokens (token_hash)',
      'CREATE INDEX IF NOT EXISTS skill_device_tokens_user ON skill_device_tokens (tenant_id, user_id)',
    ],
  },
  {
    id: 29,
    statements: [
      'CREATE INDEX IF NOT EXISTS access_tokens_session ON access_tokens (session_id)',
      'CREATE INDEX IF NOT EXISTS access_tokens_expires ON access_tokens (expires_at)',
      'CREATE INDEX IF NOT EXISTS access_tokens_user ON access_tokens (tenant_id, user_id)',
      'CREATE INDEX IF NOT EXISTS sessions_prev_refresh ON sessions (tenant_id, prev_refresh_hash)',
      'CREATE INDEX IF NOT EXISTS sessions_user_revoked ON sessions (tenant_id, user_id, revoked)',
      'CREATE INDEX IF NOT EXISTS sessions_created ON sessions (tenant_id, created_at)',
      'CREATE INDEX IF NOT EXISTS login_flows_expires ON login_flows (expires_at)',
      'CREATE INDEX IF NOT EXISTS auth_codes_expires ON auth_codes (tenant_id, expires_at)',
      'CREATE INDEX IF NOT EXISTS external_identities_user ON external_identities (tenant_id, user_id, provider)',
      'CREATE INDEX IF NOT EXISTS profile_bindings_by_target ON profile_bindings (tenant_id, target_type, target_id)',
      'CREATE INDEX IF NOT EXISTS kb_permissions_target ON kb_permissions (tenant_id, target_type, target_id)',
      'CREATE INDEX IF NOT EXISTS skill_subscriptions_skill ON skill_subscriptions (tenant_id, skill_id)',
      'CREATE INDEX IF NOT EXISTS mcp_subscriptions_mcp ON mcp_subscriptions (tenant_id, mcp_id)',
      'CREATE INDEX IF NOT EXISTS audit_events_at ON audit_events (tenant_id, at, seq)',
      'CREATE INDEX IF NOT EXISTS audit_events_action ON audit_events (tenant_id, action, seq)',
      'CREATE INDEX IF NOT EXISTS audit_events_received ON audit_events (tenant_id, received_at, seq)',
      'CREATE INDEX IF NOT EXISTS devices_status ON devices (tenant_id, status)',
      'CREATE INDEX IF NOT EXISTS devices_last_seen ON devices (tenant_id, last_seen_at)',
    ],
  },
  {
    id: 30,
    statements: [
      'ALTER TABLE market_skills ADD COLUMN files_sha256 TEXT',
      'ALTER TABLE market_skills ADD COLUMN file_names TEXT',
      'CREATE INDEX IF NOT EXISTS kb_documents_deleted_at ON kb_documents (tenant_id, deleted_at)',
      'CREATE INDEX IF NOT EXISTS kb_documents_space_updated ON kb_documents (tenant_id, space_id, deleted_at, updated_at)',
      'ALTER TABLE gateway_usage ADD COLUMN cost_micros BIGINT NOT NULL DEFAULT 0',
      `CREATE TABLE IF NOT EXISTS user_attributes (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        attr_key TEXT NOT NULL,
        attr_value TEXT NOT NULL,
        PRIMARY KEY (tenant_id, user_id, attr_key))`,
      'CREATE INDEX IF NOT EXISTS user_attributes_lookup ON user_attributes (tenant_id, attr_key, attr_value)',
    ],
  },
  {
    id: 31,
    statements: [
      'ALTER TABLE tenants ADD COLUMN client_download_portal_enabled INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE tenants ADD COLUMN client_download_portal_show_join INTEGER NOT NULL DEFAULT 1',
      'ALTER TABLE tenants ADD COLUMN client_download_max_concurrent INTEGER',
      'ALTER TABLE tenants ADD COLUMN client_download_rate_limit_mbps INTEGER',
      'ALTER TABLE tenants ADD COLUMN client_download_total_rate_limit_mbps INTEGER',
    ],
  },
  {
    id: 32,
    statements: [
      `CREATE TABLE IF NOT EXISTS tenant_security_policies (
        tenant_id TEXT PRIMARY KEY,
        gateway_dlp_enabled INTEGER NOT NULL DEFAULT 0,
        gateway_dlp_action TEXT NOT NULL DEFAULT 'audit',
        gateway_dlp_config_json TEXT NOT NULL DEFAULT '{}',
        client_guardrails_json TEXT NOT NULL DEFAULT '{}',
        overrides_json TEXT NOT NULL DEFAULT '{}',
        dlp_hmac_key_sealed TEXT,
        updated_at BIGINT NOT NULL,
        updated_by TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS audit_events_action_at ON audit_events (tenant_id, action, at)',
    ],
  },
  {
    id: 33,
    statements: [
      "ALTER TABLE kb_spaces ADD COLUMN space_type TEXT NOT NULL DEFAULT 'department'",
      `CREATE TABLE IF NOT EXISTS kb_folders (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        path TEXT NOT NULL,
        path_lower TEXT NOT NULL,
        created_by TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL)`,
      'CREATE UNIQUE INDEX IF NOT EXISTS kb_folders_unique ON kb_folders (tenant_id, space_id, path_lower)',
      'CREATE INDEX IF NOT EXISTS kb_folders_space ON kb_folders (tenant_id, space_id)',
    ],
  },
  {
    id: 34,
    statements: [
      `CREATE TABLE IF NOT EXISTS used_device_proofs (
        tenant_id TEXT NOT NULL,
        proof_hash TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, proof_hash))`,
      'CREATE INDEX IF NOT EXISTS used_device_proofs_exp ON used_device_proofs (expires_at)',
      'CREATE INDEX IF NOT EXISTS used_device_proofs_tenant_exp ON used_device_proofs (tenant_id, expires_at)',
    ],
  },
  {
    id: 35,
    statements: [
      'ALTER TABLE kb_spaces ADD COLUMN min_incremental_revision BIGINT NOT NULL DEFAULT 1',
      'ALTER TABLE kb_documents ADD COLUMN change_revision BIGINT NOT NULL DEFAULT 1',
      'ALTER TABLE kb_folders ADD COLUMN change_revision BIGINT NOT NULL DEFAULT 1',
      'ALTER TABLE kb_folders ADD COLUMN deleted_at BIGINT',
      'UPDATE kb_spaces SET min_incremental_revision = manifest_revision',
      'UPDATE kb_documents SET change_revision = COALESCE((SELECT manifest_revision FROM kb_spaces s WHERE s.tenant_id = kb_documents.tenant_id AND s.id = kb_documents.space_id), 1)',
      'UPDATE kb_folders SET change_revision = COALESCE((SELECT manifest_revision FROM kb_spaces s WHERE s.tenant_id = kb_folders.tenant_id AND s.id = kb_folders.space_id), 1)',
      'CREATE INDEX IF NOT EXISTS kb_documents_space_rev ON kb_documents (tenant_id, space_id, change_revision)',
      'CREATE INDEX IF NOT EXISTS kb_folders_space_rev ON kb_folders (tenant_id, space_id, change_revision)',
      `CREATE TABLE IF NOT EXISTS kb_document_search (
        tenant_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        title TEXT NOT NULL,
        tags_text TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        body_text TEXT NOT NULL,
        indexed_sha256 TEXT NOT NULL DEFAULT '',
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, document_id))`,
      'CREATE INDEX IF NOT EXISTS kb_document_search_space ON kb_document_search (tenant_id, space_id)',
      `INSERT INTO kb_document_search (tenant_id, document_id, space_id, rel_path, title, tags_text, summary_text, body_text, indexed_sha256, updated_at)
       SELECT tenant_id, id, space_id, rel_path, title, COALESCE(tags, ''), COALESCE(summary, ''), '', '', updated_at
       FROM kb_documents
       WHERE deleted_at IS NULL
       ON CONFLICT (tenant_id, document_id) DO NOTHING`,
    ],
    postgresStatements: [
      `CREATE INDEX IF NOT EXISTS kb_document_search_fts ON kb_document_search USING GIN (
        to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(rel_path, '') || ' ' || coalesce(tags_text, '') || ' ' || coalesce(summary_text, '') || ' ' || coalesce(body_text, ''))
      )`,
    ],
    sqliteStatements: [
      `CREATE VIRTUAL TABLE IF NOT EXISTS kb_document_search_fts USING fts5(
        tenant_id UNINDEXED,
        document_id UNINDEXED,
        space_id UNINDEXED,
        rel_path,
        title,
        tags_text,
        summary_text,
        body_text,
        tokenize='unicode61')`,
      `INSERT INTO kb_document_search_fts (tenant_id, document_id, space_id, rel_path, title, tags_text, summary_text, body_text)
       SELECT tenant_id, document_id, space_id, rel_path, title, tags_text, summary_text, body_text
       FROM kb_document_search`,
    ],
  },
  {
    id: 36,
    statements: [
      `ALTER TABLE users ADD COLUMN account_kind TEXT NOT NULL DEFAULT 'human'`,
      `ALTER TABLE users ADD COLUMN owner_user_id TEXT`,
      `CREATE INDEX IF NOT EXISTS users_tenant_kind ON users (tenant_id, account_kind, status)`,
      `CREATE INDEX IF NOT EXISTS users_tenant_owner ON users (tenant_id, owner_user_id)`,
      `ALTER TABLE devices ADD COLUMN device_kind TEXT NOT NULL DEFAULT 'desktop'`,
      `CREATE TABLE IF NOT EXISTS runners (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        department_id TEXT,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL,
        labels_json TEXT NOT NULL DEFAULT '[]',
        max_concurrency INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        version TEXT,
        last_seen_at BIGINT,
        created_at BIGINT NOT NULL,
        revoked_at BIGINT)`,
      `CREATE INDEX IF NOT EXISTS runners_tenant_status ON runners (tenant_id, status, last_seen_at)`,
      `CREATE INDEX IF NOT EXISTS runners_tenant_dept ON runners (tenant_id, department_id, status)`,
      `CREATE TABLE IF NOT EXISTS runner_tokens (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        department_id TEXT,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        labels_json TEXT NOT NULL DEFAULT '[]',
        max_uses INTEGER,
        used_count INTEGER NOT NULL DEFAULT 0,
        expires_at BIGINT,
        created_by TEXT,
        created_at BIGINT NOT NULL,
        revoked_at BIGINT)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS runner_tokens_hash ON runner_tokens (token_hash)`,
      `CREATE INDEX IF NOT EXISTS runner_tokens_tenant ON runner_tokens (tenant_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS scheduled_jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        source_device_id TEXT,
        external_schedule_id TEXT,
        prompt TEXT NOT NULL,
        schedule_kind TEXT NOT NULL,
        schedule_expr TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        target_device_id TEXT,
        runner_labels_json TEXT NOT NULL DEFAULT '[]',
        allowed_models_json TEXT,
        default_model TEXT,
        allowed_mcp_ids_json TEXT NOT NULL DEFAULT '[]',
        allowed_skill_ids_json TEXT,
        allowed_kb_space_ids_json TEXT NOT NULL DEFAULT '[]',
        kb_preload_files INTEGER NOT NULL DEFAULT 0,
        security_profile TEXT NOT NULL DEFAULT 'strict',
        permission_mode TEXT NOT NULL,
        max_concurrency INTEGER NOT NULL DEFAULT 1,
        overlap_policy TEXT NOT NULL DEFAULT 'skip',
        max_attempts INTEGER NOT NULL DEFAULT 1,
        timeout_seconds INTEGER NOT NULL DEFAULT 1800,
        archive_kb_space_id TEXT,
        archive_kb_prefix TEXT,
        notify_policy TEXT NOT NULL DEFAULT 'on_failure',
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at BIGINT,
        last_run_at BIGINT,
        last_run_status TEXT,
        created_by TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS scheduled_jobs_due ON scheduled_jobs (tenant_id, enabled, next_run_at)`,
      `CREATE INDEX IF NOT EXISTS scheduled_jobs_owner ON scheduled_jobs (tenant_id, owner_user_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS scheduled_jobs_personal_ext ON scheduled_jobs (tenant_id, owner_user_id, source_device_id, external_schedule_id)`,
      `CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        job_id TEXT,
        trigger_kind TEXT NOT NULL,
        triggered_by TEXT,
        user_id TEXT NOT NULL,
        runner_id TEXT,
        device_id TEXT,
        required_labels_json TEXT NOT NULL DEFAULT '[]',
        allowed_models_json TEXT,
        default_model TEXT,
        allowed_mcp_ids_json TEXT,
        allowed_skill_ids_json TEXT,
        allowed_kb_space_ids_json TEXT,
        kb_preload_files INTEGER NOT NULL DEFAULT 0,
        security_profile TEXT NOT NULL DEFAULT 'strict',
        gateway_key_sealed TEXT,
        gateway_key_hash TEXT,
        dsh_session_id TEXT,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 1,
        lease_token TEXT,
        lease_expires_at BIGINT,
        lease_heartbeat_at BIGINT,
        exit_code INTEGER,
        exit_signal TEXT,
        timed_out INTEGER NOT NULL DEFAULT 0,
        cancelled INTEGER NOT NULL DEFAULT 0,
        final_reason TEXT,
        error_summary TEXT,
        queued_at BIGINT NOT NULL,
        started_at BIGINT,
        finished_at BIGINT,
        input_tokens BIGINT NOT NULL DEFAULT 0,
        cache_read_tokens BIGINT NOT NULL DEFAULT 0,
        output_tokens BIGINT NOT NULL DEFAULT 0,
        cost_micros BIGINT NOT NULL DEFAULT 0,
        mcp_calls INTEGER NOT NULL DEFAULT 0,
        denial_count INTEGER NOT NULL DEFAULT 0)`,
      `CREATE INDEX IF NOT EXISTS task_runs_tenant_status ON task_runs (tenant_id, status, queued_at)`,
      `CREATE INDEX IF NOT EXISTS task_runs_job_time ON task_runs (tenant_id, job_id, queued_at)`,
      `CREATE INDEX IF NOT EXISTS task_runs_user_time ON task_runs (tenant_id, user_id, queued_at)`,
      `CREATE INDEX IF NOT EXISTS task_runs_device_status ON task_runs (tenant_id, device_id, status, queued_at)`,
      `CREATE INDEX IF NOT EXISTS task_runs_lease_scan ON task_runs (tenant_id, status, lease_expires_at)`,
      `CREATE INDEX IF NOT EXISTS task_runs_runner_status ON task_runs (tenant_id, runner_id, status)`,
      `CREATE INDEX IF NOT EXISTS task_runs_gw_key_hash ON task_runs (tenant_id, gateway_key_hash)`,
      `ALTER TABLE proxy_keys ADD COLUMN run_id TEXT`,
      `ALTER TABLE proxy_keys ADD COLUMN allowed_models_json TEXT`,
      `ALTER TABLE proxy_keys ADD COLUMN allowed_mcp_ids_json TEXT`,
      `CREATE INDEX IF NOT EXISTS proxy_keys_run ON proxy_keys (tenant_id, run_id)`,
      `CREATE TABLE IF NOT EXISTS kb_run_tokens (
        run_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        allowed_space_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS kb_run_tokens_hash ON kb_run_tokens (token_hash)`,
      `CREATE INDEX IF NOT EXISTS kb_run_tokens_tenant_user ON kb_run_tokens (tenant_id, user_id)`,
      `ALTER TABLE gateway_requests ADD COLUMN run_id TEXT`,
      `CREATE INDEX IF NOT EXISTS gateway_requests_run ON gateway_requests (tenant_id, run_id)`,
      `ALTER TABLE mcp_requests ADD COLUMN run_id TEXT`,
      `CREATE INDEX IF NOT EXISTS mcp_requests_run ON mcp_requests (tenant_id, run_id)`,
      `CREATE TABLE IF NOT EXISTS task_run_events (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        dsh_session_id TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'ledger',
        format_version INTEGER NOT NULL DEFAULT 0,
        seq BIGINT NOT NULL,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        occurred_at BIGINT NOT NULL,
        received_at BIGINT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS task_run_events_idem ON task_run_events (tenant_id, run_id, dsh_session_id, channel, format_version, seq)`,
      `CREATE INDEX IF NOT EXISTS task_run_events_run_time ON task_run_events (tenant_id, run_id, occurred_at)`,
      `CREATE TABLE IF NOT EXISTS artifact_blobs (
        tenant_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        storage_key TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        last_referenced_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, sha256))`,
      `CREATE INDEX IF NOT EXISTS artifact_blobs_ref_time ON artifact_blobs (tenant_id, last_referenced_at)`,
      `CREATE TABLE IF NOT EXISTS task_run_artifacts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        mime_type TEXT,
        kb_space_id TEXT,
        kb_document_id TEXT,
        created_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS task_run_artifacts_run ON task_run_artifacts (tenant_id, run_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS task_run_artifacts_run_path ON task_run_artifacts (tenant_id, run_id, rel_path)`,
      `CREATE INDEX IF NOT EXISTS task_run_artifacts_sha ON task_run_artifacts (tenant_id, sha256)`,
    ],
  },
  {
    id: 37,
    statements: [
      `CREATE TABLE IF NOT EXISTS user_preferences (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        manual_plugins_json TEXT NOT NULL DEFAULT '[]',
        default_model_json TEXT,
        ui_prefs_json TEXT NOT NULL DEFAULT '{}',
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, user_id))`,
      `CREATE TABLE IF NOT EXISTS web_workspaces (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        device_id TEXT,
        status TEXT NOT NULL,
        volume_ref TEXT NOT NULL,
        disk_quota_bytes BIGINT NOT NULL,
        memory_limit_bytes BIGINT NOT NULL,
        internal_endpoint TEXT,
        last_active_at BIGINT,
        started_at BIGINT,
        stopped_at BIGINT,
        updated_at BIGINT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS web_workspaces_user ON web_workspaces (tenant_id, user_id)`,
      `CREATE INDEX IF NOT EXISTS web_workspaces_tenant_status ON web_workspaces (tenant_id, status, last_active_at)`,
      `CREATE TABLE IF NOT EXISTS session_catalog (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        dsh_session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        workspace_label TEXT,
        preset TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        updated_at BIGINT NOT NULL,
        deleted_at BIGINT,
        PRIMARY KEY (tenant_id, user_id, device_id, dsh_session_id))`,
      `CREATE INDEX IF NOT EXISTS session_catalog_user_time ON session_catalog (tenant_id, user_id, deleted_at, updated_at)`,
      `CREATE TABLE IF NOT EXISTS device_auth_codes (
        device_code_hash TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_code TEXT NOT NULL,
        client_id TEXT NOT NULL,
        status TEXT NOT NULL,
        user_id TEXT,
        interval_seconds INTEGER NOT NULL DEFAULT 5,
        last_polled_at BIGINT,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS device_auth_codes_user_code ON device_auth_codes (tenant_id, user_code)`,
      `CREATE INDEX IF NOT EXISTS device_auth_codes_expires ON device_auth_codes (tenant_id, expires_at)`,
    ],
  },
  {
    id: 38,
    statements: [
      `CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        run_id TEXT,
        user_id TEXT NOT NULL,
        approver_user_id TEXT,
        device_id TEXT,
        runner_id TEXT,
        kind TEXT NOT NULL,
        tool_name TEXT,
        reason TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        screenshot_sha256 TEXT,
        status TEXT NOT NULL,
        decision_json TEXT,
        decided_by TEXT,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        decided_at BIGINT)`,
      `CREATE INDEX IF NOT EXISTS approval_requests_tenant_status ON approval_requests (tenant_id, status, created_at)`,
      `CREATE INDEX IF NOT EXISTS approval_requests_user_status ON approval_requests (tenant_id, user_id, status)`,
      `CREATE INDEX IF NOT EXISTS approval_requests_approver_status ON approval_requests (tenant_id, approver_user_id, status)`,
      `CREATE INDEX IF NOT EXISTS approval_requests_screenshot ON approval_requests (tenant_id, screenshot_sha256)`,
      `CREATE TABLE IF NOT EXISTS im_channel_bindings (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_chat_id TEXT NOT NULL,
        external_user_id TEXT,
        target_kind TEXT NOT NULL,
        target_user_id TEXT NOT NULL,
        target_device_id TEXT,
        target_job_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_by TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS im_channel_bindings_route ON im_channel_bindings (tenant_id, provider, external_chat_id)`,
      `ALTER TABLE web_workspaces ADD COLUMN workspace_kind TEXT NOT NULL DEFAULT 'web'`,
      `ALTER TABLE web_workspaces ADD COLUMN vnc_internal_endpoint TEXT`,
      `ALTER TABLE devices ADD COLUMN remote_dispatch_enabled INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE task_runs ADD COLUMN permission_mode TEXT`,
      `ALTER TABLE task_runs ADD COLUMN timeout_seconds INTEGER`,
      `CREATE TABLE IF NOT EXISTS approval_screenshot_uploads (
        tenant_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        uploaded_by TEXT NOT NULL,
        run_id TEXT,
        created_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, sha256, uploaded_by))`,
      `CREATE INDEX IF NOT EXISTS approval_screenshot_uploads_created ON approval_screenshot_uploads (tenant_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS im_webhook_dedup (
        tenant_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, provider, dedup_key))`,
      `CREATE INDEX IF NOT EXISTS im_webhook_dedup_expires ON im_webhook_dedup (tenant_id, expires_at)`,
    ],
  },
  {
    id: 39,
    statements: [
      `ALTER TABLE task_runs ADD COLUMN target_workspace_id TEXT`,
      `CREATE INDEX IF NOT EXISTS task_runs_target_workspace ON task_runs (tenant_id, target_workspace_id, status)`,
    ],
  },
  {
    id: 40,
    statements: [
      `ALTER TABLE web_workspaces ADD COLUMN kind_locked_by_admin INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE web_workspaces ADD COLUMN last_gui_active_at BIGINT`,
      `ALTER TABLE web_workspaces ADD COLUMN pending_workspace_kind TEXT`,
      `CREATE INDEX IF NOT EXISTS web_workspaces_tenant_kind_status ON web_workspaces (tenant_id, workspace_kind, status)`,
      `ALTER TABLE task_runs ADD COLUMN parent_run_id TEXT`,
      `ALTER TABLE task_runs ADD COLUMN handed_off_to_run_id TEXT`,
      `ALTER TABLE task_runs ADD COLUMN im_provider TEXT`,
      `ALTER TABLE task_runs ADD COLUMN im_chat_id TEXT`,
      `CREATE INDEX IF NOT EXISTS task_runs_parent ON task_runs (tenant_id, parent_run_id)`,
    ],
  },
  {
    id: 41,
    statements: [
      `CREATE TABLE IF NOT EXISTS im_channel_accounts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        scope TEXT NOT NULL,
        owner_user_id TEXT,
        label TEXT NOT NULL,
        transport_mode TEXT NOT NULL,
        external_bot_id TEXT,
        config_sealed TEXT NOT NULL,
        cursor_json TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        revision BIGINT NOT NULL DEFAULT 1,
        pool_tag TEXT NOT NULL DEFAULT 'default',
        lease_owner TEXT,
        lease_expires_at BIGINT,
        status TEXT NOT NULL DEFAULT 'disconnected',
        last_connected_at BIGINT,
        last_error TEXT,
        revoked_at BIGINT,
        created_by TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS im_channel_accounts_reconcile ON im_channel_accounts (tenant_id, transport_mode, pool_tag, enabled, revoked_at)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS im_channel_accounts_user_active ON im_channel_accounts (tenant_id, owner_user_id, provider) WHERE owner_user_id IS NOT NULL AND revoked_at IS NULL`,
      `CREATE TABLE IF NOT EXISTS im_user_links (
        tenant_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_subject TEXT NOT NULL,
        user_id TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, provider, external_subject))`,
      `CREATE INDEX IF NOT EXISTS im_user_links_user ON im_user_links (tenant_id, user_id)`,
      `CREATE TABLE IF NOT EXISTS im_chat_sessions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_chat_id TEXT NOT NULL,
        thread_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL,
        device_id TEXT,
        dsh_session_id TEXT,
        active_run_id TEXT,
        last_run_id TEXT,
        reply_handle_json TEXT,
        reply_handle_expires_at BIGINT,
        updated_at BIGINT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS im_chat_sessions_route ON im_chat_sessions (tenant_id, account_id, external_chat_id, thread_id)`,
      `CREATE INDEX IF NOT EXISTS im_chat_sessions_user ON im_chat_sessions (tenant_id, user_id, updated_at)`,
      `CREATE TABLE IF NOT EXISTS im_session_queue (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        reply_handle_json TEXT,
        created_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS im_session_queue_fifo ON im_session_queue (tenant_id, session_id, created_at, id)`,
      `CREATE TABLE IF NOT EXISTS im_bind_codes (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        account_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        target_kind TEXT,
        target_user_id TEXT,
        target_job_id TEXT,
        target_device_id TEXT,
        allowed_user_ids_json TEXT,
        allowed_dept_ids_json TEXT,
        allow_prompt_override INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        consumed_at BIGINT)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS im_bind_codes_hash ON im_bind_codes (code_hash)`,
      `CREATE INDEX IF NOT EXISTS im_bind_codes_tenant_exp ON im_bind_codes (tenant_id, expires_at)`,
      `CREATE TABLE IF NOT EXISTS im_outbound_deliveries (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_chat_id TEXT NOT NULL,
        thread_id TEXT NOT NULL DEFAULT '',
        session_id TEXT,
        kind TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        reply_handle_json TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at BIGINT NOT NULL,
        last_error TEXT,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        sent_at BIGINT)`,
      `CREATE INDEX IF NOT EXISTS im_outbound_deliveries_due ON im_outbound_deliveries (tenant_id, status, next_attempt_at)`,
      `CREATE INDEX IF NOT EXISTS im_outbound_deliveries_session ON im_outbound_deliveries (tenant_id, session_id, status)`,
      `ALTER TABLE im_channel_bindings ADD COLUMN account_id TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE im_channel_bindings ADD COLUMN allowed_user_ids_json TEXT`,
      `ALTER TABLE im_channel_bindings ADD COLUMN allowed_dept_ids_json TEXT`,
      `ALTER TABLE im_channel_bindings ADD COLUMN allow_prompt_override INTEGER NOT NULL DEFAULT 0`,
      `DROP INDEX IF EXISTS im_channel_bindings_route`,
      `CREATE UNIQUE INDEX IF NOT EXISTS im_channel_bindings_account_route ON im_channel_bindings (tenant_id, provider, account_id, external_chat_id)`,
      `ALTER TABLE task_runs ADD COLUMN im_account_id TEXT`,
      `ALTER TABLE task_runs ADD COLUMN im_thread_id TEXT`,
      `ALTER TABLE task_runs ADD COLUMN im_session_id TEXT`,
      `ALTER TABLE task_runs ADD COLUMN final_reply_text TEXT`,
      `ALTER TABLE approval_requests ADD COLUMN short_code TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS approval_requests_pending_code ON approval_requests (tenant_id, short_code) WHERE status = 'pending' AND short_code IS NOT NULL`,
    ],
  },
  {
    id: 42,
    statements: [
      `ALTER TABLE im_webhook_dedup ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'`,
      `ALTER TABLE im_webhook_dedup ADD COLUMN result_json TEXT`,
      `ALTER TABLE im_webhook_dedup ADD COLUMN updated_at BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE im_session_queue ADD COLUMN state TEXT NOT NULL DEFAULT 'queued'`,
      `ALTER TABLE im_session_queue ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE im_session_queue ADD COLUMN claimed_at BIGINT`,
      `ALTER TABLE im_session_queue ADD COLUMN next_retry_at BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE im_session_queue ADD COLUMN last_error TEXT`,
      `ALTER TABLE im_session_queue ADD COLUMN user_id TEXT`,
      `ALTER TABLE im_chat_sessions ADD COLUMN sender_subject TEXT`,
      `ALTER TABLE task_runs ADD COLUMN completed_lease_hash TEXT`,
      `CREATE INDEX IF NOT EXISTS im_session_queue_retry ON im_session_queue (tenant_id, state, next_retry_at)`,
    ],
  },
  {
    id: 43,
    statements: [
      `ALTER TABLE task_runs ADD COLUMN im_reply_handle_json TEXT`,
      `ALTER TABLE im_outbound_deliveries ADD COLUMN chat_type TEXT`,
    ],
  },
  {
    id: 44,
    statements: [
      `ALTER TABLE kb_documents ADD COLUMN doc_revision BIGINT NOT NULL DEFAULT 1`,
      `UPDATE kb_documents SET doc_revision = current_version WHERE current_version > 1`,
      `CREATE TABLE IF NOT EXISTS task_run_post_actions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        action_kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at BIGINT NOT NULL,
        last_error TEXT,
        result_json TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        finished_at BIGINT)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS task_run_post_actions_run_kind ON task_run_post_actions (tenant_id, run_id, action_kind)`,
      `CREATE INDEX IF NOT EXISTS task_run_post_actions_due ON task_run_post_actions (tenant_id, status, next_attempt_at)`,
      `ALTER TABLE im_outbound_deliveries ADD COLUMN dedup_key TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS im_outbound_deliveries_dedup ON im_outbound_deliveries (tenant_id, dedup_key) WHERE dedup_key IS NOT NULL`,
      `ALTER TABLE task_runs ADD COLUMN im_queue_item_id TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS task_runs_im_queue_item ON task_runs (tenant_id, im_queue_item_id)`,
      `ALTER TABLE im_chat_sessions ADD COLUMN session_version BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE task_runs ADD COLUMN im_session_version BIGINT`,
      `ALTER TABLE session_catalog ADD COLUMN sync_revision BIGINT NOT NULL DEFAULT 0`,
      `UPDATE scheduled_jobs SET next_run_at = NULL WHERE next_run_at IS NOT NULL AND (next_run_at < 0 OR next_run_at > 253402300799999)`,
      `UPDATE scheduled_jobs SET last_run_at = NULL WHERE last_run_at IS NOT NULL AND (last_run_at < 0 OR last_run_at > 253402300799999)`,
      `CREATE INDEX IF NOT EXISTS approval_requests_run_status ON approval_requests (tenant_id, run_id, status)`,
      `CREATE INDEX IF NOT EXISTS approval_requests_tenant_status_expires ON approval_requests (tenant_id, status, expires_at, id)`,
      `CREATE INDEX IF NOT EXISTS approval_requests_tenant_status_created ON approval_requests (tenant_id, status, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_runs_tenant_queued ON task_runs (tenant_id, queued_at, id)`,
      `CREATE INDEX IF NOT EXISTS scheduled_jobs_personal_list ON scheduled_jobs (tenant_id, owner_user_id, source_kind, updated_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_run_events_run_order ON task_run_events (tenant_id, run_id, occurred_at, seq, id)`,
      `CREATE INDEX IF NOT EXISTS task_run_events_run_channel_order ON task_run_events (tenant_id, run_id, channel, occurred_at, seq, id)`,
      `CREATE TABLE IF NOT EXISTS personal_schedule_sync_chunks (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        source_device_id TEXT NOT NULL,
        sync_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        total_chunks INTEGER NOT NULL,
        entries_json TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, user_id, source_device_id, sync_id, chunk_index))`,
      `CREATE INDEX IF NOT EXISTS personal_schedule_sync_chunks_exp ON personal_schedule_sync_chunks (tenant_id, expires_at)`,
      `CREATE TABLE IF NOT EXISTS browser_sessions (
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        state TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        device_id TEXT,
        runner_id TEXT,
        run_id TEXT,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, session_id))`,
      `CREATE INDEX IF NOT EXISTS browser_sessions_tenant_exp ON browser_sessions (tenant_id, expires_at)`,
      `CREATE INDEX IF NOT EXISTS browser_sessions_tenant_owner ON browser_sessions (tenant_id, owner_key, expires_at)`,
      `CREATE INDEX IF NOT EXISTS browser_sessions_tenant_user ON browser_sessions (tenant_id, user_id)`,
      `CREATE INDEX IF NOT EXISTS browser_sessions_tenant_device ON browser_sessions (tenant_id, device_id)`,
      `CREATE INDEX IF NOT EXISTS browser_sessions_tenant_run ON browser_sessions (tenant_id, run_id)`,
    ],
    sqliteStatements: [
      `UPDATE scheduled_jobs SET next_run_at = NULL WHERE next_run_at IS NOT NULL AND typeof(next_run_at) <> 'integer'`,
      `UPDATE scheduled_jobs SET last_run_at = NULL WHERE last_run_at IS NOT NULL AND typeof(last_run_at) <> 'integer'`,
    ],
  },
]

const MIGRATIONS: readonly Migration[] = [...MIGRATIONS_BASE, ...MIGRATIONS_POST44]

async function applyMigrations(db: Db): Promise<void> {
  await db.run('CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at BIGINT NOT NULL)')
  const applied = new Set((await db.all<{ id: number }>('SELECT id FROM schema_migrations')).map(row => row.id))
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue
    await db.transaction(async (tx) => {
      if (tx.engine === 'postgres') await tx.run('SET LOCAL statement_timeout = 0')
      for (const statement of migration.statements) await tx.run(statement)
      const dialectStatements = tx.engine === 'postgres' ? migration.postgresStatements : migration.sqliteStatements
      for (const statement of dialectStatements ?? []) await tx.run(statement)
      if (migration.postApply !== undefined) await migration.postApply(tx)
      const appliedAt = Date.now()
      if (migration.id === 13) await tx.run('UPDATE audit_events SET received_at = $1 WHERE received_at IS NULL', [appliedAt])
      await tx.run('INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)', [migration.id, appliedAt])
    })
  }
}

export async function migrate(db: Db): Promise<void> {
  if (db.engine === 'postgres' && db.withBlockingLock !== undefined) {
    await db.withBlockingLock(leaderLockId('platform', 'schema_migrations'), () => applyMigrations(db))
    return
  }
  await applyMigrations(db)
}
