import type { AppContext } from '../app-context.ts'
import { parseBoundedInt } from '../app-helpers.ts'
import { resolveComposeCapabilities } from '../compose.ts'
import { isEmergencyDlpBypassEnabled } from '../gateway-dlp.ts'
import { HttpError, readJsonObject, type Router, sendJson } from '../http.ts'
import { validateSecurityPolicyUpdate } from '../security-store.ts'
import { mergeProfiles, PROTOCOL_VERSION } from '@dsmatrix/protocol'
import { buildEffectiveDlpRules, BUILTIN_DLP_RULES, compileDeniedTools, compileDlpEngine, type DlpPolicyConfig, resolveEffectivePtcNodeApiLock, SECURITY_PROFILE_PRESETS, type TenantSecurityPolicyDoc, TOOL_CAPABILITY_CATALOG, TOOL_QUICK_TEMPLATES } from '@dsmatrix/security-policy'
import { randomBytes } from 'node:crypto'

export function registerSecurityRoutes(router: Router, app: AppContext): void {
  const { config, store, securityStore, composer } = app
  const { adminWithCaps, requireFullRead, requireSecurityWrite } = app.guards

  router.get('/admin/api/security/policy', async (ctx) => {
    await requireFullRead(ctx)
    const policy = await securityStore.getPolicy()
    sendJson(ctx.res, 200, {
      policy,
      builtinRules: BUILTIN_DLP_RULES.map(rule => ({
        id: rule.id,
        name: rule.name,
        confidence: rule.confidence,
        allowedActions: rule.allowedActions,
        defaultAction: rule.action,
      })),
      capabilities: TOOL_CAPABILITY_CATALOG,
      templates: TOOL_QUICK_TEMPLATES,
      profilePresets: SECURITY_PROFILE_PRESETS,
      gatewayKind: config.gateway.kind,
      emergencyBypass: isEmergencyDlpBypassEnabled(),
    })
  })

  router.put('/admin/api/security/policy', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req) as Partial<TenantSecurityPolicyDoc>
    const err = validateSecurityPolicyUpdate(body)
    if (err !== undefined) throw new HttpError(400, 'invalid_security_policy', err)
    const policy = await securityStore.updatePolicy(body, me.id)
    sendJson(ctx.res, 200, { policy })
  })

  router.post('/admin/api/security/rotate-hmac-key', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const result = await securityStore.rotateHmacKey(me.id)
    sendJson(ctx.res, 200, result)
  })

  router.get('/admin/api/security/dlp-stats', async (ctx) => {
    const { caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (!caps.canManageSecurity && !caps.canViewAudit) {
      throw new HttpError(403, 'security_or_audit_role_required', 'Security administrator or auditor permission is required.')
    }
    const days = parseBoundedInt(ctx.url.searchParams.get('days'), 7, 1, 90)
    const stats = await securityStore.dlpStats(days)
    sendJson(ctx.res, 200, stats)
  })

  router.post('/admin/api/security/dlp-test', async (ctx) => {
    await requireFullRead(ctx)
    const body = await readJsonObject(ctx.req) as { sample?: unknown; config?: unknown }
    if (typeof body.sample !== 'string') throw new HttpError(400, 'invalid_sample', 'sample must be a string')
    if (body.sample.length > 64_000) throw new HttpError(400, 'sample_too_large', 'sample exceeds 64KB limit')
    const current = await securityStore.getPolicy()
    const testConfig: DlpPolicyConfig = body.config !== null && typeof body.config === 'object' && !Array.isArray(body.config)
      ? { ...current.gatewayDlp, ...(body.config as Partial<DlpPolicyConfig>), enabled: true }
      : { ...current.gatewayDlp, enabled: true }
    const err = validateSecurityPolicyUpdate({ gatewayDlp: testConfig })
    if (err !== undefined) throw new HttpError(400, 'invalid_security_policy', err)
    // Read-only preview: never persist a new HMAC key to the database on behalf of read-only callers.
    const hmacKey = (await securityStore.peekHmacKey()) ?? randomBytes(32).toString('hex')
    const engine = compileDlpEngine(buildEffectiveDlpRules(testConfig))
    const result = engine.scanText(body.sample, {
      hmacKey,
      excludePublicExamples: testConfig.excludePublicExamples !== false,
    })
    sendJson(ctx.res, 200, {
      matches: result.matches.map(m => ({
        ruleId: m.ruleId,
        ruleName: m.ruleName,
        confidence: m.confidence,
        action: m.action,
        hmacFingerprint: m.hmacFingerprint,
        placeholder: m.placeholder,
      })),
      redactedText: result.redactedText,
      highestAction: result.highestAction,
      timedOut: result.timedOut,
    })
  })

  router.get('/admin/api/security/effective/:userId', async (ctx) => {
    await requireFullRead(ctx)
    const userId = ctx.params['userId'] ?? ''
    const person = await store.user(userId)
    if (person === undefined) throw new HttpError(404, 'user_not_found')
    const layers = await store.profilesFor(person)
    const allProfiles = await store.profiles()
    const profileNames = new Map(allProfiles.map(p => [p.id, p.name]))
    const merged = mergeProfiles(layers.map(layer => layer.spec))
    const effective = await securityStore.effectiveClientSecurity(person, merged.securityProfile)
    const gatewayDlp = await securityStore.effectiveGatewayDlp(person)
    const composed = await composer.compose(person, undefined, resolveComposeCapabilities(PROTOCOL_VERSION))
    const resolvedSecurity = composed.security ?? effective.security
    const managedMcps = (composed.mcp ?? []).map(server => server.name)
    const compiledTools = compileDeniedTools(composed.tools, managedMcps)
    const scheduleDeny = composed.schedule?.personalEnabled === false
      ? ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
      : []
    const ptcNodeApiLock = resolveEffectivePtcNodeApiLock({
      security: resolvedSecurity,
      deniedTools: [...compiledTools.exact, ...scheduleDeny],
      denyAllMcp: compiledTools.denyAllMcp,
    })
    sendJson(ctx.res, 200, {
      user: { id: person.id, name: person.name, email: person.email, departmentId: person.department_id },
      profiles: layers.map(l => ({ id: l.id, name: profileNames.get(l.id) ?? l.id, version: l.version, securityProfile: l.spec.securityProfile ?? null })),
      security: resolvedSecurity,
      tools: composed.tools ?? {},
      mcpPolicy: composed.mcpPolicy ?? { allowUserDefined: effective.mcpAllowUserDefined },
      gatewayDlp: { enabled: gatewayDlp.enabled, action: gatewayDlp.action },
      ptcNodeApiLock,
      sources: effective.sources,
    })
  })
}
