import type { AppContext } from '../app-context.ts'
import { parseBoundedInt } from '../app-helpers.ts'
import { sendCsv } from '../csv.ts'
import { cancelResponseBody, type Context, HttpError, readBoundedText, readJson, type Router, sendJson } from '../http.ts'
import { createMetering, localDay, type Metering } from '../metering.ts'
import { extractOutboundHostPort, isOutboundBlockedError, outboundGuardOptions, resolveOutboundPolicyMode, safeOutboundFetch } from '../outbound-guard.ts'

export function registerGatewayUsageRoutes(router: Router, app: AppContext): void {
  const { config, db, fetchImpl, sealer, store, metering } = app
  const { admin } = app.guards

  router.get('/admin/api/usage', async (ctx) => {
    await admin(ctx, false)
    const days = Math.min(Math.max(Number(ctx.url.searchParams.get('days') ?? 30) || 30, 1), 365)
    const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10)
    const rows = await db.all<{ user_id: string; day: string; requests: number; prompt_tokens: number; completion_tokens: number }>(
      'SELECT user_id, day, requests, prompt_tokens, completion_tokens FROM gateway_usage WHERE tenant_id = $1 AND day >= $2 ORDER BY day', [store.tenantId, since])
    sendJson(ctx.res, 200, { since, rows: rows.map(row => ({ ...row, requests: Number(row.requests), prompt_tokens: Number(row.prompt_tokens), completion_tokens: Number(row.completion_tokens) })) })
  })

  const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

  const shiftDay = (day: string, days: number): string => new Date(Date.parse(day + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10)

  async function usageFilter(ctx: Context): Promise<Parameters<Metering['summary']>[0]> {
    const query = ctx.url.searchParams
    const today = localDay(Date.now(), config.timeZone)
    const to = DAY_PATTERN.test(query.get('to') ?? '') ? query.get('to') as string : today
    const from = DAY_PATTERN.test(query.get('from') ?? '') ? query.get('from') as string : shiftDay(to, -29)
    const filter: Parameters<Metering['summary']>[0] = { from: from <= to ? from : to, to }
    if (query.get('user')) filter.userId = query.get('user') as string
    if (query.get('department')) filter.departmentIds = await metering.subtree(query.get('department') as string)
    if (query.get('model')) filter.model = query.get('model') as string
    if (query.get('client')) filter.client = query.get('client') as string
    if (query.get('status')) filter.status = query.get('status') as string
    return filter
  }

  router.get('/admin/api/catalog', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, {
      upstreams: await metering.upstreams(),
      models: await metering.models(),
      outboundPolicy: {
        mode: resolveOutboundPolicyMode(config),
        allowPrivateEndpoints: config.allowPrivateEndpoints === true,
        allowedPrivateHosts: [...(config.allowedPrivateHosts ?? [])],
      },
    })
  })

  router.post('/admin/api/catalog/upstreams', async (ctx) => {
    const me = await admin(ctx)
    sendJson(ctx.res, 200, await saveProvider(me.id, undefined, await readJson(ctx.req) as Record<string, unknown>))
  })

  router.patch('/admin/api/catalog/upstreams/:id', async (ctx) => {
    const me = await admin(ctx)
    sendJson(ctx.res, 200, await saveProvider(me.id, ctx.params['id'], await readJson(ctx.req) as Record<string, unknown>))
  })

  async function saveProvider(actorId: string, id: string | undefined, body: Record<string, unknown>) {
    const selected = body['models'] ?? []
    if (!Array.isArray(selected) || selected.length > 200) throw new HttpError(400, 'invalid_models')
    const builtIn = id === 'default' && 'models' in body && !('name' in body || 'baseUrl' in body || 'apiKey' in body)
    const { saved, added } = await db.transaction(async (transaction) => {
      const catalog = createMetering(transaction, store.tenantId, sealer, config)
      const saved = builtIn ? (await catalog.upstreams()).find(item => item.id === id) : await catalog.saveUpstream(id, body)
      if (saved === undefined) throw new HttpError(404, 'upstream_not_found')
      return { saved, added: selected.length === 0 ? [] : await catalog.addUpstreamModels(saved.id, selected) }
    })
    metering.invalidateCache()
    await store.bumpRevision()
    if (!builtIn) {
      await store.audit({ actorType: 'admin', actorId, action: id === undefined ? 'catalog.upstream.created' : 'catalog.upstream.updated', target: saved.id,
        detail: { name: saved.name, baseUrl: saved.baseUrl, ...id !== undefined && { keyChanged: typeof body['apiKey'] === 'string' && body['apiKey'] !== '' } } })
    }
    for (const model of added) {
      await store.audit({ actorType: 'admin', actorId, action: 'catalog.model.saved', target: model.id,
        detail: { upstream: model.upstreamId, upstreamModel: model.upstreamModel, prices: model.prices, enabled: model.enabled } })
    }
    return { ...saved, models: saved.models + added.length }
  }

  router.delete('/admin/api/catalog/upstreams/:id', async (ctx) => {
    const me = await admin(ctx)
    await metering.deleteUpstream(ctx.params['id'] ?? '')
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'catalog.upstream.deleted', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/catalog/upstreams/test', async (ctx) => {
    await admin(ctx)
    const body = await readJson(ctx.req) as Record<string, unknown>
    const key = typeof body['apiKey'] === 'string' ? body['apiKey'].trim() : ''
    await probeUpstream(ctx, { url: metering.baseUrl(body['baseUrl']), ...key && { key } })
  })

  router.post('/admin/api/catalog/upstreams/:id/test', async (ctx) => {
    await admin(ctx)
    const target = await metering.upstreamTarget(ctx.params['id'] ?? '')
    if (target === undefined) throw new HttpError(404, 'upstream_not_found')
    await probeUpstream(ctx, target)
  })

  async function probeUpstream(ctx: Context, target: { url: string; key?: string }) {
    const started = Date.now()
    try {
      const response = await safeOutboundFetch(
        target.url + '/models',
        {
          headers: target.key === undefined ? {} : { authorization: 'Bearer ' + target.key },
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        },
        outboundGuardOptions(config),
        fetchImpl,
      )
      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBody(response)
        sendJson(ctx.res, 200, { ok: false, status: response.status, ms: Date.now() - started, models: [], error: 'upstream_redirect_rejected' })
        return
      }
      let body: { data?: Array<{ id?: unknown }> } | null = null
      try {
        const raw = await readBoundedText(response, 2 * 1024 * 1024, 'Upstream /models')
        body = JSON.parse(raw) as { data?: Array<{ id?: unknown }> } | null
      } catch {
        await cancelResponseBody(response)
      }
      const models = (body?.data ?? []).map(item => item.id).filter((id): id is string => typeof id === 'string').slice(0, 200)
      sendJson(ctx.res, 200, { ok: response.ok, status: response.status, ms: Date.now() - started, models })
    } catch (error) {
      const blocked = isOutboundBlockedError(error)
      const blockedHost = blocked ? extractOutboundHostPort(target.url) : undefined
      sendJson(ctx.res, 200, {
        ok: false,
        ms: Date.now() - started,
        models: [],
        ...(blocked ? { errorCode: 'upstream_blocked' } : {}),
        ...(blockedHost !== undefined ? { blockedHost } : {}),
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  router.put('/admin/api/catalog/models/:id', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const prev = await metering.model(id)
    const body = await readJson(ctx.req) as Record<string, unknown>
    const saved = await metering.saveModel(id, body, body['createOnly'] === true)
    await store.bumpRevision()
    const toggleOnly = prev !== undefined && body['enabled'] !== undefined && prev.enabled !== saved.enabled
      && Object.keys(body).every(key => key === 'enabled')
    const action = toggleOnly ? (saved.enabled ? 'catalog.model.enabled' : 'catalog.model.disabled') : 'catalog.model.saved'
    await store.audit({ actorType: 'admin', actorId: me.id, action, target: saved.id, detail: { name: saved.name, upstream: saved.upstreamId, upstreamModel: saved.upstreamModel, prices: saved.prices, enabled: saved.enabled } })
    sendJson(ctx.res, 200, saved)
  })

  router.delete('/admin/api/catalog/models/:id', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const profilesUsingModel = (await store.profiles())
      .filter(profile => Object.values(profile.spec.models?.providers ?? {}).some(route => (route.models ?? []).some(model => model.id === id)))
      .map(profile => profile.name)
    const usedAsFallback = (await metering.quotas()).some(quota => quota.fallbackModel === id)
    if (profilesUsingModel.length > 0 || usedAsFallback) {
      throw new HttpError(409, 'model_in_use', 'model is still referenced by profiles or quotas')
    }
    await metering.deleteModel(id)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'catalog.model.deleted', target: id })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/usage/summary', async (ctx) => {
    await admin(ctx, false)
    const topN = parseBoundedInt(ctx.url.searchParams.get('topN'), 50, 1, 200)
    sendJson(ctx.res, 200, await metering.summary(await usageFilter(ctx), topN))
  })

  function usageCursor(url: URL): { at: number; id: string } | undefined {
    const raw = url.searchParams.get('cursor') ?? ''
    const separator = raw.indexOf(':')
    if (separator <= 0) return undefined
    const at = Number(raw.slice(0, separator))
    const id = raw.slice(separator + 1)
    return Number.isFinite(at) && at > 0 && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? { at, id } : undefined
  }

  function legacyBefore(url: URL): number | undefined {
    const before = Number(url.searchParams.get('before') ?? '')
    return Number.isFinite(before) && before > 0 ? before : undefined
  }

  router.get('/admin/api/usage/requests', async (ctx) => {
    await admin(ctx, false)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 50, 1, 500)
    sendJson(ctx.res, 200, await metering.requests(await usageFilter(ctx), limit, legacyBefore(ctx.url), usageCursor(ctx.url)))
  })

  async function mcpUsageFilter(ctx: Context): Promise<Parameters<Metering['mcpSummary']>[0]> {
    const query = ctx.url.searchParams
    const today = localDay(Date.now(), config.timeZone)
    const to = DAY_PATTERN.test(query.get('to') ?? '') ? query.get('to') as string : today
    const from = DAY_PATTERN.test(query.get('from') ?? '') ? query.get('from') as string : shiftDay(to, -29)
    const filter: Parameters<Metering['mcpSummary']>[0] = { from: from <= to ? from : to, to }
    if (query.get('user')) filter.userId = query.get('user') as string
    if (query.get('department')) filter.departmentIds = await metering.subtree(query.get('department') as string)
    if (query.get('mcp')) filter.mcpId = query.get('mcp') as string
    if (query.get('tool')) filter.toolName = query.get('tool') as string
    if (query.get('status')) filter.status = query.get('status') as string
    return filter
  }

  router.get('/admin/api/usage/mcp/summary', async (ctx) => {
    await admin(ctx, false)
    const topN = parseBoundedInt(ctx.url.searchParams.get('topN'), 50, 1, 200)
    sendJson(ctx.res, 200, await metering.mcpSummary(await mcpUsageFilter(ctx), topN))
  })

  router.get('/admin/api/usage/mcp/requests', async (ctx) => {
    await admin(ctx, false)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 50, 1, 500)
    sendJson(ctx.res, 200, await metering.mcpRequests(await mcpUsageFilter(ctx), limit, legacyBefore(ctx.url), usageCursor(ctx.url)))
  })

  async function exportUsage(ctx: Context, mcp: boolean): Promise<void> {
    const me = await admin(ctx, false)
    const [filter, users, deps] = await Promise.all([
      mcp ? mcpUsageFilter(ctx) : usageFilter(ctx),
      store.users({ accountKind: 'all' }),
      store.departments(),
    ])
    const people = new Map(users.map(user => [user.id, user]))
    const departments = new Map(deps.map(department => [department.id, department.name]))
    const fields = mcp
      ? ['mcp', 'tool', 'method', 'client', 'status', 'http_status', 'error', 'duration_ms']
      : ['model', 'served_model', 'fallback_from', 'upstream', 'client', 'endpoint', 'stream', 'status', 'http_status', 'error', 'stop_reason',
          'input_tokens', 'cache_read_tokens', 'output_tokens', 'reasoning_tokens', 'cost_yuan', 'ttft_ms', 'duration_ms']
    const read = mcp ? metering.mcpRequests : metering.requests
    const file = (mcp ? 'dsmatrix-mcp-usage-' : 'dsmatrix-usage-') + filter.from + '-' + filter.to + '.csv'
    await sendCsv(ctx.res, file, ['time', 'member', 'email', 'department', ...fields], (size, cursor) => read(filter, size, undefined, cursor), row => {
      const person = people.get(String(row['user_id']))
      const common = [
        new Date(Number(row['started_at'])).toISOString(), person?.name ?? row['user_id'], person?.email ?? '', departments.get(String(row['department_id'])) ?? '',
      ]
      if (mcp) return [...common, row['mcp_id'], row['tool_name'], row['method'], row['client'], row['status'], row['http_status'], row['error'], row['duration_ms']]
      return [...common, row['model'], row['served_model'], row['fallback_from'], row['upstream_id'], row['client'], row['endpoint'],
        Number(row['stream']) === 1 ? 'yes' : 'no', row['status'], row['http_status'], row['error'], row['stop_reason'],
        row['input_tokens'], row['cache_read_tokens'], row['output_tokens'], row['reasoning_tokens'],
        row['cost_micros'] === null ? '' : (Number(row['cost_micros']) / 1_000_000).toFixed(6), row['ttft_ms'], row['duration_ms']]
    }, rows => store.audit({ actorType: 'admin', actorId: me.id, action: 'usage.exported', detail: { ...mcp && { kind: 'mcp' }, from: filter.from, to: filter.to, rows } }))
  }

  router.get('/admin/api/usage/mcp/export', ctx => exportUsage(ctx, true))

  router.get('/admin/api/usage/export', ctx => exportUsage(ctx, false))

  router.get('/admin/api/quotas', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, await metering.overview())
  })

  router.post('/admin/api/quotas', async (ctx) => {
    const me = await admin(ctx)
    const saved = await metering.saveQuota(undefined, await readJson(ctx.req) as Record<string, unknown>)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'quota.created', target: saved.id, detail: { ...saved } })
    sendJson(ctx.res, 200, saved)
  })

  router.patch('/admin/api/quotas/:id', async (ctx) => {
    const me = await admin(ctx)
    const saved = await metering.saveQuota(ctx.params['id'], await readJson(ctx.req) as Record<string, unknown>)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'quota.updated', target: saved.id, detail: { ...saved } })
    sendJson(ctx.res, 200, saved)
  })

  router.delete('/admin/api/quotas/:id', async (ctx) => {
    const me = await admin(ctx)
    await metering.deleteQuota(ctx.params['id'] ?? '')
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'quota.deleted', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })
}
