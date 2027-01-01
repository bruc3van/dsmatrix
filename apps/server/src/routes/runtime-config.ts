import type { AppContext } from '../app-context.ts'
import { type Router, sendJson } from '../http.ts'
import { buildRuntimeConfigSnapshot } from '../runtime-config.ts'

export function registerRuntimeConfigRoutes(router: Router, app: AppContext): void {
  const { config, db, store, auth } = app
  const { admin } = app.guards
  const { activeDirectoryConfig, activeOidcConfig } = app.identity

  router.get('/admin/api/runtime-config', async (ctx) => {
    await admin(ctx, false)
    const [tenant, bootstrapOpen] = await Promise.all([
      store.tenant({ fresh: true }),
      auth.bootstrapOpen(),
    ])
    const activeDir = activeDirectoryConfig()
    const activeOidc = activeOidcConfig()
    const stored = app.identity.storedIdentity
    const snapshot = buildRuntimeConfigSnapshot({
      config,
      databaseEngine: db.engine,
      tenant,
      bootstrapOpen,
      ...(activeDir !== undefined ? { activeDirectoryKind: activeDir.kind, activeDirectorySource: stored.directory !== undefined ? 'database' : 'env' } : {}),
      ...(activeOidc !== undefined ? { activeOidcIssuer: activeOidc.issuer, activeOidcSource: stored.oidc !== undefined ? 'database' : 'env' } : {}),
    })
    sendJson(ctx.res, 200, snapshot)
  })
}
