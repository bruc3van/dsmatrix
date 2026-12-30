import type { AppContext } from '../app-context.ts'
import { appendAuditInTransaction, lockAuditChain } from '../audit.ts'
import { retryTransaction } from '../db.ts'
import { type Context, HttpError, readBuffer, readJson, readMultipart, redirect, type Router, sendJson } from '../http.ts'
import { isValidPackageName } from '../market.ts'
import { tenantPluginRegistry } from '../store.ts'
import type { ProfileSpec } from '@dsmatrix/protocol'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'

export function registerMarketRoutes(router: Router, app: AppContext): void {
  const { config, db, revisionNotifier, store, market, runtimePacks } = app
  const { adminWithCaps, requireSecurityWrite, admin } = app.guards

  function registryUrlForRequest(ctx: Context, userId: string): string {
    const defaultUrl = market.registryUrl(userId)
    const internalOrigin = config.orchestrator?.internalServerUrl?.trim()
    if (internalOrigin === undefined || internalOrigin === '') return defaultUrl
    const rawHost = ctx.req.headers.host
    const reqHost = typeof rawHost === 'string' ? rawHost.trim().toLowerCase() : ''
    if (reqHost === '') return defaultUrl
    try {
      const internal = new URL(internalOrigin)
      if (reqHost !== internal.host.toLowerCase()) return defaultUrl
      const parsed = new URL(defaultUrl)
      return `${internal.origin}${parsed.pathname}${parsed.search}${parsed.hash}`
    } catch (_badInternalOrigin) {
      // Fall back to configured publicUrl when internalServerUrl cannot be parsed.
      return defaultUrl
    }
  }

  router.get('/v1/market/:token/index.json', async (ctx) => {
    const userId = market.tokenUser(ctx.params['token'] ?? '')
    const person = userId === undefined ? undefined : await store.user(userId)
    if (person === undefined || person.status !== 'active') throw new HttpError(404, 'not_found')
    const tenant = await store.tenant()
    ctx.res.setHeader('cache-control', 'private, max-age=60')
    sendJson(ctx.res, 200, await market.index(tenant.name, registryUrlForRequest(ctx, person.id)))
  })

  async function requireMarketPerson(token: string) {
    const userId = market.tokenUser(token)
    const person = userId === undefined ? undefined : await store.user(userId)
    if (person === undefined || person.status !== 'active') throw new HttpError(404, 'not_found')
    return person
  }

  function isSelfMarketUrl(url: string): boolean {
    try {
      const target = new URL(url)
      if (!target.pathname.startsWith('/v1/market/')) return false
      const pub = new URL(config.publicUrl)
      if (target.origin === pub.origin) return true
      const internalOrigin = config.orchestrator?.internalServerUrl?.trim()
      if (internalOrigin !== undefined && internalOrigin !== '') {
        return target.origin === new URL(internalOrigin).origin
      }
      return false
    } catch (_badMarketUrl) {
      // Malformed registry URL is not treated as a self-referential market endpoint.
      return false
    }
  }

  async function servePackument(ctx: Context, pkgName: string): Promise<void> {
    const person = await requireMarketPerson(ctx.params['token'] ?? '')
    if (!isValidPackageName(pkgName)) {
      sendJson(ctx.res, 404, { error: 'Not found' })
      return
    }
    const result = await market.packument(pkgName, registryUrlForRequest(ctx, person.id))
    if (result.status === 'blocked') {
      sendJson(ctx.res, 403, { error: 'Plugin is blocked by organisation policy' })
      return
    }
    if (result.status === 'ok') {
      ctx.res.setHeader('cache-control', 'private, max-age=60')
      sendJson(ctx.res, 200, result.document)
      return
    }
    const upstream = tenantPluginRegistry(await store.tenant()).registry
    if (upstream !== undefined && !isSelfMarketUrl(upstream)) {
      const encoded = pkgName.startsWith('@') ? '@' + encodeURIComponent(pkgName.slice(1)).replace(/%2F/i, '%2f') : encodeURIComponent(pkgName)
      redirect(ctx.res, upstream + encoded)
      return
    }
    sendJson(ctx.res, 404, { error: 'Not found' })
  }

  async function serveTarball(ctx: Context, pkgName: string, filename: string): Promise<void> {
    await requireMarketPerson(ctx.params['token'] ?? '')
    if (!isValidPackageName(pkgName)) {
      sendJson(ctx.res, 404, { error: 'Not found' })
      return
    }
    const meta = await market.tarballMeta(pkgName, filename)
    if (meta.status === 'blocked') {
      sendJson(ctx.res, 403, { error: 'Plugin is blocked by organisation policy' })
      return
    }
    if (meta.status === 'not_found') {
      sendJson(ctx.res, 404, { error: 'Not found' })
      return
    }
    const etag = '"' + meta.sha256 + '"'
    ctx.res.setHeader('etag', etag)
    ctx.res.setHeader('cache-control', 'private, max-age=3600')
    if (ctx.req.headers['if-none-match'] === etag) {
      ctx.res.writeHead(304)
      ctx.res.end()
      return
    }
    if (ctx.method === 'HEAD') {
      ctx.res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(meta.sizeBytes),
      })
      ctx.res.end()
      return
    }
    const buffer = await market.tarballBlob(pkgName, meta.version)
    if (buffer === undefined) {
      sendJson(ctx.res, 404, { error: 'Not found' })
      return
    }
    ctx.res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(meta.sizeBytes),
    })
    ctx.res.end(buffer)
  }

  router.get('/v1/market/:token/registry/:pkg', async (ctx) => {
    await servePackument(ctx, ctx.params['pkg'] ?? '')
  })

  router.get('/v1/market/:token/registry/:scope/:name', async (ctx) => {
    const scope = ctx.params['scope'] ?? ''
    if (!scope.startsWith('@')) throw new HttpError(404, 'not_found')
    await servePackument(ctx, scope + '/' + (ctx.params['name'] ?? ''))
  })

  router.get('/v1/market/:token/registry/:pkg/-/:filename', async (ctx) => {
    await serveTarball(ctx, ctx.params['pkg'] ?? '', ctx.params['filename'] ?? '')
  })

  router.get('/v1/market/:token/registry/:scope/:name/-/:filename', async (ctx) => {
    const scope = ctx.params['scope'] ?? ''
    if (!scope.startsWith('@')) throw new HttpError(404, 'not_found')
    await serveTarball(ctx, scope + '/' + (ctx.params['name'] ?? ''), ctx.params['filename'] ?? '')
  })

  router.get('/admin/api/market', async (ctx) => {
    await admin(ctx, false)
    const [plugins, sources, tenant, hostedVersions] = await Promise.all([
      market.plugins(),
      market.sources(),
      store.tenant(),
      market.hostedVersions(),
    ])
    sendJson(ctx.res, 200, {
      plugins,
      sources,
      settings: tenantPluginRegistry(tenant),
      hostedVersions,
      maxPackageBytes: config.marketPackageMaxBytes,
    })
  })

  router.patch('/admin/api/market/settings', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { registry?: unknown; fallbackRegistries?: unknown }
    if (body.registry === undefined && body.fallbackRegistries === undefined) {
      throw new HttpError(400, 'invalid_registry')
    }
    const updated = await store.updateTenant({
      ...body.registry !== undefined && { pluginRegistry: body.registry },
      ...body.fallbackRegistries !== undefined && { pluginFallbackRegistries: body.fallbackRegistries },
    })
    const settings = tenantPluginRegistry(updated)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'market.settings.updated',
      target: updated.id,
      detail: {
        hasRegistry: settings.registry !== undefined,
        fallbackCount: settings.fallbackRegistries?.length ?? 0,
      },
    })
    sendJson(ctx.res, 200, settings)
  })

  router.get('/admin/api/market/index', async (ctx) => {
    await admin(ctx, false)
    const previewRegistry = config.publicUrl.replace(/\/$/, '') + '/v1/market/preview/registry/'
    sendJson(ctx.res, 200, await market.index((await store.tenant()).name, previewRegistry))
  })

  router.post('/admin/api/market/packages', async (ctx) => {
    const me = await admin(ctx)
    const contentType = (ctx.req.headers['content-type'] ?? '').toLowerCase()
    let raw: Buffer
    let uploadMeta: { title?: unknown; description?: unknown; note?: unknown; featured?: unknown; expectedName?: string } = {}
    if (contentType.startsWith('multipart/form-data')) {
      const form = await readMultipart(ctx.req, config.marketPackageMaxBytes + 256 * 1024)
      const filePart = form.files['file']
      if (filePart === undefined) throw new HttpError(400, 'invalid_package', 'missing package file')
      if (filePart.data.length > config.marketPackageMaxBytes) throw new HttpError(413, 'package_too_large')
      raw = filePart.data
      if (form.fields['metadata'] !== undefined && form.fields['metadata'] !== '') {
        let parsedMeta: unknown
        try { parsedMeta = JSON.parse(form.fields['metadata']) } catch { throw new HttpError(400, 'invalid_json') }
        if (parsedMeta !== null && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
          const metaObj = parsedMeta as Record<string, unknown>
          uploadMeta = {
            ...metaObj['title'] !== undefined && { title: metaObj['title'] },
            ...metaObj['description'] !== undefined && { description: metaObj['description'] },
            ...metaObj['note'] !== undefined && { note: metaObj['note'] },
            ...metaObj['featured'] !== undefined && { featured: metaObj['featured'] },
            ...typeof metaObj['expectedName'] === 'string' && { expectedName: metaObj['expectedName'] },
          }
        }
      }
    } else {
      raw = await readBuffer(ctx.req, config.marketPackageMaxBytes)
      const query = ctx.url.searchParams
      const featuredParam = query.get('featured')
      uploadMeta = {
        ...query.get('title') !== null && { title: query.get('title') },
        ...query.get('description') !== null && { description: query.get('description') },
        ...query.get('note') !== null && { note: query.get('note') },
        ...featuredParam !== null && { featured: featuredParam === '1' || featuredParam === 'true' },
        ...query.get('expectedName') !== null && { expectedName: query.get('expectedName') ?? undefined },
      }
    }
    const result = await market.uploadPackage(raw, uploadMeta, me.id)
    await store.bumpRevision()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'market.package.uploaded',
      target: result.package.name,
      detail: {
        version: result.package.version,
        sizeBytes: result.package.sizeBytes,
        replaced: result.package.replaced,
        externalDependencies: result.package.externalDependencies.length,
        ...result.plugin.note !== null && { note: result.plugin.note.slice(0, 200) },
      },
    })
    sendJson(ctx.res, 200, result)
  })

  router.post('/admin/api/market/sources', async (ctx) => {
    const me = await admin(ctx)
    const source = await market.addSource(await readJson(ctx.req) as Record<string, unknown>)
    await revisionNotifier.notify('market')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.source.added', target: source.id, detail: { url: source.url, plugins: source.pluginCount } })
    sendJson(ctx.res, 200, source)
  })

  router.post('/admin/api/market/sources/:id/refresh', async (ctx) => {
    await admin(ctx)
    const refreshed = await market.refreshSource(ctx.params['id'] ?? '')
    await revisionNotifier.notify('market')
    sendJson(ctx.res, 200, refreshed)
  })

  router.delete('/admin/api/market/sources/:id', async (ctx) => {
    const me = await admin(ctx)
    await market.deleteSource(ctx.params['id'] ?? '')
    await revisionNotifier.notify('market')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.source.removed', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/market/sources/:id/plugins', async (ctx) => {
    await admin(ctx, false)
    const query = ctx.url.searchParams
    const offset = Math.max(0, Math.floor(Number(query.get('offset') ?? 0)) || 0)
    sendJson(ctx.res, 200, await market.browse(ctx.params['id'] ?? '', (query.get('q') ?? '').slice(0, 200), offset, 20))
  })

  router.post('/admin/api/market/plugins', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as Record<string, unknown>
    const previous = typeof body['name'] === 'string' ? await market.plugin(body['name']) : undefined
    const saved = await market.approve(body, me.id)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.plugin.approved', target: saved.name, detail: {
      version: saved.version?.version ?? '', source: saved.version?.source.type ?? '', ...previous?.version !== undefined && { previous: previous.version.version },
      ...saved.note !== null && { note: saved.note.slice(0, 200) },
    } })
    sendJson(ctx.res, 200, saved)
  })

  router.patch('/admin/api/market/plugins/:name', async (ctx) => {
    const me = await admin(ctx)
    const saved = await market.update(ctx.params['name'] ?? '', await readJson(ctx.req) as Record<string, unknown>, me.id)
    await revisionNotifier.notify('market')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.plugin.updated', target: saved.name, detail: { featured: saved.featured } })
    sendJson(ctx.res, 200, saved)
  })

  router.post('/admin/api/market/blocked', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const saved = await market.block(await readJson(ctx.req) as Record<string, unknown>, me.id)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.plugin.blocked', target: saved.name, detail: saved.note === null ? {} : { note: saved.note.slice(0, 200) } })
    sendJson(ctx.res, 200, saved)
  })

  router.delete('/admin/api/market/plugins/:name', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const name = ctx.params['name'] ?? ''
    const existingPlugin = await db.get<{ status: string }>(
      'SELECT status FROM market_plugins WHERE tenant_id = $1 AND name = $2',
      [store.tenantId, name],
    )
    if (existingPlugin === undefined) throw new HttpError(404, 'plugin_not_found')
    if (existingPlugin.status === 'blocked') {
      if (!caps.canManageSecurity) throw new HttpError(403, 'security_role_required', 'Security administrator permission is required.')
    } else if (!caps.canManageSystem) {
      throw new HttpError(403, 'system_role_required', 'System administrator permission is required.')
    }
    const cascade = ctx.url.searchParams.get('cascade') === '1'
    const outcome = await retryTransaction(db, async (tx) => {
      await lockAuditChain(tx, store.tenantId)
      const previous = await tx.get<{ status: string }>(
        'SELECT status FROM market_plugins WHERE tenant_id = $1 AND name = $2',
        [store.tenantId, name],
      )
      if (previous === undefined) throw new HttpError(404, 'plugin_not_found')
      const updated: Array<{ id: string; name: string; version: number }> = []
      const now = Date.now()
      const note = 'removed market plugin ' + name
      if (previous.status === 'approved') {
        const activeProfiles = await tx.all<{ id: string; name: string; current_version: number; spec: string }>(
          'SELECT p.id, p.name, p.current_version, v.spec FROM profiles p JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version WHERE p.tenant_id = $1 AND p.archived_at IS NULL ORDER BY p.name',
          [store.tenantId],
        )
        const affected = activeProfiles
          .map(row => ({ ...row, parsed: JSON.parse(row.spec) as ProfileSpec }))
          .filter(row => (row.parsed.plugins?.required ?? []).some(req => req.name === name))
        if (affected.length > 0 && !cascade) {
          throw new HttpError(409, 'plugin_in_use', 'plugin is still required by profiles', {
            profiles: affected.map(profile => ({ id: profile.id, name: profile.name })),
          })
        }
        for (const profile of affected) {
          const remaining = (profile.parsed.plugins?.required ?? []).filter(req => req.name !== name)
          const nextPlugins = { ...profile.parsed.plugins }
          if (remaining.length > 0) nextPlugins.required = remaining
          else delete nextPlugins.required
          const nextSpec: ProfileSpec = { ...profile.parsed }
          if (Object.keys(nextPlugins).length > 0) nextSpec.plugins = nextPlugins
          else delete nextSpec.plugins
          const nextVersion = profile.current_version + 1
          const changed = await tx.run(
            'UPDATE profiles SET current_version = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND current_version = $5',
            [nextVersion, now, store.tenantId, profile.id, profile.current_version],
          )
          if (changed !== 1) throw new HttpError(409, 'profile_conflict', 'profile was modified by another administrator')
          await tx.run(
            'INSERT INTO profile_versions (tenant_id, profile_id, version, spec, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            [store.tenantId, profile.id, nextVersion, JSON.stringify(nextSpec), note, me.id, now],
          )
          updated.push({ id: profile.id, name: profile.name, version: nextVersion })
        }
      }
      const removed = await tx.run('DELETE FROM market_plugins WHERE tenant_id = $1 AND name = $2', [store.tenantId, name])
      if (removed === 0) throw new HttpError(404, 'plugin_not_found')
      await tx.run('DELETE FROM market_package_blobs WHERE tenant_id = $1 AND name = $2', [store.tenantId, name])
      await tx.run('DELETE FROM market_packages WHERE tenant_id = $1 AND name = $2', [store.tenantId, name])
      await store.bumpRevision(tx)
      for (const profile of updated) {
        await appendAuditInTransaction(tx, store.tenantId, {
          actorType: 'admin', actorId: me.id, action: 'profile.updated', target: profile.id,
          detail: { version: profile.version, note },
        })
      }
      await appendAuditInTransaction(tx, store.tenantId, {
        actorType: 'admin',
        actorId: me.id,
        action: previous.status === 'blocked' ? 'market.plugin.unblocked' : 'market.plugin.removed',
        target: name,
        ...updated.length > 0 && { detail: { cascadedProfiles: updated.map(profile => profile.id) } },
      })
      return { updated }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    sendJson(ctx.res, 200, cascade ? { ok: true, removedFromProfiles: outcome.updated } : { ok: true })
  })

  router.get('/v1/runtime-packs/:sha256/:filename', async (ctx) => {
    const resolved = await runtimePacks.resolveDownload(ctx.params['sha256'] ?? '')
    if (resolved === undefined) throw new HttpError(404, 'runtime_pack_not_found')
    let fh: Awaited<ReturnType<typeof open>>
    try {
      fh = await open(resolved.filePath, 'r')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HttpError(404, 'runtime_pack_not_found')
      }
      throw err
    }
    let closedByStream = false
    try {
      const fileStat = await fh.stat()
      const etag = '"' + resolved.sha256 + '"'
      ctx.res.setHeader('etag', etag)
      ctx.res.setHeader('cache-control', 'public, max-age=31536000, immutable')
      if (ctx.req.headers['if-none-match'] === etag) {
        ctx.res.writeHead(304)
        ctx.res.end()
        return
      }
      const safeHeaderFilename = resolved.filename.replace(/["\\\r\n]/g, '_')
      ctx.res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(fileStat.size),
        'content-disposition': `attachment; filename="${safeHeaderFilename}"`,
      })
      if (ctx.method === 'HEAD') {
        ctx.res.end()
        return
      }
      closedByStream = true
      await pipeline(fh.createReadStream(), ctx.res)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET' && code !== 'EPIPE') {
        console.warn('[server] runtime pack stream error:', err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (!closedByStream) await fh.close().catch(() => undefined)
    }
  })

  router.get('/admin/api/runtime-packs', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, {
      packages: await runtimePacks.list(),
      maxBytes: config.runtimePackMaxBytes,
    })
  })

  router.post('/admin/api/runtime-packs', async (ctx) => {
    const me = await admin(ctx)
    const filename = ctx.url.searchParams.get('filename') ?? undefined
    const uploaded = await runtimePacks.uploadFromStream(ctx.req, filename, me.id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'runtime-pack.uploaded',
      target: uploaded.sha256,
      detail: {
        platform: uploaded.platform,
        runtimeVersion: uploaded.runtimeVersion,
        pythonVersion: uploaded.pythonVersion,
        sizeBytes: uploaded.sizeBytes,
        signed: uploaded.signed,
      },
    })
    sendJson(ctx.res, 200, uploaded)
  })

  router.delete('/admin/api/runtime-packs/:sha256', async (ctx) => {
    const me = await admin(ctx)
    const force = ctx.url.searchParams.get('force') === '1'
    const removed = await runtimePacks.remove(ctx.params['sha256'] ?? '', force)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'runtime-pack.deleted',
      target: removed.sha256,
      detail: {
        platform: removed.platform,
        runtimeVersion: removed.runtimeVersion,
        filename: removed.filename,
        ...force && { forced: true },
      },
    })
    sendJson(ctx.res, 200, { ok: true })
  })
}
