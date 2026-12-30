import assert from 'node:assert/strict'
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { crc32 } from 'node:zlib'
import { createApp } from '../../../apps/server/src/app.ts'
import { assertNoLegacyEnvVars, loadConfig } from '../../../apps/server/src/config.ts'
import { createSealer } from '../../../apps/server/src/crypto.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { migrateLegacy } from '../../../apps/server/src/migrate-legacy.ts'
import { migrate } from '../../../apps/server/src/migrations.ts'

export function registerLegacyMigrationTests() {
test('offline legacy server migration (SQLite rename, orphan WAL guard, and optional PostgreSQL migration)', async () => {
function buildStoredZip(filename, content) {
  const nameBuf = Buffer.from(filename, 'utf8')
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  const crc = crc32(data) >>> 0

  const lfh = Buffer.alloc(30 + nameBuf.length)
  lfh.writeUInt32LE(0x04034b50, 0)
  lfh.writeUInt16LE(20, 4)
  lfh.writeUInt16LE(0, 6)
  lfh.writeUInt16LE(0, 8) // method: stored
  lfh.writeUInt16LE(0, 10)
  lfh.writeUInt16LE(0, 12)
  lfh.writeUInt32LE(crc, 14)
  lfh.writeUInt32LE(data.length, 18)
  lfh.writeUInt32LE(data.length, 22)
  lfh.writeUInt16LE(nameBuf.length, 26)
  lfh.writeUInt16LE(0, 28)
  nameBuf.copy(lfh, 30)

  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(20, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt16LE(0, 8)
  cd.writeUInt16LE(0, 10)
  cd.writeUInt16LE(0, 12)
  cd.writeUInt16LE(0, 14)
  cd.writeUInt32LE(crc, 16)
  cd.writeUInt32LE(data.length, 20)
  cd.writeUInt32LE(data.length, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  cd.writeUInt16LE(0, 30)
  cd.writeUInt16LE(0, 32)
  cd.writeUInt16LE(0, 34)
  cd.writeUInt16LE(0, 36)
  cd.writeUInt32LE(0, 38)
  cd.writeUInt32LE(0, 42)
  nameBuf.copy(cd, 46)

  const cdOffset = lfh.length + data.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([lfh, data, cd, eocd])
}

function legacySealWithSecret(secret, plain) {
  const key = Buffer.from(hkdfSync('sha256', secret, 'dsh-desktop-pro-server', 'seal-v1', 32))
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}

const migSecret = 's'.repeat(48)
// Startup env guard must reject leftover DSH_* variables and point to DSMATRIX_* replacements.
assert.throws(
  () => assertNoLegacyEnvVars({ DSH_PUBLIC_URL: 'https://legacy.example.com' }),
  /DSH_PUBLIC_URL.*DSMATRIX_PUBLIC_URL/,
)
assert.throws(
  () => loadConfig({ DSH_PUBLIC_URL: 'https://legacy.example.com', DSMATRIX_PUBLIC_URL: 'https://new.example.com', DSMATRIX_SERVER_SECRET: migSecret }),
  /DSH_PUBLIC_URL.*DSMATRIX_PUBLIC_URL/,
)

async function runLegacyMigrationSuite({ label, seedUrl, targetUrl, expectSqliteRename, legacySqlitePath, newSqlitePath }) {
  const migWork = mkdtempSync(join(tmpdir(), `dsmatrix-migrate-${label}-`))
  try {
    const releasesDir = join(migWork, 'client-releases')
    const packsDir = join(migWork, 'runtime-packs')
    mkdirSync(join(releasesDir, 'default'), { recursive: true })
    mkdirSync(join(packsDir, 'default'), { recursive: true })

    const legacyAssetSha = 'a'.repeat(64)
    const newAssetSha = 'b'.repeat(64)
    const legacyZipSha = 'c'.repeat(64)
    const newZipSha = 'd'.repeat(64)
    const legacyAssetFile = join(releasesDir, 'default', legacyAssetSha + '.bin')
    const newAssetFile = join(releasesDir, 'default', newAssetSha + '.bin')
    const legacyZipFile = join(packsDir, 'default', legacyZipSha + '.zip')
    const newZipFile = join(packsDir, 'default', newZipSha + '.zip')
    writeFileSync(legacyAssetFile, Buffer.from('legacy-installer-bytes'))
    writeFileSync(newAssetFile, Buffer.from('new-installer-bytes'))
    writeFileSync(legacyZipFile, buildStoredZip('runtime.json', JSON.stringify({ schema: 'dsh-desktop-pro/agent-runtime-manifest', version: '1.0.0' })))
    writeFileSync(newZipFile, buildStoredZip('runtime.json', JSON.stringify({ schema: 'dsmatrix/agent-runtime-manifest', version: '1.0.1' })))

    const seedDb = await openDb(seedUrl)
    const now = Date.now()
    try {
      await migrate(seedDb)
      await seedDb.run('INSERT INTO tenants (id, name, config_revision, created_at) VALUES ($1, $2, 1, $3)', ['default', 'Default Org', now])
      await seedDb.run('INSERT INTO tenants (id, name, config_revision, created_at) VALUES ($1, $2, 1, $3)', ['other', 'Other Org', now])
      await seedDb.run(
        'INSERT INTO users (id, tenant_id, name, email, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        ['u_mig', 'default', 'Ada', 'ada@acme.example', 'admin', 'active', now, now],
      )
      await seedDb.run(
        'INSERT INTO org_keys (tenant_id, key_id, public_key, private_key_sealed, active, created_at) VALUES ($1, $2, $3, $4, 1, $5)',
        ['default', 'k1', 'pub-pem', legacySealWithSecret(migSecret, 'priv-pem-secret'), now],
      )
      await seedDb.run(
        'INSERT INTO upstreams (id, tenant_id, name, base_url, key_sealed, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['up1', 'default', 'DeepSeek', 'https://api.deepseek.com/v1', legacySealWithSecret(migSecret, 'sk-upstream-secret'), now, now],
      )
      await seedDb.run(
        'INSERT INTO identity_settings (tenant_id, directory_sealed, oidc_sealed, updated_at) VALUES ($1, $2, $3, $4)',
        ['default', legacySealWithSecret(migSecret, '{"appSecret":"feishu-sec"}'), legacySealWithSecret(migSecret, '{"clientSecret":"oidc-sec"}'), now],
      )
      await seedDb.run(
        'INSERT INTO market_mcps (tenant_id, id, title, description, distribution, config, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8)',
        [
          'default',
          'mcp1',
          'Corp MCP',
          'desc',
          'optional',
          'sealed:' + legacySealWithSecret(
            migSecret,
            JSON.stringify({
              transport: 'streamable-http',
              url: 'https://mcp.acme.example/sse',
              headers: { Authorization: 'Bearer mcp-secret' },
            }),
          ),
          now,
          now,
        ],
      )
      await seedDb.run(
        'INSERT INTO profiles (id, tenant_id, name, current_version, created_at, updated_at) VALUES ($1, $2, $3, 1, $4, $5)',
        ['p1', 'default', 'Company', now, now],
      )
      await seedDb.run(
        'INSERT INTO profiles (id, tenant_id, name, current_version, created_at, updated_at) VALUES ($1, $2, $3, 1, $4, $5)',
        ['p2', 'default', 'Legacy Runtime Only', now, now],
      )
      await seedDb.run(
        'INSERT INTO profile_versions (tenant_id, profile_id, version, spec, created_at) VALUES ($1, $2, 1, $3, $4)',
        [
          'default',
          'p1',
          JSON.stringify({
            models: { providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', credential: 'DSH_ORG_GATEWAY_KEY', models: [{ id: 'm1' }] } } },
            credentials: { DSH_ORG_GATEWAY_KEY: '', PERSONAL_KEEP: 'val' },
            plugins: { indexes: ['https://bruc3van.com/dsh-plugins/index.json', 'https://custom.example/index.json'] },
            agentRuntime: {
              python: 'bundled',
              packages: {
                'mac-arm64': { sha256: legacyZipSha },
                'win-x64': { sha256: newZipSha },
              },
            },
          }),
          now,
        ],
      )
      await seedDb.run(
        'INSERT INTO profile_versions (tenant_id, profile_id, version, spec, created_at) VALUES ($1, $2, 1, $3, $4)',
        [
          'default',
          'p2',
          JSON.stringify({
            agentRuntime: {
              packages: {
                'mac-arm64': { sha256: legacyZipSha },
              },
            },
          }),
          now,
        ],
      )
      // Duplicate scenario on 'default' (both old and new URL exist) + rewrite scenario on 'other'.
      await seedDb.run(
        'INSERT INTO market_sources (id, tenant_id, url, title, plugin_count, created_at) VALUES ($1, $2, $3, $4, 1, $5)',
        ['src_old_default', 'default', 'https://bruc3van.com/dsh-plugins/index.json', 'Old', now],
      )
      await seedDb.run(
        'INSERT INTO market_sources (id, tenant_id, url, title, plugin_count, created_at) VALUES ($1, $2, $3, $4, 2, $5)',
        ['src_new_default', 'default', 'https://dsh-market-pro.com/index.json', 'New', now],
      )
      await seedDb.run(
        'INSERT INTO market_sources (id, tenant_id, url, title, plugin_count, created_at) VALUES ($1, $2, $3, $4, 3, $5)',
        ['src_old_other', 'other', 'https://bruc3van.com/dsh-plugins/index.json', 'Other Old', now],
      )
      await seedDb.run(
        'INSERT INTO devices (id, tenant_id, user_id, public_key, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['dev1', 'default', 'u_mig', 'dev-pub', 'active', now, now],
      )
      await seedDb.run(
        'INSERT INTO sessions (id, tenant_id, user_id, kind, created_at, expires_at, revoked) VALUES ($1, $2, $3, $4, $5, $6, 0)',
        ['sess1', 'default', 'u_mig', 'client', now, now + 10000],
      )
      await seedDb.run(
        'INSERT INTO access_tokens (token_hash, tenant_id, session_id, user_id, expires_at) VALUES ($1, $2, $3, $4, $5)',
        ['th1', 'default', 'sess1', 'u_mig', now + 10000],
      )
      await seedDb.run(
        'INSERT INTO proxy_keys (key_hash, tenant_id, user_id, device_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        ['pk1', 'default', 'u_mig', 'dev1', now],
      )
      await seedDb.run(
        'INSERT INTO device_keys (tenant_id, device_id, user_id, gateway, key_sealed, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        ['default', 'dev1', 'u_mig', 'litellm', legacySealWithSecret(migSecret, 'sk-litellm-legacy-key'), now],
      )
      await seedDb.run(
        'INSERT INTO client_releases (tenant_id, version, notes, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
        ['default', '0.12.0', 'legacy', 'published', now, now],
      )
      await seedDb.run(
        'INSERT INTO client_releases (tenant_id, version, notes, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
        ['default', '0.13.0', 'new', 'draft', now, now],
      )
      await seedDb.run(
        'INSERT INTO client_release_assets (tenant_id, version, platform, filename, sha256, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5, 22, $6)',
        ['default', '0.12.0', 'win-x64', 'dsh-desktop-pro-0.12.0-win-x64.exe', legacyAssetSha, now],
      )
      await seedDb.run(
        'INSERT INTO client_release_assets (tenant_id, version, platform, filename, sha256, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5, 19, $6)',
        ['default', '0.13.0', 'win-x64', 'dsmatrix-0.13.0-win-x64.exe', newAssetSha, now],
      )
      await seedDb.run(
        'INSERT INTO agent_runtime_packages (tenant_id, sha256, platform, runtime_version, python_version, filename, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5, $6, 100, $7)',
        ['default', legacyZipSha, 'mac-arm64', '1.0.0', '3.12.16', 'old.zip', now],
      )
      await seedDb.run(
        'INSERT INTO agent_runtime_packages (tenant_id, sha256, platform, runtime_version, python_version, filename, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5, $6, 100, $7)',
        ['default', newZipSha, 'win-x64', '1.0.1', '3.12.16', 'new.zip', now],
      )
    } finally {
      await seedDb.close()
    }

    // Starting new server on an unmigrated database must fail with explicit migration guidance (both matching and mismatched tenant ID, S1).
    const preMigConfig = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: migSecret,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: 'default',
      DSMATRIX_TENANT_NAME: 'Default Org',
      DSMATRIX_CLIENT_RELEASES_DIR: releasesDir,
      DSMATRIX_RUNTIME_PACKS_DIR: packsDir,
    })
    const mismatchedTenantConfig = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: migSecret,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: 'wrong-tenant-id',
      DSMATRIX_TENANT_NAME: 'Wrong Org',
      DSMATRIX_CLIENT_RELEASES_DIR: releasesDir,
      DSMATRIX_RUNTIME_PACKS_DIR: packsDir,
    })
    for (const cfg of [preMigConfig, mismatchedTenantConfig]) {
      const preCheckDb = await openDb(seedUrl)
      try {
        await assert.rejects(() => createApp({ config: cfg, db: preCheckDb }), /migrate-legacy|DSMATRIX_SERVER_SECRET|decrypt/i)
      } finally {
        await preCheckDb.close()
      }
    }

    // Transaction failure via onBeforeCommit must roll back DB changes, leave SQLite unrenamed (B8), and leave all disk files untouched.
    await assert.rejects(
      () =>
        migrateLegacy({
          databaseUrl: targetUrl,
          secret: migSecret,
          clientReleasesDir: releasesDir,
          runtimePacksDir: packsDir,
          onBeforeCommit: () => {
            throw new Error('simulated commit abort')
          },
        }),
      /simulated commit abort/,
    )
    assert.equal(existsSync(legacyAssetFile), true)
    assert.equal(existsSync(legacyZipFile), true)
    if (expectSqliteRename) {
      assert.equal(existsSync(legacySqlitePath), true, 'failed migration must not rename dsh-server.sqlite')
      assert.equal(existsSync(newSqlitePath), false, 'failed migration must not create dsmatrix-server.sqlite')
    }
    const rbCheck = await openDb(seedUrl)
    try {
      const k = await rbCheck.get('SELECT private_key_sealed FROM org_keys WHERE key_id = $1', ['k1'])
      assert.throws(() => createSealer(migSecret).open(k.private_key_sealed))
      assert.equal(Number((await rbCheck.get('SELECT COUNT(*) AS n FROM client_releases')).n), 2)
    } finally {
      await rbCheck.close()
    }

    // Successful migration (with whitespace-padded secret to verify B9 trim): renames sqlite, rotates ciphertexts, updates profiles/sources, prunes dangling runtime refs (B7), clears sessions/devices, drops legacy files.
    const migRes = await migrateLegacy({
      databaseUrl: targetUrl,
      secret: `  ${migSecret} \n`,
      clientReleasesDir: releasesDir,
      runtimePacksDir: packsDir,
    })
    assert.equal(migRes.sqliteRenamed, expectSqliteRename)
    assert.equal(migRes.orgKeysReencrypted, 1)
    assert.equal(migRes.upstreamsReencrypted, 1)
    assert.equal(migRes.identitySettingsReencrypted, 1)
    assert.equal(migRes.marketMcpsReencrypted, 1)
    assert.equal(migRes.profilesUpdated, 2)
    assert.deepEqual(migRes.affectedProfileIds, ['p1', 'p2'])
    assert.equal(migRes.marketSourcesUpdated, 2)
    assert.equal(migRes.devicesDeleted, 1)
    assert.equal(migRes.sessionsDeleted, 1)
    assert.equal(migRes.deviceKeysDeleted, 1)
    assert.equal(migRes.proxyKeysDeleted, 1)
    assert.equal(migRes.sessionsClearedSkipped, false)
    assert.equal(migRes.clientReleaseAssetsDeleted, 1)
    assert.equal(migRes.clientReleasesDeleted, 1)
    assert.equal(migRes.runtimePacksDeleted, 1)
    assert.equal(migRes.missingRuntimePackFiles, 0)
    assert.equal(migRes.diskFilesDeleted, 2)
    assert.equal(migRes.litellmRevocations.length, 1)
    assert.equal(migRes.litellmRevocations[0].userId, 'u_mig')
    assert.equal(migRes.litellmRevocations[0].keyPrefix, 'sk-litel...')
    if (expectSqliteRename) {
      assert.equal(existsSync(legacySqlitePath), false)
      assert.equal(existsSync(newSqlitePath), true)
    }
    assert.equal(existsSync(legacyAssetFile), false)
    assert.equal(existsSync(legacyZipFile), false)
    assert.equal(existsSync(newAssetFile), true)
    assert.equal(existsSync(newZipFile), true)

    const newSealer = createSealer(migSecret)
    const checkDb = await openDb(targetUrl)
    try {
      const orgKey = await checkDb.get('SELECT private_key_sealed FROM org_keys WHERE tenant_id = $1 AND key_id = $2', ['default', 'k1'])
      assert.equal(newSealer.open(orgKey.private_key_sealed), 'priv-pem-secret')
      const up = await checkDb.get('SELECT key_sealed FROM upstreams WHERE id = $1', ['up1'])
      assert.equal(newSealer.open(up.key_sealed), 'sk-upstream-secret')
      const idSet = await checkDb.get('SELECT directory_sealed, oidc_sealed FROM identity_settings WHERE tenant_id = $1', ['default'])
      assert.equal(newSealer.open(idSet.directory_sealed), '{"appSecret":"feishu-sec"}')
      assert.equal(newSealer.open(idSet.oidc_sealed), '{"clientSecret":"oidc-sec"}')
      const mcp = await checkDb.get('SELECT config FROM market_mcps WHERE id = $1', ['mcp1'])
      assert.equal(mcp.config.startsWith('sealed:'), true)
      const mcpCfg = JSON.parse(newSealer.open(mcp.config.slice('sealed:'.length)))
      assert.equal(mcpCfg.headers.Authorization, 'Bearer mcp-secret')
      const prof1 = await checkDb.get('SELECT spec FROM profile_versions WHERE profile_id = $1', ['p1'])
      const prof1Spec = JSON.parse(prof1.spec)
      assert.equal(prof1Spec.models.providers.gw.credential, 'DSMATRIX_ORG_GATEWAY_KEY')
      assert.equal(prof1Spec.credentials.DSMATRIX_ORG_GATEWAY_KEY, '')
      assert.equal(prof1Spec.credentials.DSH_ORG_GATEWAY_KEY, undefined)
      assert.deepEqual(prof1Spec.plugins.indexes, ['https://dsh-market-pro.com/index.json', 'https://custom.example/index.json'])
      assert.equal(prof1Spec.agentRuntime.packages['mac-arm64'], undefined, 'dangling legacy runtime ref removed')
      assert.equal(prof1Spec.agentRuntime.packages['win-x64'].sha256, newZipSha, 'valid DSMatrix runtime ref preserved')
      const prof2 = await checkDb.get('SELECT spec FROM profile_versions WHERE profile_id = $1', ['p2'])
      const prof2Spec = JSON.parse(prof2.spec)
      assert.equal(prof2Spec.agentRuntime, undefined, 'empty agentRuntime removed cleanly')
      const defSources = await checkDb.all('SELECT url FROM market_sources WHERE tenant_id = $1', ['default'])
      assert.deepEqual(defSources.map(r => r.url), ['https://dsh-market-pro.com/index.json'])
      const otherSources = await checkDb.all('SELECT url FROM market_sources WHERE tenant_id = $1', ['other'])
      assert.deepEqual(otherSources.map(r => r.url), ['https://dsh-market-pro.com/index.json'])
    } finally {
      await checkDb.close()
    }

    // Migrated database boots cleanly in DSMatrix server and passes org_keys decryption startup check.
    const migratedApp = await createApp({ config: preMigConfig, db: await openDb(targetUrl) })
    await migratedApp.close()

    // S2: Seed an active post-migration DSMatrix device/session and verify accidental re-run does NOT wipe it unless --force-clear-sessions is passed.
    const liveDb = await openDb(targetUrl)
    try {
      await liveDb.run(
        'INSERT INTO devices (id, tenant_id, user_id, public_key, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['dev_live', 'default', 'u_mig', 'live-pub', 'active', now, now],
      )
      await liveDb.run(
        'INSERT INTO sessions (id, tenant_id, user_id, kind, created_at, expires_at, revoked) VALUES ($1, $2, $3, $4, $5, $6, 0)',
        ['sess_live', 'default', 'u_mig', 'client', now, now + 10000],
      )
      await liveDb.run(
        'INSERT INTO device_keys (tenant_id, device_id, user_id, gateway, key_sealed, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        ['default', 'dev_live', 'u_mig', 'litellm', newSealer.seal('sk-dsmatrix-live-key'), now],
      )
    } finally {
      await liveDb.close()
    }

    const secondRun = await migrateLegacy({
      databaseUrl: targetUrl,
      secret: migSecret,
      clientReleasesDir: releasesDir,
      runtimePacksDir: packsDir,
    })
    assert.equal(secondRun.sqliteRenamed, false)
    assert.equal(secondRun.orgKeysReencrypted, 0)
    assert.equal(secondRun.profilesUpdated, 0)
    assert.equal(secondRun.sessionsClearedSkipped, true, 'accidental re-run on live DSMatrix DB preserves active sessions')
    assert.equal(secondRun.devicesDeleted, 0)
    assert.equal(secondRun.sessionsDeleted, 0)

    const forcedRun = await migrateLegacy({
      databaseUrl: targetUrl,
      secret: migSecret,
      clientReleasesDir: releasesDir,
      runtimePacksDir: packsDir,
      forceClearSessions: true,
    })
    assert.equal(forcedRun.sessionsClearedSkipped, false)
    assert.equal(forcedRun.devicesDeleted, 1)
    assert.equal(forcedRun.sessionsDeleted, 1)

    console.log(`✓ legacy server migration (${label}: salt rotation, runtime-ref cleanup, rollback, post-launch guard, startup guards) verified`)
  } finally {
    rmSync(migWork, { recursive: true, force: true })
  }
}

// SQLite migration suite + orphan WAL sidecar protection (B8).
const sqliteMigDir = mkdtempSync(join(tmpdir(), 'dsmatrix-sqlite-mig-'))
try {
  const legacySqlitePath = join(sqliteMigDir, 'dsh-server.sqlite')
  const newSqlitePath = join(sqliteMigDir, 'dsmatrix-server.sqlite')
  await runLegacyMigrationSuite({
    label: 'sqlite',
    seedUrl: 'sqlite:' + legacySqlitePath,
    targetUrl: 'sqlite:' + newSqlitePath,
    expectSqliteRename: true,
    legacySqlitePath,
    newSqlitePath,
  })

  const orphanDir = join(sqliteMigDir, 'orphan-wal')
  mkdirSync(orphanDir, { recursive: true })
  const orphanTarget = join(orphanDir, 'dsmatrix-server.sqlite')
  writeFileSync(orphanTarget + '-wal', 'stale-wal')
  await assert.rejects(
    () => migrateLegacy({ databaseUrl: 'sqlite:' + orphanTarget, secret: migSecret }),
    /orphan sidecar/i,
  )
} finally {
  rmSync(sqliteMigDir, { recursive: true, force: true })
}

// PostgreSQL migration suite (B11) when DSMATRIX_CHECK_MIGRATE_DATABASE_URL is provided.
if (process.env.DSMATRIX_CHECK_MIGRATE_DATABASE_URL) {
  const pgMigUrl = process.env.DSMATRIX_CHECK_MIGRATE_DATABASE_URL
  await runLegacyMigrationSuite({
    label: 'postgres',
    seedUrl: pgMigUrl,
    targetUrl: pgMigUrl,
    expectSqliteRename: false,
  })
}
})

// Self-signed HTTPS + DSMATRIX_TLS_CA_FILE end-to-end integration test.
}
