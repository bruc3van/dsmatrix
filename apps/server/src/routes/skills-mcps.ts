import type { AppContext } from '../app-context.ts'
import { parseJsonUnknown, redactMcp } from '../app-helpers.ts'
import { hasRequiredEmailIdentityHeader, validateIdentityHeaders } from '../attributes.ts'
import { appendAuditInTransaction, lockAuditChain } from '../audit.ts'
import { sha256 } from '../crypto.ts'
import { retryTransaction } from '../db.ts'
import { bearer, type Context, HttpError, readJson, readJsonObject, readText, type Router, sendJson, sendJsonCompressed } from '../http.ts'
import { createMarket, type LocalizedText, type Market, SKILL_DISTRIBUTIONS, SKILL_SUBMISSION_STATUSES, SKILL_TOKEN_PREFIX, type SkillDistribution, type SkillMeta, type SkillSubmissionRecord, type SkillSubmissionStatus } from '../market.ts'
import { restoreMaskedMcpSecrets } from '../mcp-credentials.ts'
import { OFFICE_SKILLS_CATALOG_VERSION, OFFICE_SKILLS_SOURCE, OFFICE_STARTER_SKILLS, officeCatalogEntries } from '../office-catalog.ts'
import { PRESET_SKILLS, PRESET_SKILLS_BY_ID, PRESET_SKILLS_CATALOG_VERSION, PRESET_SKILLS_SOURCES, presetCatalogEntries } from '../preset-skills-catalog.ts'
import type { User } from '../store.ts'
import { API, type ClientSkillSubmission, type CompanyPluginItem, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, isScriptPath, type McpListResponse, type PluginInstallPolicy, type PluginListResponse, type QuotaListResponse, RUNNER_ID_HEADER, RUNNER_LEASE_HEADER, RUNNER_PROOF_HEADER, type SkillListResponse, type SkillSubmissionListResponse } from '@dsmatrix/protocol'

