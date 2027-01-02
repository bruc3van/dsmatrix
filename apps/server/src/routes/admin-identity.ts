import type { AppContext } from '../app-context.ts'
import { normalizeOidcIssuer } from '../app-helpers.ts'
import { resolveOutboundPolicyMode } from '../outbound-guard.ts'
import { ATTRIBUTE_KEY_RE, CLAIM_PATH_RE, parseClaimMappings } from '../attributes.ts'
import type { DirectoryConfig, OidcConfig } from '../config.ts'
import { HttpError, readJson, readJsonObject, type Router, sendJson } from '../http.ts'
import { createIdentitySources } from '../identity/index.ts'
import { IdentityError } from '../identity/types.ts'
import { defaultClientUpdateModeFor, passwordLoginModeOf, tenantClientDownloadPortal, tenantClientUpdatePolicy } from '../store.ts'
import { type Enrollment, ENROLLMENT_SCHEMA, isLoopbackHost, keyFingerprint } from '@dsmatrix/protocol'

export function registerAdminIdentityRoutes(router: Router, app: AppContext): void {
  const { config, db, fetchImpl, store, auth, clientReleases, downloadPortalDefaults, orchestratorClient } = app
  const { adminWithCaps, requireSecurityWrite, admin, authHealthSummary, assertFormalLoginRemains, assertVerifiedSsoContinuity } = app.guards
  const { activeDirectoryConfig, activeOidcConfig, loadStoredIdentity, mutateIdentity, commitIdentityColumn } = app.identity

  function safeDirectorySummary(cfg: DirectoryConfig | undefined, fromEnv: boolean) {
    if (cfg === undefined) return null
    if (cfg.kind === 'feishu') {
      return { kind: 'feishu', appId: cfg.feishu.appId, lark: cfg.feishu.apiUrl.includes('larksuite.com'), hasSecret: cfg.feishu.appSecret !== '', fromEnv }
    }
    if (cfg.kind === 'dingtalk') {
      return { kind: 'dingtalk', clientId: cfg.dingtalk.clientId, corpId: cfg.dingtalk.corpId, hasSecret: cfg.dingtalk.clientSecret !== '', fromEnv }
    }
    return { kind: 'wecom', corpId: cfg.wecom.corpId, agentId: cfg.wecom.agentId, hasSecret: cfg.wecom.secret !== '', fromEnv }
  }

  function safeOidcSummary(cfg: OidcConfig | undefined, fromEnv: boolean) {
    if (cfg === undefined) return null
    return {
      issuer: cfg.issuer,
      clientId: cfg.clientId,
      label: cfg.label,
      scopes: cfg.scopes,
      trustEmail: cfg.trustEmail,
      fetchUserInfo: cfg.fetchUserInfo !== false,
      nameClaim: cfg.nameClaim ?? '',
      emailClaim: cfg.emailClaim ?? '',
      claimMappings: cfg.claimMappings ?? {},
      captureExtraClaims: cfg.captureExtraClaims === true,
      matchAttribute: cfg.matchAttribute ?? '',
      hasSecret: Boolean(cfg.clientSecret),
      fromEnv,
    }
  }

  function parseDirectoryPayload(body: Record<string, unknown>, prev: DirectoryConfig | undefined): DirectoryConfig {
    const kind = typeof body['kind'] === 'string' ? body['kind'] : ''
    const pick = (key: string, fallback = ''): string => {
      const value = typeof body[key] === 'string' ? body[key].trim() : ''
      return value !== '' ? value : fallback
    }
    if (kind === 'feishu') {
      const appId = pick('appId')
      const appSecret = pick('appSecret', prev?.kind === 'feishu' ? prev.feishu.appSecret : '')
      if (appId === '' || appSecret === '') throw new HttpError(400, 'invalid_identity_config', 'App ID and App Secret are required')
      const lark = body['lark'] === true
      return {
        kind: 'feishu',
        feishu: {
          appId, appSecret,
          apiUrl: lark ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
          accountsUrl: lark ? 'https://accounts.larksuite.com' : 'https://accounts.feishu.cn',
        },
      }
    }
    if (kind === 'dingtalk') {
      const clientId = pick('clientId')
      const clientSecret = pick('clientSecret', prev?.kind === 'dingtalk' ? prev.dingtalk.clientSecret : '')
      const corpId = pick('corpId')
      if (clientId === '' || clientSecret === '' || corpId === '') throw new HttpError(400, 'invalid_identity_config', 'Client ID, Client Secret and Corp ID are required')
      return {
        kind: 'dingtalk',
        dingtalk: {
          clientId, clientSecret, corpId,
          apiUrl: 'https://api.dingtalk.com', oapiUrl: 'https://oapi.dingtalk.com', loginUrl: 'https://login.dingtalk.com',
        },
      }
    }
    if (kind === 'wecom') {
      const corpId = pick('corpId')
      const agentId = pick('agentId')
      const secret = pick('secret', prev?.kind === 'wecom' ? prev.wecom.secret : '')
      if (corpId === '' || agentId === '' || secret === '') throw new HttpError(400, 'invalid_identity_config', 'Corp ID, Agent ID and Secret are required')
      return {
        kind: 'wecom',
        wecom: { corpId, agentId, secret, apiUrl: 'https://qyapi.weixin.qq.com', loginUrl: 'https://login.work.weixin.qq.com' },
      }
    }
    throw new HttpError(400, 'invalid_identity_config', 'kind must be feishu, dingtalk or wecom')
  }

  function parseOidcPayload(body: Record<string, unknown>, prev: OidcConfig | undefined): OidcConfig {
    const issuerRaw = typeof body['issuer'] === 'string' ? body['issuer'].trim() : ''
    const clientId = typeof body['clientId'] === 'string' ? body['clientId'].trim() : ''
    const issuer = normalizeOidcIssuer(issuerRaw, config)
    if (issuer === undefined) throw new HttpError(400, 'invalid_oidc_issuer')
    if (clientId === '') throw new HttpError(400, 'invalid_identity_config', 'Client ID is required')
    const clientSecretRaw = typeof body['clientSecret'] === 'string' ? body['clientSecret'].trim() : ''
    if (prev !== undefined && prev.clientSecret !== undefined && prev.clientSecret !== '' && clientSecretRaw === '' && prev.issuer.replace(/\/+$/, '') !== issuer.replace(/\/+$/, '')) {
      throw new HttpError(400, 'oidc_credentials_changed_target', 'Changing OIDC issuer requires re-entering the client secret.')
    }
    const clientSecret = clientSecretRaw !== '' ? clientSecretRaw : prev?.clientSecret
    const label = typeof body['label'] === 'string' && body['label'].trim() !== '' ? body['label'].trim().slice(0, 60) : 'Company SSO'
    const rawScopes = typeof body['scopes'] === 'string' && body['scopes'].trim() !== '' ? body['scopes'].trim() : 'openid profile email'
    const scopeTokens = rawScopes.split(/\s+/).filter(Boolean)
    if (!scopeTokens.includes('openid')) scopeTokens.unshift('openid')
    const scopes = [...new Set(scopeTokens)].join(' ')
    const fetchUserInfo = body['fetchUserInfo'] === undefined ? true : body['fetchUserInfo'] === true
    const nameClaim = typeof body['nameClaim'] === 'string' ? body['nameClaim'].trim() : ''
    if (nameClaim !== '' && !CLAIM_PATH_RE.test(nameClaim)) throw new HttpError(400, 'invalid_oidc_claims', 'Invalid nameClaim')
    const emailClaim = typeof body['emailClaim'] === 'string' ? body['emailClaim'].trim() : ''
    if (emailClaim !== '' && !CLAIM_PATH_RE.test(emailClaim)) throw new HttpError(400, 'invalid_oidc_claims', 'Invalid emailClaim')
    const claimMappings = body['claimMappings'] !== undefined ? parseClaimMappings(body['claimMappings']) : {}
    const captureExtraClaims = body['captureExtraClaims'] === true
    const matchAttribute = typeof body['matchAttribute'] === 'string' ? body['matchAttribute'].trim() : ''
    if (matchAttribute !== '' && !ATTRIBUTE_KEY_RE.test(matchAttribute)) throw new HttpError(400, 'invalid_oidc_claims', 'Invalid matchAttribute')
    return {
      issuer, clientId, scopes, label, trustEmail: body['trustEmail'] === true, fetchUserInfo,
      ...nameClaim !== '' && { nameClaim },
      ...emailClaim !== '' && { emailClaim },
      ...Object.keys(claimMappings).length > 0 && { claimMappings },
      ...captureExtraClaims && { captureExtraClaims: true },
      ...matchAttribute !== '' && { matchAttribute },
      ...clientSecret !== undefined && clientSecret !== '' && { clientSecret },
    }
  }

  router.get('/admin/api/identity', async (ctx) => {
    await admin(ctx, false)
    const directory = app.identity.directory
    const dirCfg = activeDirectoryConfig()
    const oidcCfg = activeOidcConfig()
    const [tenant, authHealth] = await Promise.all([store.tenant(), authHealthSummary()])
    const passwordLoginMode = passwordLoginModeOf(tenant)
    sendJson(ctx.res, 200, {
      passwordLoginEnabled: passwordLoginMode === 'all',
      passwordLoginMode,
      authHealth,
      outboundPolicy: {
        mode: resolveOutboundPolicyMode(config),
        allowPrivateEndpoints: config.allowPrivateEndpoints === true,
        allowedPrivateHosts: [...(config.allowedPrivateHosts ?? [])],
      },
      signIn: auth.signInMethods(passwordLoginMode, 'console').map(method => ({ ...method, ...method.id !== 'dev' && method.id !== 'password' && { callbackUrl: auth.callbackUrl(method.id) } })),
      callbacks: {
        feishu: auth.callbackUrl('feishu'),
        dingtalk: auth.callbackUrl('dingtalk'),
        wecom: auth.callbackUrl('wecom'),
        oidc: auth.callbackUrl('oidc'),
      },
      configured: {
        directory: safeDirectorySummary(dirCfg, app.identity.storedIdentity.directory === undefined && config.directory !== undefined),
        oidc: safeOidcSummary(oidcCfg, app.identity.storedIdentity.oidc === undefined && config.oidc !== undefined),
      },
      directory: directory === undefined ? null : {
        source: directory.source,
        intervalMinutes: directory.intervalMinutes,
        maxDisablePercent: config.directorySync.maxDisablePercent,
        running: directory.isRunning(),
        runs: await directory.runs(20),
        managed: (await db.get<{ count: number }>("SELECT COUNT(*) AS count FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND source = $2 AND status = 'active'", [store.tenantId, directory.source]))?.count ?? 0,
      },
    })
  })

  router.post('/admin/api/identity/directory/test', async (ctx) => {
    await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const nextDir = parseDirectoryPayload(body, activeDirectoryConfig())
    const built = createIdentitySources({ ...config, directory: nextDir, oidc: undefined }, fetchImpl)
    const connector = built.signIn.find(item => item.id === nextDir.kind)
    if (connector === undefined) throw new HttpError(400, 'invalid_identity_config')
    try {
      const result = await connector.test()
      sendJson(ctx.res, 200, { ok: true, summary: result.summary, summaries: result.summaries })
    } catch (error) {
      if (error instanceof IdentityError) throw new HttpError(error.status, error.code, error.message)
      throw error
    }
  })

  router.put('/admin/api/identity/directory', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req)
    let savedDir!: DirectoryConfig
    await mutateIdentity(async () => {
      const fresh = await loadStoredIdentity()
      const nextDir = parseDirectoryPayload(body, fresh.directory ?? config.directory)
      const kind = nextDir.kind
      // Switching providers is not a configuration edit: external ids and department
      // trees do not translate automatically. Refuse it while legacy rows exist;
      // otherwise the first sync of the new source can duplicate the whole organisation.
      const legacy = await db.get<{ count: number }>(
        "SELECT (SELECT COUNT(*) FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND source IS NOT NULL AND source <> $2) + (SELECT COUNT(*) FROM departments WHERE tenant_id = $1 AND source IS NOT NULL AND source <> $2) AS count",
        [store.tenantId, kind])
      if ((legacy?.count ?? 0) > 0) {
        throw new HttpError(409, 'identity_provider_switch', 'Refusing to switch directory provider while members or departments managed by the previous provider still exist.')
      }
      const nextOidc = fresh.oidc ?? config.oidc
      await assertVerifiedSsoContinuity({
        directory: nextDir,
        oidc: nextOidc,
        passwordLoginMode: passwordLoginModeOf(await store.tenant()),
      })
      // Construct once before persisting, so malformed settings cannot leave the
      // database ahead of the connectors actually in use.
      createIdentitySources({ ...config, directory: nextDir, oidc: nextOidc }, fetchImpl)
      await commitIdentityColumn('directory', fresh, { ...fresh, directory: nextDir })
      savedDir = nextDir
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'identity.directory.saved', target: savedDir.kind })
    sendJson(ctx.res, 200, { ok: true, directory: safeDirectorySummary(savedDir, false) })
  })

  router.delete('/admin/api/identity/directory', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    let prevKind = ''
    await mutateIdentity(async () => {
      const fresh = await loadStoredIdentity()
      prevKind = fresh.directory?.kind ?? config.directory?.kind ?? ''
      await assertFormalLoginRemains({
        directory: config.directory,
        oidc: fresh.oidc ?? config.oidc,
        passwordLoginMode: passwordLoginModeOf(await store.tenant()),
      })
      await commitIdentityColumn('directory', fresh, { ...fresh, directory: undefined })
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'identity.directory.removed', target: prevKind })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/identity/oidc/test', async (ctx) => {
    await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const nextOidc = parseOidcPayload(body, activeOidcConfig())
    const built = createIdentitySources({ ...config, directory: undefined, oidc: nextOidc }, fetchImpl)
    const connector = built.signIn.find(item => item.id === 'oidc')
    if (connector === undefined) throw new HttpError(400, 'invalid_identity_config')
    try {
      const result = await connector.test()
      sendJson(ctx.res, 200, { ok: true, summary: result.summary, summaries: result.summaries })
    } catch (error) {
      if (error instanceof IdentityError) throw new HttpError(error.status, error.code, error.message)
      throw error
    }
  })

  router.put('/admin/api/identity/oidc', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req)
    let savedOidc!: OidcConfig
    await mutateIdentity(async () => {
      const fresh = await loadStoredIdentity()
      const nextOidc = parseOidcPayload(body, fresh.oidc ?? config.oidc)
      const nextDir = fresh.directory ?? config.directory
      await assertVerifiedSsoContinuity({
        directory: nextDir,
        oidc: nextOidc,
        passwordLoginMode: passwordLoginModeOf(await store.tenant()),
      })
      createIdentitySources({ ...config, directory: nextDir, oidc: nextOidc }, fetchImpl)
      await commitIdentityColumn('oidc', fresh, { ...fresh, oidc: nextOidc })
      savedOidc = nextOidc
    })
    await store.audit({
      actorType: 'admin', actorId: me.id, action: 'identity.oidc.saved', target: savedOidc.issuer,
      detail: {
        scopes: savedOidc.scopes, fetchUserInfo: savedOidc.fetchUserInfo, captureExtraClaims: savedOidc.captureExtraClaims === true,
        ...savedOidc.claimMappings !== undefined && Object.keys(savedOidc.claimMappings).length > 0 && { mappedAttributes: Object.keys(savedOidc.claimMappings).sort() },
        ...savedOidc.matchAttribute !== undefined && { matchAttribute: savedOidc.matchAttribute },
      },
    })
    sendJson(ctx.res, 200, { ok: true, oidc: safeOidcSummary(savedOidc, false) })
  })

  router.delete('/admin/api/identity/oidc', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    await mutateIdentity(async () => {
      const fresh = await loadStoredIdentity()
      await assertFormalLoginRemains({
        directory: fresh.directory ?? config.directory,
        oidc: config.oidc,
        passwordLoginMode: passwordLoginModeOf(await store.tenant()),
      })
      await commitIdentityColumn('oidc', fresh, { ...fresh, oidc: undefined })
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'identity.oidc.removed', target: 'oidc' })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/identity/directory/preview', async (ctx) => {
    await admin(ctx, false)
    const directory = app.identity.directory
    if (directory === undefined) throw new HttpError(404, 'no_directory')
    sendJson(ctx.res, 200, await directory.preview())
  })

  router.post('/admin/api/identity/directory/sync', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const directory = app.identity.directory
    if (directory === undefined) throw new HttpError(404, 'no_directory')
    const body = await readJson(ctx.req) as { force?: unknown }
    const force = body.force === true
    if (force) {
      if (!caps.canManageSecurity) throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to force a directory sync.')
    } else if (!caps.canManageSystem) {
      throw new HttpError(403, 'system_role_required', 'System administrator permission is required.')
    }
    sendJson(ctx.res, 200, await directory.run({ trigger: 'manual', force, actor: me.id }))
  })

  router.get('/admin/api/enrollment', async (ctx) => {
    await admin(ctx, false)
    const tenant = await store.tenant()
    const enrollment: Enrollment = { schema: ENROLLMENT_SCHEMA, version: 1, server: config.publicUrl, organization: { id: tenant.id, name: tenant.name }, keys: await store.publicKeys() }
    // IT decides per distribution whether MDM enrollment.json grants pre-sign-in opt-out; DesiredState carries the live org toggle.
    if (ctx.url.searchParams.get('personal') === '1') enrollment.allowPersonal = true
    ctx.res.setHeader('content-disposition', 'attachment; filename="enrollment.json"')
    sendJson(ctx.res, 200, enrollment)
  })

  router.get('/admin/api/tls-ca.pem', async (ctx) => {
    await admin(ctx, false)
    if (config.tlsCaPem === undefined) throw new HttpError(404, 'tls_ca_not_configured')
    ctx.res.writeHead(200, {
      'content-type': 'application/x-pem-file; charset=utf-8',
      'content-disposition': 'attachment; filename="ca.pem"',
      'cache-control': 'no-store',
    })
    ctx.res.end(config.tlsCaPem)
  })

  router.get('/admin/api/join-address', async (ctx) => {
    await admin(ctx, false)
    const [tenant, publicKeys, publishedVer] = await Promise.all([
      store.tenant(),
      store.publicKeys(),
      clientReleases.publishedVersion(),
    ])
    const fingerprint = keyFingerprint(publicKeys)
    const serverUrl = new URL(config.publicUrl)
    const server = serverUrl.origin
    const portal = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
    const updatePolicy = tenantClientUpdatePolicy(tenant, { defaultMode: defaultClientUpdateModeFor(config.outboundPolicy) })
    sendJson(ctx.res, 200, {
      server,
      fingerprint,
      address: server + '/#key=' + fingerprint,
      secure: server.startsWith('https:'),
      loopback: isLoopbackHost(serverUrl.hostname),
      hasCustomCa: config.tlsCaPem !== undefined,
      updateMode: updatePolicy.mode,
      downloadPortal: {
        enabled: portal.enabled,
        showJoinAddress: portal.showJoinAddress,
        url: server + '/download',
        publishedVersion: publishedVer ?? null,
      },
      cloudWorkspace: {
        enabled: orchestratorClient !== undefined,
        url: server + '/app/',
      },
    })
  })
}
