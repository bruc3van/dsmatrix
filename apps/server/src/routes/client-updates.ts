import type { AppContext } from '../app-context.ts'
import { requestLang, SERVER_VERSION } from '../app-helpers.ts'
import { isClientUpdatePlatform } from '../client-releases.ts'
import { type Context, HttpError, parseSingleRange, readJsonObject, redirect, type Router, sendHtml, sendJson } from '../http.ts'
import { detectVisitorPlatform, DOWNLOAD_PORTAL_CSS, DOWNLOAD_PORTAL_SCRIPT, downloadPortalPage, messagePage } from '../pages.ts'
import { tenantBranding, tenantClientDownloadPortal, tenantClientUpdatePolicy } from '../store.ts'
import { isLoopbackHost, keyFingerprint, signClientUpdateFeed } from '@dsmatrix/protocol'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'

export function registerClientUpdatesRoutes(router: Router, app: AppContext): void {
  const { config, db, store, clientReleases, downloadLimiter, downloadPortalDefaults, sendDownloadPortalHtml } = app
  const { admin } = app.guards

  router.get('/v1/client-updates/dsmatrix-latest.json', async (ctx) => {
    const [feed, tenant, key] = await Promise.all([clientReleases.publishedFeed(), store.tenant(), store.signingKey()])
    ctx.res.setHeader('cache-control', 'no-cache')
    sendJson(ctx.res, 200, signClientUpdateFeed({
      ...feed,
      server: new URL(config.publicUrl).origin,
      organizationId: tenant.id,
      revision: tenant.config_revision,
      issuedAt: new Date().toISOString(),
    }, key.privateKey, key.record.keyId))
  })

  async function streamClientAsset(
    ctx: Context,
    resolved: { sha256: string; filename: string; sizeBytes: number; filePath: string; contentType: string },
    options: { applyLimits: boolean; cacheControl: string },
  ): Promise<void> {
    let portalPolicy: ReturnType<typeof tenantClientDownloadPortal> | undefined
    let releaseSlot: (() => void) | undefined
    let fh: Awaited<ReturnType<typeof open>> | undefined
    let throttle: ReturnType<typeof downloadLimiter.createThrottleStream> | undefined
    let closedByStream = false
    try {
      if (options.applyLimits && ctx.method !== 'HEAD') {
        const tenant = await store.tenant()
        portalPolicy = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
        releaseSlot = downloadLimiter.tryAcquire(portalPolicy.maxConcurrent)
        if (releaseSlot === undefined) {
          ctx.res.writeHead(503, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'retry-after': '15',
          })
          ctx.res.end(JSON.stringify({ error: 'download_concurrency_limit', retryAfterSeconds: 15 }))
          return
        }
        ctx.res.once('finish', releaseSlot)
      }
      try {
        fh = await open(resolved.filePath, 'r')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new HttpError(404, 'client_asset_not_found')
        }
        throw err
      }
      const fileStat = await fh.stat()
      const etag = '"' + resolved.sha256 + '"'
      if (ctx.req.headers['if-none-match'] === etag) {
        ctx.res.writeHead(304, {
          etag,
          'cache-control': options.cacheControl,
          'accept-ranges': 'bytes',
        })
        ctx.res.end()
        return
      }
      const parsedRange = parseSingleRange(ctx.req.headers['range'], fileStat.size)
      if (parsedRange.kind === 'invalid') {
        ctx.res.writeHead(416, {
          'cache-control': 'no-store',
          'content-range': `bytes */${String(fileStat.size)}`,
        })
        ctx.res.end()
        return
      }
      const safeHeaderFilename = resolved.filename.replace(/["\\\r\n]/g, '_')
      const baseHeaders: Record<string, string> = {
        etag,
        'cache-control': options.cacheControl,
        'accept-ranges': 'bytes',
        'content-type': resolved.contentType,
        'content-disposition': `attachment; filename="${safeHeaderFilename}"`,
      }
      if (parsedRange.kind === 'partial') {
        baseHeaders['content-range'] = `bytes ${String(parsedRange.start)}-${String(parsedRange.end)}/${String(fileStat.size)}`
        baseHeaders['content-length'] = String(parsedRange.end - parsedRange.start + 1)
      } else {
        baseHeaders['content-length'] = String(fileStat.size)
      }
      if (ctx.method === 'HEAD') {
        ctx.res.writeHead(parsedRange.kind === 'partial' ? 206 : 200, baseHeaders)
        ctx.res.end()
        return
      }
      ctx.res.writeHead(parsedRange.kind === 'partial' ? 206 : 200, baseHeaders)
      const readStream = parsedRange.kind === 'partial'
        ? fh.createReadStream({ start: parsedRange.start, end: parsedRange.end })
        : fh.createReadStream()
      try {
        throttle = portalPolicy !== undefined
          ? downloadLimiter.createThrottleStream({
            perConnectionMbPerSec: portalPolicy.rateLimitMbPerSec,
            totalMbPerSec: portalPolicy.totalRateLimitMbPerSec,
          })
          : undefined
      } catch (err) {
        readStream.destroy()
        throw err
      }
      closedByStream = true
      if (throttle !== undefined) {
        await pipeline(readStream, throttle, ctx.res)
      } else {
        await pipeline(readStream, ctx.res)
      }
    } catch (err) {
      if (err instanceof HttpError) throw err
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET' && code !== 'EPIPE') {
        console.warn('[server] client installer stream error:', err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (throttle !== undefined && !throttle.destroyed) throttle.destroy()
      if (releaseSlot !== undefined) {
        ctx.res.off('finish', releaseSlot)
        releaseSlot()
      }
      if (fh !== undefined && !closedByStream) await fh.close().catch(() => undefined)
    }
  }

  router.get('/download/', ({ res }) => {
    redirect(res, '/download')
  })

  router.get('/download/portal.css', ({ res }) => {
    res.writeHead(200, {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    res.end(DOWNLOAD_PORTAL_CSS)
  })

  router.get('/download/portal.js', ({ res }) => {
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-cache',
    })
    res.end(DOWNLOAD_PORTAL_SCRIPT)
  })

  router.get('/download', async (ctx) => {
    const lang = requestLang(ctx.req, ctx.url)
    const zh = lang === 'zh'
    const serverOrigin = new URL(config.publicUrl).origin
    const host = new URL(config.publicUrl).host
    const tenant = await store.tenant()
    const portal = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
    if (!portal.enabled) {
      sendHtml(
        ctx.res,
        404,
        messagePage(
          lang,
          zh ? '下载门户未开启' : 'Download portal disabled',
          zh ? '当前组织未开启客户端下载门户，请联系 IT 管理员。' : 'The client download portal is currently disabled. Contact your IT administrator.',
          host,
        ),
      )
      return
    }
    const [release, publicKeys] = await Promise.all([
      clientReleases.publishedRelease(),
      portal.showJoinAddress ? store.publicKeys() : Promise.resolve(undefined),
    ])
    const branding = tenantBranding(tenant)
    const joinAddress = portal.showJoinAddress && publicKeys !== undefined
      ? serverOrigin + '/#key=' + keyFingerprint(publicKeys)
      : undefined
    const html = downloadPortalPage({
      organization: tenant.name,
      ...branding !== undefined && { branding },
      lang,
      host,
      serverOrigin,
      ...release !== undefined && {
        release: {
          version: release.version,
          publishedAt: release.publishedAt,
          assets: release.assets.map(asset => ({
            platform: asset.platform,
            filename: asset.filename,
            sha256: asset.sha256,
            sizeBytes: asset.sizeBytes,
            downloadUrl: asset.downloadUrl,
          })),
        },
      },
      visitor: detectVisitorPlatform(ctx.req.headers),
      showJoinAddress: portal.showJoinAddress,
      ...joinAddress !== undefined && { joinAddress },
      ...(config.orchestrator !== undefined ? { webWorkspaceUrl: '/app/' } : {}),
    })
    ctx.res.setHeader('cache-control', 'no-cache')
    sendDownloadPortalHtml(ctx.res, 200, html)
  })

  router.get('/download/latest/:platform', async (ctx) => {
    const tenant = await store.tenant()
    const portal = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
    if (!portal.enabled) throw new HttpError(404, 'download_portal_disabled')
    const rawPlatform = ctx.params['platform'] ?? ''
    if (!isClientUpdatePlatform(rawPlatform)) throw new HttpError(400, 'invalid_client_platform')
    const release = await clientReleases.publishedRelease()
    const asset = release?.assets.find(item => item.platform === rawPlatform && item.filePresent)
    if (asset === undefined) throw new HttpError(404, 'client_asset_not_found')
    ctx.res.setHeader('cache-control', 'no-store')
    redirect(ctx.res, asset.downloadUrl)
  })

  router.get('/v1/client-updates/files/:sha256/:filename', async (ctx) => {
    const resolved = await clientReleases.resolveDownload(ctx.params['sha256'] ?? '', { publishedOnly: true })
    if (resolved === undefined) throw new HttpError(404, 'client_asset_not_found')
    await streamClientAsset(ctx, resolved, {
      applyLimits: true,
      cacheControl: 'public, max-age=31536000, immutable',
    })
  })

  router.get('/admin/api/client-updates/releases/:version/assets/:platform/download', async (ctx) => {
    await admin(ctx, false)
    const resolved = await clientReleases.resolveAssetByVersionPlatform(ctx.params['version'] ?? '', ctx.params['platform'] ?? '')
    if (resolved === undefined) throw new HttpError(404, 'client_asset_not_found')
    await streamClientAsset(ctx, resolved, {
      applyLimits: false,
      cacheControl: 'no-store',
    })
  })

  router.get('/admin/api/client-updates', async (ctx) => {
    await admin(ctx, false)
    const [tenant, releases, activeDevices] = await Promise.all([
      store.tenant(),
      clientReleases.list(),
      db.all<{ platform: string | null; arch: string | null; client_version: string | null; protocol: number | null }>(
        "SELECT platform, arch, client_version, protocol FROM devices WHERE tenant_id = $1 AND status = 'active' AND (mode IS NULL OR mode <> 'personal') AND COALESCE(device_kind, 'desktop') IN ('desktop', 'computer_node')",
        [store.tenantId],
      ),
    ])
    const byVersion = new Map<string, number>()
    const byPlatform = new Map<string, { os: string; arch: string; count: number }>()
    let legacyProtocolCount = 0
    for (const dev of activeDevices) {
      const ver = (dev.client_version ?? '').trim() || 'unknown'
      byVersion.set(ver, (byVersion.get(ver) ?? 0) + 1)
      const os = (dev.platform ?? '').trim() || 'unknown'
      const arch = (dev.arch ?? '').trim() || 'unknown'
      const key = os + ':' + arch
      const existing = byPlatform.get(key)
      if (existing === undefined) byPlatform.set(key, { os, arch, count: 1 })
      else existing.count += 1
      if (Number(dev.protocol ?? 2) < 7) legacyProtocolCount += 1
    }
    const base = config.publicUrl.replace(/\/$/, '')
    const baseUrl = new URL(base)
    const portal = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
    sendJson(ctx.res, 200, {
      policy: tenantClientUpdatePolicy(tenant),
      portal: {
        ...portal,
        url: base + '/download',
        defaults: downloadPortalDefaults,
      },
      hostedFeedUrl: base + '/v1/client-updates/dsmatrix-latest.json',
      hostedFeedSecure: baseUrl.protocol === 'https:',
      hostedFeedLoopback: isLoopbackHost(baseUrl.hostname),
      signedFeed: true,
      hasCustomCa: config.tlsCaPem !== undefined,
      serverVersion: SERVER_VERSION,
      maxBytes: config.clientReleaseMaxBytes,
      releases,
      fleet: {
        total: activeDevices.length,
        legacyProtocolCount,
        byVersion: [...byVersion.entries()].map(([version, count]) => ({ version, count })).sort((a, b) => b.count - a.count || a.version.localeCompare(b.version)),
        byPlatform: [...byPlatform.values()].sort((a, b) => b.count - a.count),
      },
    })
  })

  router.patch('/admin/api/client-updates/policy', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJsonObject(ctx.req) as {
      mode?: unknown
      autoCheck?: unknown
      force?: unknown
      minVersion?: unknown
    }
    const updated = await store.updateTenant({ clientUpdatePolicy: body })
    const policy = tenantClientUpdatePolicy(updated)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-update.policy.updated',
      target: updated.id,
      detail: {
        mode: policy.mode,
        force: policy.force,
        ...policy.minVersion !== undefined && { minVersion: policy.minVersion },
        ...policy.autoCheck !== undefined && { autoCheck: policy.autoCheck },
      },
    })
    sendJson(ctx.res, 200, { policy, revision: updated.config_revision })
  })

  router.patch('/admin/api/client-updates/portal', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJsonObject(ctx.req) as {
      enabled?: unknown
      showJoinAddress?: unknown
      maxConcurrent?: unknown
      rateLimitMbPerSec?: unknown
      totalRateLimitMbPerSec?: unknown
    }
    const before = tenantClientDownloadPortal(await store.tenant(), downloadPortalDefaults)
    const updated = await store.updateTenant({ clientDownloadPortal: body })
    const portal = tenantClientDownloadPortal(updated, downloadPortalDefaults)
    downloadLimiter.updateLimits({
      perConnectionMbPerSec: portal.rateLimitMbPerSec,
      totalMbPerSec: portal.totalRateLimitMbPerSec,
    })
    const changed = before.enabled !== portal.enabled
      || before.showJoinAddress !== portal.showJoinAddress
      || before.customMaxConcurrent !== portal.customMaxConcurrent
      || before.customRateLimitMbPerSec !== portal.customRateLimitMbPerSec
      || before.customTotalRateLimitMbPerSec !== portal.customTotalRateLimitMbPerSec
      || before.maxConcurrent !== portal.maxConcurrent
      || before.rateLimitMbPerSec !== portal.rateLimitMbPerSec
      || before.totalRateLimitMbPerSec !== portal.totalRateLimitMbPerSec
    if (changed) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'client-download-portal.updated',
        target: updated.id,
        detail: {
          enabled: portal.enabled,
          showJoinAddress: portal.showJoinAddress,
          maxConcurrent: portal.maxConcurrent,
          rateLimitMbPerSec: portal.rateLimitMbPerSec,
          totalRateLimitMbPerSec: portal.totalRateLimitMbPerSec,
        },
      })
    }
    const base = config.publicUrl.replace(/\/$/, '')
    sendJson(ctx.res, 200, {
      portal: {
        ...portal,
        url: base + '/download',
        defaults: downloadPortalDefaults,
      },
      revision: updated.config_revision,
    })
  })

  router.post('/admin/api/client-updates/releases', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJsonObject(ctx.req) as { version?: unknown; notes?: unknown }
    const saved = await clientReleases.saveRelease(body.version, { notes: body.notes }, me.id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.saved',
      target: saved.version,
      detail: { status: saved.status },
    })
    sendJson(ctx.res, 200, saved)
  })

  router.post('/admin/api/client-updates/releases/:version/assets', async (ctx) => {
    const me = await admin(ctx)
    const version = ctx.params['version'] ?? ''
    const platform = ctx.url.searchParams.get('platform') ?? ''
    const filename = ctx.url.searchParams.get('filename') ?? undefined
    const uploaded = await clientReleases.uploadAssetFromStream(ctx.req, { version, platform, filename }, me.id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.asset.uploaded',
      target: uploaded.version + '/' + uploaded.platform,
      detail: {
        version: uploaded.version,
        platform: uploaded.platform,
        filename: uploaded.filename,
        sha256: uploaded.sha256,
        sizeBytes: uploaded.sizeBytes,
      },
    })
    sendJson(ctx.res, 200, uploaded)
  })

  router.delete('/admin/api/client-updates/releases/:version/assets/:platform', async (ctx) => {
    const me = await admin(ctx)
    const removed = await clientReleases.deleteAsset(ctx.params['version'] ?? '', ctx.params['platform'] ?? '')
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.asset.deleted',
      target: removed.version + '/' + removed.platform,
      detail: { version: removed.version, platform: removed.platform, filename: removed.filename },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/client-updates/releases/:version/publish', async (ctx) => {
    const me = await admin(ctx)
    const published = await clientReleases.publishRelease(ctx.params['version'] ?? '')
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.published',
      target: published.version,
      detail: { platforms: published.assets.filter(a => a.filePresent).map(a => a.platform).join(',') },
    })
    sendJson(ctx.res, 200, published)
  })

  router.post('/admin/api/client-updates/unpublish', async (ctx) => {
    const me = await admin(ctx)
    const result = await clientReleases.unpublishRelease()
    if (result.version !== null) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'client-release.unpublished',
        target: result.version,
      })
    }
    sendJson(ctx.res, 200, { ok: true, previousVersion: result.version })
  })

  router.delete('/admin/api/client-updates/releases/:version', async (ctx) => {
    const me = await admin(ctx)
    const removed = await clientReleases.deleteRelease(ctx.params['version'] ?? '')
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.deleted',
      target: removed.version,
      detail: { assetsRemoved: removed.assetsRemoved },
    })
    sendJson(ctx.res, 200, { ok: true })
  })
}