export function registerSkillsMcpsRoutes(router: Router, app: AppContext): void {
  const { config, db, fetchImpl, sealer, store, auth, market, metering, composer } = app
  const { device, admin, authenticateRunnerRequest } = app.guards

  async function profileSkillsForPerson(person: User): Promise<Map<string, string[]>> {
    const [layers, allProfiles] = await Promise.all([store.profilesFor(person), store.profiles({ includeArchived: true })])
    const profileNames = new Map(allProfiles.map(item => [item.id, item.name]))
    const out = new Map<string, string[]>()
    for (const layer of layers) {
      const name = profileNames.get(layer.id) ?? layer.id
      for (const skillId of layer.spec.skillLibrary ?? []) {
        const list = out.get(skillId) ?? []
        if (!list.includes(name)) list.push(name)
        out.set(skillId, list)
      }
    }
    return out
  }

  async function profileMcpsForPerson(person: User): Promise<Map<string, string[]>> {
    const [layers, allProfiles] = await Promise.all([store.profilesFor(person), store.profiles({ includeArchived: true })])
    const profileNames = new Map(allProfiles.map(item => [item.id, item.name]))
    const out = new Map<string, string[]>()
    for (const layer of layers) {
      const name = profileNames.get(layer.id) ?? layer.id
      const ids = new Set<string>([
        ...(layer.spec.mcpLibrary ?? []),
        ...(layer.spec.mcp ?? []).filter(entry => entry.enabled !== false).map(entry => entry.name),
      ])
      for (const mcpId of ids) {
        const list = out.get(mcpId) ?? []
        if (!list.includes(name)) list.push(name)
        out.set(mcpId, list)
      }
    }
    return out
  }

  function pickLocalizedText(value: LocalizedText | undefined): string | undefined {
    if (value === undefined) return undefined
    if (typeof value === 'string') return value
    if (typeof value['zh'] === 'string' && value['zh'] !== '') return value['zh']
    if (typeof value['en'] === 'string' && value['en'] !== '') return value['en']
    for (const item of Object.values(value)) {
      if (typeof item === 'string' && item !== '') return item
    }
    return undefined
  }

  function marketPluginInstallSpec(name: string, version: NonNullable<Awaited<ReturnType<Market['plugins']>>[number]['version']>): string {
    if (version.source.type === 'git') {
      const repo = version.source.url.replace(/\/+$/, '').replace(/\.git$/i, '')
      return 'git+' + repo + '.git#' + version.source.commit + (version.source.path !== undefined ? '&path:/' + version.source.path : '')
    }
    return name + '@' + version.version
  }

  async function profilePluginsForPerson(person: User): Promise<{
    assigned: Array<{ name: string; spec: string; policy: PluginInstallPolicy; sourceProfiles: string[] }>
    blocked: Set<string>
  }> {
    const [layers, allProfiles] = await Promise.all([store.profilesFor(person), store.profiles({ includeArchived: true })])
    const profileNames = new Map(allProfiles.map(item => [item.id, item.name]))
    const byName = new Map<string, { name: string; spec: string; policy: PluginInstallPolicy; sourceProfiles: string[] }>()
    const blocked = new Set<string>()
    for (const layer of layers) {
      const profileName = profileNames.get(layer.id) ?? layer.id
      for (const name of layer.spec.plugins?.blocked ?? []) blocked.add(name)
      for (const plugin of layer.spec.plugins?.required ?? []) {
        const existing = byName.get(plugin.name)
        const sourceProfiles = existing === undefined
          ? [profileName]
          : existing.sourceProfiles.includes(profileName)
            ? existing.sourceProfiles
            : [...existing.sourceProfiles, profileName]
        byName.set(plugin.name, {
          name: plugin.name,
          spec: plugin.spec,
          policy: plugin.policy ?? 'exact',
          sourceProfiles,
        })
      }
    }
    return {
      assigned: [...byName.values()].filter(item => !blocked.has(item.name)),
      blocked,
    }
  }

  function clientSkillSubmission(item: SkillSubmissionRecord): ClientSkillSubmission {
    const fileKeys = Object.keys(item.files)
    return {
      id: item.id,
      skillId: item.skillId,
      title: item.title,
      ...item.description !== null && { description: item.description },
      ...item.note !== null && { note: item.note },
      fileCount: fileKeys.length,
      scriptCount: fileKeys.filter(isScriptPath).length,
      status: item.status,
      ...item.reviewNote !== null && { reviewNote: item.reviewNote },
      createdAt: new Date(item.createdAt).toISOString(),
      ...item.reviewedAt !== null && { reviewedAt: new Date(item.reviewedAt).toISOString() },
    }
  }

  async function authenticateSkillAccess(
    ctx: Context,
    options: { parseBody?: boolean; maxBodyBytes?: number } = {},
  ): Promise<{ person: User; deviceId: string; body: unknown; channel: 'agent-tool' | 'workbench' }> {
    const rawBearer = bearer(ctx.req)
    if (rawBearer !== undefined && rawBearer.startsWith(SKILL_TOKEN_PREFIX)) {
      const authResult = await market.authenticateSkillToken(rawBearer)
      if (authResult === undefined) {
        throw new HttpError(401, 'unauthorized', 'skill token invalid or revoked')
      }
      const status = await auth.verifyAndTouchDeviceSession(authResult.deviceId, authResult.userId)
      if (status !== 'ok') {
        throw new HttpError(401, status === 'idle_expired' ? 'session_idle_expired' : 'unauthorized')
      }
      const person = await store.user(authResult.userId)
      if (person?.status !== 'active') {
        throw new HttpError(401, 'unauthorized', 'user is not active')
      }
      let body: unknown = {}
      if (options.parseBody === true) {
        const rawText = await readText(ctx.req, options.maxBodyBytes ?? 3_000_000)
        if (rawText !== '') {
          try { body = parseJsonUnknown(rawText) } catch { throw new HttpError(400, 'invalid_json') }
        }
      }
      return { person, deviceId: authResult.deviceId, body, channel: 'agent-tool' }
    }
    const dev = await device(ctx, { touchActivity: true, maxBodyBytes: options.maxBodyBytes })
    return { person: dev.person, deviceId: dev.deviceId, body: dev.body, channel: 'workbench' }
  }

  router.get(API.skillBundles + '/:sha256', async (ctx) => {
    const digest = ctx.params['sha256'] ?? ''
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new HttpError(400, 'invalid_digest')
    const parseRunAllowedSkills = (raw: string | null): string[] | null => {
      if (raw === null || raw.trim() === '') return null
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed) || !parsed.every((x): x is string => typeof x === 'string')) {
          throw new HttpError(403, 'skill_not_allowed', 'run skill allowlist is malformed')
        }
        return parsed
      } catch (err) {
        if (err instanceof HttpError) throw err
        throw new HttpError(403, 'skill_not_allowed', 'run skill allowlist is corrupted')
      }
    }
    const activeRunStatuses = ['leased', 'running', 'awaiting_approval', 'awaiting_takeover']
    const runnerIdHeader = ctx.req.headers[RUNNER_ID_HEADER]
    const runnerProofHeader = ctx.req.headers[RUNNER_PROOF_HEADER]
    const leaseTokenHeader = ctx.req.headers[RUNNER_LEASE_HEADER]
    const deviceIdHeader = ctx.req.headers[DEVICE_ID_HEADER]
    const deviceProofHeader = ctx.req.headers[DEVICE_PROOF_HEADER]
    const rawBearer = bearer(ctx.req)
    let person: User
    let files: Record<string, string> | undefined
    if (typeof runnerIdHeader === 'string' && runnerIdHeader !== '' && typeof runnerProofHeader === 'string' && runnerProofHeader !== '') {
      const runner = await authenticateRunnerRequest(ctx, '', { allowDisabled: true })
      if (typeof leaseTokenHeader !== 'string' || leaseTokenHeader === '') {
        throw new HttpError(401, 'unauthorized', 'lease token required for runner skill download')
      }
      const runRow = await db.get<{ user_id: string; allowed_skill_ids_json: string | null; status: string; lease_expires_at: number | null; cancelled: number }>(
        `SELECT user_id, allowed_skill_ids_json, status, lease_expires_at, cancelled
         FROM task_runs
         WHERE tenant_id = $1 AND runner_id = $2 AND lease_token = $3`,
        [store.tenantId, runner.id, leaseTokenHeader],
      )
      if (
        runRow === undefined
        || !activeRunStatuses.includes(runRow.status)
        || Number(runRow.cancelled) !== 0
        || runRow.lease_expires_at === null
        || Number(runRow.lease_expires_at) <= Date.now()
      ) {
        throw new HttpError(401, 'unauthorized', 'invalid or expired run lease')
      }
      const found = await store.user(runRow.user_id)
      if (found === undefined || found.status !== 'active') throw new HttpError(401, 'unauthorized')
      person = found
      files = await composer.skillBundleFor(person, digest, parseRunAllowedSkills(runRow.allowed_skill_ids_json))
    } else if (typeof deviceIdHeader === 'string' && deviceIdHeader !== '' && typeof deviceProofHeader === 'string' && deviceProofHeader !== '') {
      const dev = await device(ctx)
      person = dev.person
      files = await composer.skillBundleFor(person, digest)
    } else if (rawBearer !== undefined && rawBearer !== '') {
      const tokenHash = sha256(rawBearer)
      let runAuthRow = await db.get<{ user_id: string; allowed_skill_ids_json: string | null; status: string; lease_expires_at: number | null; cancelled: number }>(
        `SELECT user_id, allowed_skill_ids_json, status, lease_expires_at, cancelled
         FROM task_runs
         WHERE tenant_id = $1 AND gateway_key_hash = $2`,
        [store.tenantId, tokenHash],
      )
      if (runAuthRow === undefined && rawBearer.startsWith('sk-dsmatrix-')) {
        const keyRow = await db.get<{ user_id: string; run_id: string | null; allowed_skill_ids_json: string | null; status: string | null; lease_expires_at: number | null; cancelled: number | null; run_user_id: string | null }>(
          `SELECT k.user_id, k.run_id, r.allowed_skill_ids_json, r.status, r.lease_expires_at, r.cancelled, r.user_id AS run_user_id
           FROM proxy_keys k
           LEFT JOIN task_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
           WHERE k.tenant_id = $1 AND k.key_hash = $2`,
          [store.tenantId, tokenHash],
        )
        if (keyRow !== undefined && keyRow.run_id !== null && keyRow.status !== null && keyRow.run_user_id === keyRow.user_id) {
          runAuthRow = {
            user_id: keyRow.user_id,
            allowed_skill_ids_json: keyRow.allowed_skill_ids_json,
            status: keyRow.status,
            lease_expires_at: keyRow.lease_expires_at,
            cancelled: Number(keyRow.cancelled ?? 0),
          }
        }
      }
      if (runAuthRow === undefined) {
        throw new HttpError(401, 'unauthorized', 'invalid or expired run key')
      }
      if (
        !activeRunStatuses.includes(runAuthRow.status)
        || Number(runAuthRow.cancelled) !== 0
        || runAuthRow.lease_expires_at === null
        || Number(runAuthRow.lease_expires_at) <= Date.now()
      ) {
        throw new HttpError(401, 'unauthorized', 'invalid or expired run key')
      }
      const found = await store.user(runAuthRow.user_id)
      if (found === undefined || found.status !== 'active') throw new HttpError(401, 'unauthorized')
      person = found
      files = await composer.skillBundleFor(person, digest, parseRunAllowedSkills(runAuthRow.allowed_skill_ids_json))
    } else {
      throw new HttpError(401, 'unauthorized', 'authentication required for skill bundle download')
    }
    if (files === undefined) throw new HttpError(404, 'skill_bundle_not_found')
    ctx.res.setHeader('cache-control', 'private, max-age=31536000, immutable')
    await sendJsonCompressed(ctx.req, ctx.res, 200, { sha256: digest, files })
  })

  router.get(API.skills, async (ctx) => {
    const { person } = await authenticateSkillAccess(ctx)
    sendJson(ctx.res, 200, { skills: await market.skillsForClient(person.id, await profileSkillsForPerson(person)) } satisfies SkillListResponse)
  })

  router.put(API.skills + '/:id/subscription', async (ctx) => {
    const { person, deviceId, body: payload } = await device(ctx, { touchActivity: true })
    const body = payload as { installed?: unknown }
    if (typeof body.installed !== 'boolean') throw new HttpError(400, 'invalid_installed')
    const id = ctx.params['id'] ?? ''
    if (await market.subscribe(person.id, id, body.installed)) {
      await store.bumpRevision()
      await store.audit({ actorType: 'user', actorId: person.id, action: body.installed ? 'skill.installed' : 'skill.removed', target: id, detail: { device: deviceId } })
    }
    sendJson(ctx.res, 200, { skills: await market.skillsForClient(person.id, await profileSkillsForPerson(person)) } satisfies SkillListResponse)
  })

  router.get(API.skillSubmissions, async (ctx) => {
    const { person } = await authenticateSkillAccess(ctx)
    const list = await market.mySkillSubmissions(person.id)
    sendJson(ctx.res, 200, { submissions: list.map(clientSkillSubmission) } satisfies SkillSubmissionListResponse)
  })

  router.post(API.skillSubmissions, async (ctx) => {
    const { person, deviceId, body: payload, channel } = await authenticateSkillAccess(ctx, { parseBody: true, maxBodyBytes: 3_000_000 })
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'invalid_skill')
    const created = await market.submitSkill(person.id, payload as Record<string, unknown>)
    const fileKeys = Object.keys(created.files)
    const scriptCount = fileKeys.filter(isScriptPath).length
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'skill.submission.created',
      target: created.skillId,
      detail: { submissionId: created.id, title: created.title, device: deviceId, fileCount: fileKeys.length, scriptCount, channel },
    })
    sendJson(ctx.res, 201, { submission: clientSkillSubmission(created) })
  })

  router.delete(API.skillSubmissions + '/:id', async (ctx) => {
    const { person, deviceId, channel } = await authenticateSkillAccess(ctx)
    const id = ctx.params['id'] ?? ''
    const withdrawn = await market.withdrawSkillSubmission(id, person.id)
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'skill.submission.withdrawn',
      target: withdrawn.skillId,
      detail: { submissionId: withdrawn.id, title: withdrawn.title, device: deviceId, channel },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.mcp, async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    sendJson(ctx.res, 200, { mcps: await market.mcpsForClient(person.id, await profileMcpsForPerson(person)) } satisfies McpListResponse)
  })

  router.put(API.mcp + '/:id/subscription', async (ctx) => {
    const { person, deviceId, body: payload } = await device(ctx, { touchActivity: true })
    const body = payload as { installed?: unknown }
    if (typeof body.installed !== 'boolean') throw new HttpError(400, 'invalid_installed')
    const id = ctx.params['id'] ?? ''
    if (await market.subscribeMcp(person.id, id, body.installed)) {
      await store.bumpRevision()
      await store.audit({ actorType: 'user', actorId: person.id, action: body.installed ? 'mcp.installed' : 'mcp.removed', target: id, detail: { device: deviceId } })
    }
    sendJson(ctx.res, 200, { mcps: await market.mcpsForClient(person.id, await profileMcpsForPerson(person)) } satisfies McpListResponse)
  })

  router.get(API.plugins, async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    const tenant = await store.tenant()
    const [{ all: allMarketPlugins, hostedVersions }, profilePlugins] = await Promise.all([
      market.pluginCatalog(String(tenant.config_revision)),
      profilePluginsForPerson(person),
    ])
    const marketBlocked = allMarketPlugins.filter(item => item.status === 'blocked').map(item => item.name)
    const hasAnyHosted = allMarketPlugins.some(item => item.status === 'approved' && item.version?.source.type === 'hosted')
    const hostedRegistryUrl = hasAnyHosted ? market.registryUrl(person.id) : undefined
    const blocked = new Set<string>([...marketBlocked, ...profilePlugins.blocked])
    const marketByName = new Map(allMarketPlugins.map(item => [item.name, item]))
    const seen = new Set<string>()
    const assignedItems: CompanyPluginItem[] = []
    for (const entry of profilePlugins.assigned) {
      if (blocked.has(entry.name)) continue
      seen.add(entry.name)
      const meta = marketByName.get(entry.name)
      const approvedMeta = meta?.status === 'approved' ? meta : undefined
      const exactSpecVersion = entry.spec.startsWith(entry.name + '@') ? entry.spec.slice(entry.name.length + 1) : undefined
      const isGit = /^git\+/i.test(entry.spec)
      const isTarball = /^https?:\/\//i.test(entry.spec)
      const hostedAvailable = !isGit
        && !isTarball
        && exactSpecVersion !== undefined
        && approvedMeta?.version?.source.type === 'hosted'
        && hostedVersions.get(entry.name)?.has(exactSpecVersion) === true
      const sourceType: CompanyPluginItem['sourceType'] = isGit
        ? 'git'
        : hostedAvailable
          ? 'hosted'
          : 'npm'
      const registry = sourceType === 'hosted'
        ? hostedRegistryUrl
        : sourceType === 'npm' && !isTarball && approvedMeta?.version?.source.type === 'npm'
          ? approvedMeta.version.source.registry
          : undefined
      const version = exactSpecVersion ?? (
        isGit
          ? (entry.spec.split('#')[1]?.split('&')[0]?.slice(0, 7) ?? '')
          : isTarball
            ? ''
            : (approvedMeta?.version?.version ?? '')
      )
      const title = pickLocalizedText(approvedMeta?.title) ?? entry.name
      const description = pickLocalizedText(approvedMeta?.description)
      assignedItems.push({
        name: entry.name,
        title,
        ...description !== undefined && { description },
        version,
        spec: entry.spec,
        distribution: entry.policy,
        sourceProfiles: entry.sourceProfiles,
        sourceType,
        ...registry !== undefined && { registry },
        ...approvedMeta?.featured === true && { featured: true },
      })
    }
    const optionalItems: CompanyPluginItem[] = []
    for (const meta of allMarketPlugins) {
      if (meta.status !== 'approved' || meta.version === undefined || blocked.has(meta.name) || seen.has(meta.name)) continue
      const sourceType: CompanyPluginItem['sourceType'] = meta.version.source.type
      const registry = sourceType === 'hosted'
        ? hostedRegistryUrl
        : meta.version.source.type === 'npm'
          ? meta.version.source.registry
          : undefined
      const title = pickLocalizedText(meta.title) ?? meta.name
      const description = pickLocalizedText(meta.description)
      optionalItems.push({
        name: meta.name,
        title,
        ...description !== undefined && { description },
        version: meta.version.version,
        spec: marketPluginInstallSpec(meta.name, meta.version),
        distribution: 'optional',
        sourceType,
        ...registry !== undefined && { registry },
        ...meta.featured && { featured: true },
      })
    }
    optionalItems.sort((a, b) => Number(b.featured === true) - Number(a.featured === true) || a.name.localeCompare(b.name))
    sendJson(ctx.res, 200, { plugins: [...assignedItems, ...optionalItems] } satisfies PluginListResponse)
  })

  router.get(API.quotas, async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    if (config.gateway.kind !== 'direct') {
      sendJson(ctx.res, 200, { timeZone: metering.timeZone, quotas: [] } satisfies QuotaListResponse)
      return
    }
    const items = await metering.statusFor(person)
    sendJson(ctx.res, 200, {
      timeZone: metering.timeZone,
      quotas: items.map(({ quota, used, reset, spent }) => ({
        id: quota.id,
        targetType: quota.targetType,
        targetId: quota.targetId,
        scopeType: quota.scopeType,
        period: quota.period,
        metric: quota.metric,
        amount: quota.amount,
        used,
        resetAt: reset === null ? null : new Date(reset).toISOString(),
        spent,
        action: quota.action,
        fallbackModel: quota.fallbackModel,
      })),
    } satisfies QuotaListResponse)
  })

  let skillMetasCache: { revision: number; list: Promise<SkillMeta[]> } | undefined

  async function cachedSkills(): Promise<SkillMeta[]> {
    const revision = (await store.tenant()).config_revision
    const cached = skillMetasCache
    if (cached !== undefined && cached.revision === revision) return cached.list
    const list = market.skillMetas()
    skillMetasCache = { revision, list }
    list.catch(() => {
      if (skillMetasCache?.revision === revision && skillMetasCache.list === list) skillMetasCache = undefined
    })
    return list
  }

  async function officeCatalogPayload() {
    return {
      catalogVersion: OFFICE_SKILLS_CATALOG_VERSION,
      source: OFFICE_SKILLS_SOURCE,
      skills: officeCatalogEntries(await cachedSkills()),
    }
  }

  router.get('/admin/api/office-skills', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, await officeCatalogPayload())
  })

  async function seedOfficeSkills(actor: string): Promise<{ created: string[]; skipped: string[] }> {
    const result = await retryTransaction(db, async transaction => {
      await lockAuditChain(transaction, store.tenantId)
      const txMarket = createMarket(transaction, store.tenantId, config, fetchImpl, sealer)
      const existing = new Set((await transaction.all<{ id: string }>('SELECT id FROM market_skills WHERE tenant_id = $1', [store.tenantId])).map(item => item.id))
      const created: string[] = []
      const skipped: string[] = []
      for (const item of OFFICE_STARTER_SKILLS) {
        const inserted = !existing.has(item.id) && await txMarket.createSkill(item.id, { ...item }, actor)
        if (inserted) created.push(item.id)
        else skipped.push(item.id)
      }
      if (created.length > 0) {
        await store.bumpRevision(transaction)
        await appendAuditInTransaction(transaction, store.tenantId, { actorType: 'admin', actorId: actor, action: 'office-skills.seeded', detail: {
          catalogVersion: OFFICE_SKILLS_CATALOG_VERSION, created, skipped,
        } })
      }
      return { created, skipped }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return result
  }

  router.post('/admin/api/office-skills/seed', async (ctx) => {
    const me = await admin(ctx)
    const { created, skipped } = await seedOfficeSkills(me.id)
    sendJson(ctx.res, 200, { created, skipped, ...(await officeCatalogPayload()) })
  })

  async function presetCatalogPayload() {
    return {
      catalogVersion: PRESET_SKILLS_CATALOG_VERSION,
      sources: PRESET_SKILLS_SOURCES,
      skills: presetCatalogEntries(await cachedSkills()),
    }
  }

  router.get('/admin/api/preset-skills', async (ctx) => {
    await admin(ctx, false)
    await sendJsonCompressed(ctx.req, ctx.res, 200, await presetCatalogPayload())
  })

  router.get('/admin/api/preset-skills/:id', async (ctx) => {
    await admin(ctx, false)
    const found = PRESET_SKILLS_BY_ID.get(ctx.params['id'] ?? '')
    if (found === undefined) throw new HttpError(404, 'preset_skill_not_found')
    if (ctx.url.searchParams.get('preview') === '1') {
      const { files, ...meta } = found
      await sendJsonCompressed(ctx.req, ctx.res, 200, {
        ...meta,
        fileNames: Object.keys(files).sort(),
        files: { 'SKILL.md': files['SKILL.md'] ?? '' },
      })
      return
    }
    await sendJsonCompressed(ctx.req, ctx.res, 200, found)
  })

  router.post('/admin/api/preset-skills/seed', async (ctx) => {
    const me = await admin(ctx)
    const rawBody: unknown = await readJson(ctx.req)
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new HttpError(400, 'invalid_preset_ids', 'request body must be an object')
    }
    const input = rawBody as Record<string, unknown>
    const rawIds = input['ids']
    const maxSeedIds = Math.max(100, PRESET_SKILLS.length)
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > maxSeedIds) {
      throw new HttpError(400, 'invalid_preset_ids', 'ids must be a non-empty array of at most ' + String(maxSeedIds) + ' preset skill IDs')
    }
    const ids: string[] = []
    for (const raw of rawIds) {
      if (typeof raw !== 'string' || !PRESET_SKILLS_BY_ID.has(raw)) {
        throw new HttpError(400, 'unknown_preset_skill', 'unknown preset skill: ' + String(raw).slice(0, 64))
      }
      if (!ids.includes(raw)) ids.push(raw)
    }
    let distribution: SkillDistribution | undefined
    if (input['distribution'] !== undefined) {
      if (!(SKILL_DISTRIBUTIONS as readonly unknown[]).includes(input['distribution'])) {
        throw new HttpError(400, 'invalid_distribution')
      }
      distribution = input['distribution'] as SkillDistribution
    }
    const { created, skipped } = await retryTransaction(db, async (transaction) => {
      await lockAuditChain(transaction, store.tenantId)
      const txMarket = createMarket(transaction, store.tenantId, config, fetchImpl, sealer)
      const existing = new Set((await transaction.all<{ id: string }>('SELECT id FROM market_skills WHERE tenant_id = $1', [store.tenantId])).map(item => item.id))
      const createdIds: string[] = []
      const skippedIds: string[] = []
      for (const id of ids) {
        const item = PRESET_SKILLS_BY_ID.get(id)
        if (item === undefined) continue
        const inserted = !existing.has(id) && await txMarket.createSkill(id, {
          title: item.title,
          description: item.description,
          distribution: distribution ?? item.defaultDistribution,
          files: item.files,
        }, me.id)
        if (inserted) createdIds.push(id)
        else skippedIds.push(id)
      }
      if (createdIds.length > 0) {
        await store.bumpRevision(transaction)
        await appendAuditInTransaction(transaction, store.tenantId, {
          actorType: 'admin',
          actorId: me.id,
          action: 'preset-skills.seeded',
          detail: {
            catalogVersion: PRESET_SKILLS_CATALOG_VERSION,
            created: createdIds,
            skipped: skippedIds,
            ...distribution !== undefined && { distribution },
          },
        })
      }
      return { created: createdIds, skipped: skippedIds }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    await sendJsonCompressed(ctx.req, ctx.res, 200, { created, skipped, ...(await presetCatalogPayload()) })
  })

  router.get('/admin/api/skills', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, (await cachedSkills()).map(({ fileNames, filesSha256: _sha, ...item }) => ({ ...item, files: fileNames })))
  })

  router.post('/admin/api/skills/batch', async (ctx) => {
    const me = await admin(ctx)
    const input = await readJsonObject(ctx.req, 25_000_000)
    const batch = market.validateSkillBatch(input)
    const result = await retryTransaction(db, async (transaction) => {
      await lockAuditChain(transaction, store.tenantId)
      const outcome = await market.importSkillBatchInTx(transaction, batch.items, me.id)
      if (outcome.created.length > 0 || outcome.updated.length > 0) {
        await store.bumpRevision(transaction)
        await appendAuditInTransaction(transaction, store.tenantId, {
          actorType: 'admin',
          actorId: me.id,
          action: 'skill.batch_imported',
          detail: {
            created: outcome.created,
            updated: outcome.updated,
            skipped: outcome.skipped,
            onConflict: batch.onConflict,
            ...batch.defaultDistribution !== undefined && { distribution: batch.defaultDistribution },
          },
        })
      }
      return outcome
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    sendJson(ctx.res, 200, result)
  })

  router.get('/admin/api/skills/:id', async (ctx) => {
    await admin(ctx, false)
    const found = await market.skill(ctx.params['id'] ?? '')
    if (found === undefined) throw new HttpError(404, 'skill_not_found')
    sendJson(ctx.res, 200, { ...found, subscriberIds: await market.subscribers(found.id) })
  })

  router.put('/admin/api/skills/:id', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const input = await readJson(ctx.req, 3_000_000) as Record<string, unknown>
    if (input['createOnly'] === true && !await market.createSkill(id, input, me.id)) throw new HttpError(409, 'skill_id_taken')
    const result = input['createOnly'] === true
      ? { created: true, skill: await market.skill(id) }
      : await market.saveSkill(id, input, me.id)
    if (result.skill === undefined) throw new HttpError(404, 'skill_not_found')
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: result.created ? 'skill.created' : 'skill.updated', target: result.skill.id, detail: {
      version: result.skill.version, distribution: result.skill.distribution, files: Object.keys(result.skill.files).length,
    } })
    sendJson(ctx.res, 200, result.skill)
  })

  router.delete('/admin/api/skills/:id', async (ctx) => {
    const me = await admin(ctx)
    await market.deleteSkill(ctx.params['id'] ?? '')
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'skill.deleted', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/skill-submissions', async (ctx) => {
    await admin(ctx, false)
    const rawStatus = ctx.url.searchParams.get('status')
    const status: SkillSubmissionStatus | undefined = rawStatus !== null && (SKILL_SUBMISSION_STATUSES as readonly string[]).includes(rawStatus)
      ? rawStatus as SkillSubmissionStatus
      : undefined
    const items = await market.listSkillSubmissionSummaries(status)
    const userIds = new Set<string>()
    for (const item of items) {
      userIds.add(item.userId)
      if (item.reviewedBy !== null && item.reviewedBy !== 'bootstrap') userIds.add(item.reviewedBy)
    }
    const userNames = new Map<string, string>()
    if (userIds.size > 0) {
      const ids = [...userIds]
      const placeholders = ids.map((_, idx) => '$' + String(idx + 2)).join(', ')
      const rows = await db.all<{ id: string; name: string }>(
        `SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
        [store.tenantId, ...ids],
      )
      for (const row of rows) userNames.set(row.id, row.name)
    }
    sendJson(ctx.res, 200, items.map(item => ({
      ...item,
      userName: userNames.get(item.userId) ?? item.userId,
      reviewerName: item.reviewedBy === null ? null : (item.reviewedBy === 'bootstrap' ? 'bootstrap' : (userNames.get(item.reviewedBy) ?? item.reviewedBy)),
    })))
  })

  router.get('/admin/api/skill-submissions/:id', async (ctx) => {
    await admin(ctx, false)
    const id = ctx.params['id'] ?? ''
    const item = await market.skillSubmission(id)
    if (item === undefined) throw new HttpError(404, 'submission_not_found')
    const userIds = [item.userId]
    if (item.reviewedBy !== null && item.reviewedBy !== 'bootstrap' && item.reviewedBy !== item.userId) {
      userIds.push(item.reviewedBy)
    }
    const placeholders = userIds.map((_, idx) => '$' + String(idx + 2)).join(', ')
    const rows = await db.all<{ id: string; name: string }>(
      `SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
      [store.tenantId, ...userIds],
    )
    const userNames = new Map(rows.map(row => [row.id, row.name]))
    sendJson(ctx.res, 200, {
      ...item,
      userName: userNames.get(item.userId) ?? item.userId,
      reviewerName: item.reviewedBy === null ? null : (item.reviewedBy === 'bootstrap' ? 'bootstrap' : (userNames.get(item.reviewedBy) ?? item.reviewedBy)),
    })
  })

  router.post('/admin/api/skill-submissions/:id/approve', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const body = await readJsonObject(ctx.req)
    const rawDist = body['distribution']
    const distribution = typeof rawDist === 'string' && (SKILL_DISTRIBUTIONS as readonly string[]).includes(rawDist)
      ? rawDist as SkillDistribution
      : undefined
    const title = typeof body['title'] === 'string' ? body['title'] : undefined
    const description = typeof body['description'] === 'string' ? body['description'] : (body['description'] === null ? null : undefined)
    const reviewNote = typeof body['reviewNote'] === 'string' ? body['reviewNote'] : null
    const overwrite = body['overwrite'] === true
    const result = await market.approveSkillSubmission(id, me.id, {
      ...distribution !== undefined && { distribution },
      ...title !== undefined && { title },
      ...description !== undefined && { description },
      reviewNote,
      overwrite,
    })
    await store.bumpRevision()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'skill.submission.approved',
      target: result.skill.id,
      detail: { submissionId: result.submission.id, distribution: result.skill.distribution, submittedBy: result.submission.userId },
    })
    sendJson(ctx.res, 200, result)
  })

  router.post('/admin/api/skill-submissions/:id/reject', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const body = await readJsonObject(ctx.req)
    const rejected = await market.rejectSkillSubmission(id, me.id, body['reviewNote'])
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'skill.submission.rejected',
      target: rejected.skillId,
      detail: { submissionId: rejected.id, submittedBy: rejected.userId },
    })
    sendJson(ctx.res, 200, rejected)
  })

  router.get('/admin/api/mcps', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, (await market.mcps()).map(redactMcp))
  })

  router.get('/admin/api/mcps/:id', async (ctx) => {
    await admin(ctx, false)
    const found = await market.mcp(ctx.params['id'] ?? '')
    if (found === undefined) throw new HttpError(404, 'mcp_not_found')
    sendJson(ctx.res, 200, { ...redactMcp(found), subscriberIds: await market.mcpSubscribers(found.id) })
  })

  router.put('/admin/api/mcps/:id', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const input = await readJsonObject(ctx.req)
    const createOnly = input['createOnly'] === true
    const currentMcp = !createOnly ? await market.mcp(id) : undefined
    const rawConfig = input['config'] !== null && typeof input['config'] === 'object' && !Array.isArray(input['config'])
      ? input['config'] as Record<string, unknown>
      : undefined
    let effectiveProxy = currentMcp?.proxy ?? false
    if (typeof input['proxy'] === 'boolean') effectiveProxy = input['proxy']
    else if (rawConfig?.['transport'] === 'stdio') effectiveProxy = false
    if (currentMcp !== undefined) {
      restoreMaskedMcpSecrets(input['config'], currentMcp.config, false, {
        currentProxy: currentMcp.proxy,
        nextProxy: effectiveProxy,
      })
    }
    const effectiveIdentityHeaders = input['identityHeaders'] !== undefined
      ? validateIdentityHeaders(input['identityHeaders'])
      : (currentMcp?.identityHeaders ?? [])
    if (effectiveProxy && hasRequiredEmailIdentityHeader(effectiveIdentityHeaders)) {
      const services = await store.listServiceAccounts()
      for (const svc of services) {
        if (svc.status !== 'active') continue
        const profiles = await store.profilesFor(svc)
        const referenced = profiles.some(p => (p.spec.mcpLibrary?.includes(id) === true) || (p.spec.mcp?.some(m => m.name === id) === true))
        if (referenced) {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'MCP "' + id + '" is used by service account "' + svc.name + '" and cannot require user.email in identityHeaders.')
        }
      }
    }
    const result = await market.saveMcp(id, input, me.id, { createOnly })
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: result.created ? 'mcp.created' : 'mcp.updated', target: result.mcp.id, detail: {
      version: result.mcp.version, distribution: result.mcp.distribution, transport: result.mcp.config.transport, proxy: result.mcp.proxy,
    } })
    sendJson(ctx.res, 200, redactMcp(result.mcp))
  })

  router.delete('/admin/api/mcps/:id', async (ctx) => {
    const me = await admin(ctx)
    await market.deleteMcp(ctx.params['id'] ?? '')
    metering.invalidateCache()
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'mcp.deleted', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })
}
