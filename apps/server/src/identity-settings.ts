import type { Auth } from './auth.ts'
import type { DirectoryConfig, OidcConfig, ServerConfig } from './config.ts'
import type { Sealer } from './crypto.ts'
import type { createRevisionNotifier, Db } from './db.ts'
import { identityConfigFingerprint } from './identity/fingerprint.ts'
import { createIdentitySources } from './identity/index.ts'
import { createDirectorySync, type DirectorySync } from './identity/sync.ts'
import type { createKnowledgeStore } from './knowledge-store.ts'
import type { Store } from './store.ts'

export interface StoredIdentity { directory?: DirectoryConfig; oidc?: OidcConfig }
export interface IdentityProof { provider: string; configHash: string }

export interface IdentityManagerDeps {
  readonly db: Db
  readonly store: Store
  readonly config: ServerConfig
  readonly sealer: Sealer
  readonly fetchImpl: typeof fetch
  readonly auth: Auth
  readonly revisionNotifier: ReturnType<typeof createRevisionNotifier>
  readonly knowledgeStore: ReturnType<typeof createKnowledgeStore>
  readonly onOffboard: (userId: string) => Promise<void>
  readonly isShuttingDown: () => boolean
}

export async function createIdentityManager(deps: IdentityManagerDeps) {
  const { db, store, config, sealer, fetchImpl, auth, revisionNotifier, knowledgeStore, onOffboard, isShuttingDown } = deps

  async function loadStoredIdentity(): Promise<StoredIdentity> {
    const row = await db.get<{ directory_sealed: string | null; oidc_sealed: string | null }>(
      'SELECT directory_sealed, oidc_sealed FROM identity_settings WHERE tenant_id = $1', [store.tenantId])
    if (row === undefined) return {}
    return {
      ...row.directory_sealed !== null && { directory: JSON.parse(sealer.open(row.directory_sealed)) as DirectoryConfig },
      ...row.oidc_sealed !== null && { oidc: JSON.parse(sealer.open(row.oidc_sealed)) as OidcConfig },
    }
  }
  async function saveStoredDirectory(nextDir: DirectoryConfig | undefined): Promise<void> {
    const dirSealed = nextDir === undefined ? null : sealer.seal(JSON.stringify(nextDir))
    const now = Date.now()
    await db.run(
      `INSERT INTO identity_settings (tenant_id, directory_sealed, oidc_sealed, updated_at) VALUES ($1, $2, NULL, $3)
       ON CONFLICT (tenant_id) DO UPDATE SET directory_sealed = $2, updated_at = $3`,
      [store.tenantId, dirSealed, now],
    )
  }
  async function saveStoredOidc(nextOidc: OidcConfig | undefined): Promise<void> {
    const oidcSealed = nextOidc === undefined ? null : sealer.seal(JSON.stringify(nextOidc))
    const now = Date.now()
    await db.run(
      `INSERT INTO identity_settings (tenant_id, directory_sealed, oidc_sealed, updated_at) VALUES ($1, NULL, $2, $3)
       ON CONFLICT (tenant_id) DO UPDATE SET oidc_sealed = $2, updated_at = $3`,
      [store.tenantId, oidcSealed, now],
    )
  }

  let storedIdentity = await loadStoredIdentity()
  const activeDirectoryConfig = (): DirectoryConfig | undefined => storedIdentity.directory ?? config.directory
  const activeOidcConfig = (): OidcConfig | undefined => storedIdentity.oidc ?? config.oidc
  const directoryFingerprintOf = (dirCfg: DirectoryConfig | undefined): string => (
    dirCfg === undefined ? '' : dirCfg.kind + ':' + identityConfigFingerprint(config.secret, dirCfg)
  )
  let activeDirectoryFingerprint = directoryFingerprintOf(activeDirectoryConfig())
  const effectiveIdentityConfig = (): ServerConfig => ({
    ...config,
    directory: activeDirectoryConfig(),
    oidc: activeOidcConfig(),
  })

  function identityProofs(directoryConfig: DirectoryConfig | undefined, oidcConfig: OidcConfig | undefined): IdentityProof[] {
    return [
      ...directoryConfig !== undefined ? [{ provider: directoryConfig.kind, configHash: identityConfigFingerprint(config.secret, directoryConfig) }] : [],
      ...oidcConfig !== undefined ? [{ provider: 'oidc', configHash: identityConfigFingerprint(config.secret, oidcConfig) }] : [],
    ]
  }

  async function recordIdentityVerification(provider: string, userId: string, configHash: string): Promise<void> {
    await db.run(
      `INSERT INTO auth_method_verifications (tenant_id, provider, user_id, config_hash, verified_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, provider, user_id) DO UPDATE SET config_hash = $4, verified_at = $5`,
      [store.tenantId, provider, userId, configHash, Date.now()],
    )
  }

  async function verifiedSsoAdminCount(proofs: readonly IdentityProof[], excludingAdminId?: string): Promise<number> {
    if (proofs.length === 0) return 0
    const params: string[] = [store.tenantId]
    const matches = proofs.map((proof) => {
      params.push(proof.provider, proof.configHash)
      return '(v.provider = $' + String(params.length - 1) + ' AND v.config_hash = $' + String(params.length) + ')'
    }).join(' OR ')
    let sql = `SELECT COUNT(DISTINCT v.user_id) AS n
      FROM auth_method_verifications v
      JOIN users u ON u.tenant_id = v.tenant_id AND u.id = v.user_id
      JOIN external_identities e ON e.tenant_id = v.tenant_id AND e.provider = v.provider AND e.user_id = v.user_id
      WHERE v.tenant_id = $1 AND u.role IN ('admin', 'sysadmin', 'secadmin') AND u.status = 'active' AND (${matches})`
    if (excludingAdminId !== undefined) {
      params.push(excludingAdminId)
      sql += ' AND v.user_id <> $' + String(params.length)
    }
    const row = await db.get<{ n: number }>(sql, params)
    return Number(row?.n ?? 0)
  }

  const initialIdentity = createIdentitySources(effectiveIdentityConfig(), fetchImpl)
  let directory: DirectorySync | undefined = initialIdentity.directory === undefined ? undefined
    : createDirectorySync({
      db, store, connector: initialIdentity.directory, config: config.directorySync,
      onDisabled: userId => onOffboard(userId),
      onTopologyChanged: async () => { await knowledgeStore.pruneUnauthorizedSubscriptions() },
    })

  let identityChain: Promise<unknown> = Promise.resolve()
  function mutateIdentity<T>(work: () => Promise<T>): Promise<T> {
    const run = identityChain.then(work)
    identityChain = run.catch(() => undefined)
    return run
  }

  async function reloadIdentity(nextStored: StoredIdentity = storedIdentity, startTimer = true): Promise<void> {
    const nextDirCfg = nextStored.directory ?? config.directory
    const nextOidcCfg = nextStored.oidc ?? config.oidc
    const next = createIdentitySources({ ...config, directory: nextDirCfg, oidc: nextOidcCfg }, fetchImpl)
    const nextDirFp = directoryFingerprintOf(nextDirCfg)
    const dirChanged = nextDirFp !== activeDirectoryFingerprint || (next.directory !== undefined && directory === undefined) || (next.directory === undefined && directory !== undefined)
    storedIdentity = nextStored
    auth.setConnectors(next.signIn)
    if (dirChanged) {
      await directory?.stop()
      directory = next.directory === undefined ? undefined
        : createDirectorySync({
          db, store, connector: next.directory, config: config.directorySync,
          onDisabled: userId => onOffboard(userId),
          onTopologyChanged: async () => { await knowledgeStore.pruneUnauthorizedSubscriptions() },
        })
      activeDirectoryFingerprint = nextDirFp
      if (startTimer && !isShuttingDown()) directory?.start()
    }
  }

  async function commitIdentityColumn(
    column: 'directory' | 'oidc',
    previousStored: StoredIdentity,
    nextStored: StoredIdentity,
  ): Promise<void> {
    const saveColumn = (target: StoredIdentity): Promise<void> => (
      column === 'directory' ? saveStoredDirectory(target.directory) : saveStoredOidc(target.oidc)
    )
    await saveColumn(nextStored)
    try {
      await reloadIdentity(nextStored, true)
    } catch (error) {
      await saveColumn(previousStored).catch(() => undefined)
      await reloadIdentity(previousStored, true).catch(() => undefined)
      throw error
    }
    await revisionNotifier.notify('identity')
  }

  async function stop(): Promise<void> {
    await identityChain
    await directory?.stop()
  }

  return {
    get storedIdentity() { return storedIdentity },
    get directory() { return directory },
    get initialSignIn() { return initialIdentity.signIn },
    loadStoredIdentity,
    activeDirectoryConfig,
    activeOidcConfig,
    identityProofs,
    recordIdentityVerification,
    verifiedSsoAdminCount,
    mutateIdentity,
    reloadIdentity,
    commitIdentityColumn,
    startDirectory: () => { directory?.start() },
    stop,
  }
}

export type IdentityManager = Awaited<ReturnType<typeof createIdentityManager>>
