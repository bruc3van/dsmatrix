/** Entry point: `node src/main.ts` (Node 24 runs the TypeScript sources directly). */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createApp, SERVER_VERSION } from './app.ts'
import { loadConfig } from './config.ts'
import { createSealer } from './crypto.ts'
import { createRevisionNotifier, openDb } from './db.ts'
import { migrate } from './migrations.ts'
import { createStore } from './store.ts'
import { checkStoragePermissions, formatStoragePreflightWarning } from './storage-preflight.ts'

const config = loadConfig()
const storageIssues = checkStoragePermissions(config)
if (storageIssues.length > 0) {
  console.error(formatStoragePreflightWarning(storageIssues))
}
const db = await openDb(config.databaseUrl, { poolMax: config.dbPoolMax })
if (process.argv[2] === 'recover-admin') {
  const revisionNotifier = createRevisionNotifier(db, config.databaseUrl, config.tenant.id)
  try {
    await migrate(db)
    const store = createStore(db, config.tenant.id, createSealer(config.secret), undefined, reason => revisionNotifier.formatPayload(reason))
    const id = process.argv[3]
    const requestedRole = process.argv[4]
    if (id === undefined) {
      console.log('Usage: recover-admin <member-id> [admin|sysadmin|secadmin]')
      for (const user of await store.users()) if (user.status === 'active') console.log('%s\t%s', user.id, user.name)
    } else if (requestedRole !== undefined && requestedRole !== 'admin' && requestedRole !== 'sysadmin' && requestedRole !== 'secadmin') {
      throw new Error('Invalid role: ' + requestedRole + '. Expected sysadmin or secadmin (or admin when three-admin mode is off).')
    } else {
      const granted = await store.recoverAdmin(id, requestedRole)
      await revisionNotifier.notify('admin_recovered')
      console.log('Administrator role (%s) restored for %s. Sign in through the configured identity provider.', granted, id)
    }
  } finally {
    await revisionNotifier.close()
    await db.close()
  }
} else if (process.argv[2] === 'disable-three-admin') {
  const revisionNotifier = createRevisionNotifier(db, config.databaseUrl, config.tenant.id)
  try {
    await migrate(db)
    const store = createStore(db, config.tenant.id, createSealer(config.secret), undefined, reason => revisionNotifier.formatPayload(reason))
    const changed = await store.disableThreeAdminMode()
    if (changed) {
      console.log('Three-admin separation mode has been disabled.')
      console.log(db.engine === 'postgres'
        ? 'Cache invalidation has been broadcast to running dsmatrix-server instances via PostgreSQL NOTIFY. Refresh the console, or restart dsmatrix-server if the previous mode still appears.'
        : 'Running dsmatrix-server instances will refresh admin permissions on the next request; restart dsmatrix-server if you want all background caches reloaded immediately.')
    } else {
      console.log('Three-admin separation mode was already disabled.')
    }
  } finally {
    await revisionNotifier.close()
    await db.close()
  }
} else {
  const app = await createApp({ config, db })
  const address = await app.listen()
  const signIn = await app.signInSummary()
  const methodDesc = signIn.methods
    .map(m => m.id + (m.detail !== undefined ? ':' + m.detail : '') + '(' + m.source + ')')
    .join(', ') || 'none'
  console.log('[server] DSMatrix management server v' + SERVER_VERSION + ' for "' + config.tenant.name + '" listening on ' + address + ' (public URL ' + config.publicUrl + ')')
  console.log('[server] Active sign-in methods: ' + methodDesc)
  const resolvedConsoleDir = resolve(config.consoleDir ?? join(import.meta.dirname, '..', '..', 'console', 'dist'))
  if (!existsSync(join(resolvedConsoleDir, 'index.html'))) {
    console.warn('[server] Console bundle not found at ' + resolvedConsoleDir + '. Run `pnpm run build:console` before opening /console/.')
  }
  if (config.devLogin) {
    console.warn('[server] DSMATRIX_DEV_LOGIN is on: anyone who can reach this server can sign in as any imported e-mail address.')
    if (signIn.hasFormal) {
      console.warn('[server] Formal sign-in methods are already configured alongside DSMATRIX_DEV_LOGIN=1. Set DSMATRIX_DEV_LOGIN=0 and restart before production use.')
    }
  }
  if (config.bootstrapToken !== undefined) {
    if (signIn.bootstrapOpen) {
      console.warn('[server] DSMATRIX_BOOTSTRAP_TOKEN is set: remove it once an administrator can sign in through a formal sign-in method.')
    } else {
      console.log('[server] DSMATRIX_BOOTSTRAP_TOKEN is no longer active because an administrator has already signed in through a formal sign-in method; you can remove it from the environment.')
    }
  }

  let shuttingDown = false
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (shuttingDown) return
      shuttingDown = true
      void app.close().finally(() => process.exit(0))
    })
  }
}
