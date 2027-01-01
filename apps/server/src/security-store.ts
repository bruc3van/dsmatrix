import { randomBytes } from 'node:crypto'
import { DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION, validateDesiredState } from '@dsmatrix/protocol'
import {
  BUILTIN_DLP_RULES,
  buildEffectiveDlpRules,
  compileDlpEngine,
  DEFAULT_TENANT_SECURITY_POLICY,
  DLP_CONFIDENCES,
  mergeDesiredSecurityPolicies,
  SECURITY_PROFILE_PRESETS,
  strictestSecurityProfile,
  validateCustomDlpPattern,
  validateFileRulePathPattern,
  validateHostnameRulePattern,
  validateSafeRegexPattern,
  type CompiledDlpEngine,
  type CustomCommandRule,
  type DesiredSecurityPolicy,
  type DlpAction,
  type DlpPolicyConfig,
  type FileAccessRule,
  type RuleEffect,
  type SecurityProfileTier,
  type TenantSecurityOverride,
  type TenantSecurityPolicyDoc,
} from '@dsmatrix/security-policy'
import type { Sealer } from './crypto.ts'
import { retryTransaction, type Db } from './db.ts'
import { HttpError } from './http.ts'
import type { Store, User } from './store.ts'

interface SecurityPolicyRow {
  tenant_id: string
  gateway_dlp_enabled: number
  gateway_dlp_action: string
  gateway_dlp_config_json: string
  client_guardrails_json: string
  overrides_json: string
  dlp_hmac_key_sealed: string | null
  updated_at: number | string
  updated_by: string | null
}

export interface EffectiveGatewayDlp {
  enabled: boolean
  action: DlpAction
  config: DlpPolicyConfig
  engine: CompiledDlpEngine
  hmacKey: string
}

export interface EffectiveClientSecurity {
  security: DesiredSecurityPolicy
  mcpAllowUserDefined: boolean
  sources: Array<{ field: string; layer: string; value: string }>
}

export interface DlpStatsRuleItem {
  ruleId: string
  hitCount: number
  affectedUserCount: number
  byAction: {
    detected: number
    redacted: number
    blocked: number
  }
}

export interface DlpStatsResponse {
  days: number
  since: string
  totalHits: number
  rules: DlpStatsRuleItem[]
}

export interface SecurityStore {
  getPolicy(): Promise<TenantSecurityPolicyDoc>
  updatePolicy(next: Partial<TenantSecurityPolicyDoc>, actorId: string): Promise<TenantSecurityPolicyDoc>
  rotateHmacKey(actorId: string): Promise<{ rotatedAt: number }>
  effectiveGatewayDlp(person: User): Promise<EffectiveGatewayDlp>
  effectiveClientSecurity(person: User, profileTier?: SecurityProfileTier): Promise<EffectiveClientSecurity>
  ensureHmacKey(): Promise<string>
  peekHmacKey(): Promise<string | undefined>
  shouldEmitObservedAudit(deviceId: string, ruleId: string, fingerprint: string, now?: number): boolean
  dlpStats(days?: number): Promise<DlpStatsResponse>
}

const OBSERVE_DEDUP_WINDOW_MS = 60_000
const MAX_OBSERVE_DEDUP_KEYS = 20_000

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  try {
    const parsed = JSON.parse(raw) as T
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function normalizeDlpAction(raw: unknown, fallback: DlpAction = 'audit'): DlpAction {
  return raw === 'audit' || raw === 'redact' || raw === 'block' ? raw : fallback
}

function parseStoredOverrides(rawJson: string): {
  overrides: TenantSecurityOverride[]
  mcpAllowUserDefined: boolean
  profiles?: Partial<Record<SecurityProfileTier, Partial<DesiredSecurityPolicy>>>
  hmacKeyRotatedAt?: number | null
} {
  const parsed = safeParseJson<Record<string, unknown>>(rawJson, {})
  const rawOverrides = Array.isArray(parsed['overrides']) ? parsed['overrides'] : []
  const overrides: TenantSecurityOverride[] = []
  for (const item of rawOverrides) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const targetType = rec['targetType'] === 'department' || rec['targetType'] === 'user' ? rec['targetType'] : undefined
    const targetId = typeof rec['targetId'] === 'string' && rec['targetId'].trim() !== '' ? rec['targetId'].trim() : undefined
    if (targetType === undefined || targetId === undefined) continue
    overrides.push({
      id: typeof rec['id'] === 'string' && rec['id'].trim() !== '' ? rec['id'].trim() : `${targetType}:${targetId}`,
      targetType,
      targetId,
      ...(typeof rec['gatewayDlpEnabled'] === 'boolean' ? { gatewayDlpEnabled: rec['gatewayDlpEnabled'] } : {}),
      ...(rec['gatewayDlpAction'] === 'audit' || rec['gatewayDlpAction'] === 'redact' || rec['gatewayDlpAction'] === 'block'
        ? { gatewayDlpAction: rec['gatewayDlpAction'] }
        : {}),
      ...(rec['securityProfile'] === 'relaxed' || rec['securityProfile'] === 'standard' || rec['securityProfile'] === 'strict'
        ? { securityProfile: rec['securityProfile'] }
        : {}),
      ...(rec['clientGuardrails'] !== null && typeof rec['clientGuardrails'] === 'object' && !Array.isArray(rec['clientGuardrails'])
        ? { clientGuardrails: rec['clientGuardrails'] as Partial<DesiredSecurityPolicy> }
        : {}),
    })
  }
  const mcpAllowUserDefined = typeof parsed['mcpAllowUserDefined'] === 'boolean' ? parsed['mcpAllowUserDefined'] : true
  const profiles = parsed['profiles'] !== null && typeof parsed['profiles'] === 'object' && !Array.isArray(parsed['profiles'])
    ? parsed['profiles'] as Partial<Record<SecurityProfileTier, Partial<DesiredSecurityPolicy>>>
    : undefined
  const hmacKeyRotatedAt = typeof parsed['hmacKeyRotatedAt'] === 'number' ? parsed['hmacKeyRotatedAt'] : null
  return { overrides, mcpAllowUserDefined, ...(profiles !== undefined ? { profiles } : {}), hmacKeyRotatedAt }
}

function mergeRulesById<T extends { id: string }>(
  primary: readonly T[] | undefined,
  secondary: readonly T[] | undefined,
): T[] | undefined {
  if (primary === undefined && secondary === undefined) return undefined
  const out: T[] = []
  const seen = new Set<string>()
  for (const list of [primary, secondary]) {
    for (const item of list ?? []) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      out.push(structuredClone(item))
    }
  }
  return out
}

function mergeUniqueStrings(
  primary: readonly string[] | undefined,
  secondary: readonly string[] | undefined,
): string[] {
  const out: string[] = []
  for (const list of [primary, secondary]) {
    for (const item of list ?? []) {
      if (!out.includes(item)) out.push(item)
    }
  }
  return out
}

function mergeClientGuardrailsUpdate(
  current: DesiredSecurityPolicy,
  nextCg: Partial<DesiredSecurityPolicy>,
  targetPreset: DesiredSecurityPolicy,
  profileChanged: boolean,
): DesiredSecurityPolicy {
  const targetTier = nextCg.profile ?? current.profile ?? targetPreset.profile ?? 'standard'
  const defaultEgress = DEFAULT_TENANT_SECURITY_POLICY.clientGuardrails.network?.egress ?? {}
  const currentEgress = current.network?.egress
  const nextEgress = nextCg.network?.egress

  const mergedPresetFileRules = mergeRulesById(current.files?.rules, targetPreset.files?.rules)
  const filesBase = profileChanged
    ? {
        ...(current.files?.boundary !== undefined ? { boundary: structuredClone(current.files.boundary) } : {}),
        ...(targetPreset.files !== undefined ? structuredClone(targetPreset.files) : {}),
        ...(mergedPresetFileRules !== undefined ? { rules: mergedPresetFileRules } : {}),
      }
    : (current.files !== undefined ? structuredClone(current.files) : {})
  const mergedFiles = {
    ...filesBase,
    ...(nextCg.files !== undefined ? structuredClone(nextCg.files) : {}),
  }

  const baseOptionalHardening = profileChanged
    ? {
        wsl: false,
        osascript: false,
        ...(targetPreset.commands?.optionalHardening !== undefined ? structuredClone(targetPreset.commands.optionalHardening) : {}),
      }
    : {
        wsl: false,
        osascript: false,
        ...(current.commands?.optionalHardening !== undefined ? structuredClone(current.commands.optionalHardening) : {}),
      }
  const mergedPresetCmdRules = mergeRulesById(current.commands?.customRules, targetPreset.commands?.customRules)
  const commandsBase = profileChanged
    ? {
        ...(targetPreset.commands !== undefined ? structuredClone(targetPreset.commands) : {}),
        ...(mergedPresetCmdRules !== undefined ? { customRules: mergedPresetCmdRules } : {}),
      }
    : (current.commands !== undefined ? structuredClone(current.commands) : {})
  const categoriesBase = profileChanged
    ? (targetPreset.commands?.categories !== undefined ? structuredClone(targetPreset.commands.categories) : {})
    : (current.commands?.categories !== undefined ? structuredClone(current.commands.categories) : {})
  const mergedCommands = {
    ...commandsBase,
    ...(nextCg.commands !== undefined ? structuredClone(nextCg.commands) : {}),
    categories: {
      ...categoriesBase,
      ...(nextCg.commands?.categories !== undefined ? structuredClone(nextCg.commands.categories) : {}),
    },
    optionalHardening: {
      ...baseOptionalHardening,
      ...(nextCg.commands?.optionalHardening !== undefined ? structuredClone(nextCg.commands.optionalHardening) : {}),
    },
  }

  const presetEgress = targetPreset.network?.egress
  const preservedEgressCustom = {
    allowDomains: structuredClone(currentEgress?.allowDomains ?? defaultEgress.allowDomains ?? []),
    denyDomains: structuredClone(currentEgress?.denyDomains ?? defaultEgress.denyDomains ?? []),
    intranetSuffixes: structuredClone(currentEgress?.intranetSuffixes ?? defaultEgress.intranetSuffixes ?? []),
    allowedCidrs: structuredClone(currentEgress?.allowedCidrs ?? defaultEgress.allowedCidrs ?? []),
    hostnameAllowlist: structuredClone(currentEgress?.hostnameAllowlist ?? defaultEgress.hostnameAllowlist ?? []),
  }
  const egressBase = profileChanged
    ? {
        ...(presetEgress !== undefined ? structuredClone(presetEgress) : {}),
        allowDomains: mergeUniqueStrings(preservedEgressCustom.allowDomains, presetEgress?.allowDomains),
        denyDomains: mergeUniqueStrings(preservedEgressCustom.denyDomains, presetEgress?.denyDomains),
        intranetSuffixes: mergeUniqueStrings(preservedEgressCustom.intranetSuffixes, presetEgress?.intranetSuffixes),
        allowedCidrs: mergeUniqueStrings(preservedEgressCustom.allowedCidrs, presetEgress?.allowedCidrs),
        hostnameAllowlist: mergeUniqueStrings(preservedEgressCustom.hostnameAllowlist, presetEgress?.hostnameAllowlist),
      }
    : {
        ...preservedEgressCustom,
        ...(currentEgress !== undefined ? structuredClone(currentEgress) : {}),
      }
  const mergedNetwork = {
    ...(profileChanged
      ? (targetPreset.network !== undefined ? structuredClone(targetPreset.network) : {})
      : (current.network !== undefined ? structuredClone(current.network) : {})),
    ...(nextCg.network !== undefined ? structuredClone(nextCg.network) : {}),
    egress: {
      ...egressBase,
      ...(nextEgress !== undefined ? structuredClone(nextEgress) : {}),
    },
  }

  const dlpBase = profileChanged
    ? {
        ...(targetPreset.dlp !== undefined ? structuredClone(targetPreset.dlp) : {}),
        ignorePatterns: mergeUniqueStrings(current.dlp?.ignorePatterns, targetPreset.dlp?.ignorePatterns),
      }
    : {
        ignorePatterns: structuredClone(current.dlp?.ignorePatterns ?? []),
        ...(current.dlp !== undefined ? structuredClone(current.dlp) : {}),
      }
  const mergedDlp = {
    ...dlpBase,
    ...(nextCg.dlp !== undefined ? structuredClone(nextCg.dlp) : {}),
  }

  const nextDisallowDanger = nextCg.disallowDangerFullAccess !== undefined
    ? nextCg.disallowDangerFullAccess
    : (profileChanged ? targetPreset.disallowDangerFullAccess : current.disallowDangerFullAccess)
  const nextDisablePtc = nextCg.disablePtcNodeApi !== undefined
    ? nextCg.disablePtcNodeApi
    : (profileChanged ? targetPreset.disablePtcNodeApi : current.disablePtcNodeApi)

  return {
    locked: nextCg.locked ?? current.locked ?? false,
    profile: targetTier,
    ...(nextDisallowDanger !== undefined ? { disallowDangerFullAccess: nextDisallowDanger } : {}),
    ...(nextDisablePtc !== undefined ? { disablePtcNodeApi: nextDisablePtc } : {}),
    files: mergedFiles,
    commands: mergedCommands,
    network: mergedNetwork,
    dlp: mergedDlp,
    ...(nextCg.gatewayDlpSummary !== undefined
      ? { gatewayDlpSummary: structuredClone(nextCg.gatewayDlpSummary) }
      : current.gatewayDlpSummary !== undefined
        ? { gatewayDlpSummary: structuredClone(current.gatewayDlpSummary) }
        : {}),
  }
}

function rowToDoc(row: SecurityPolicyRow | undefined): TenantSecurityPolicyDoc {
  if (row === undefined) {
    return structuredClone(DEFAULT_TENANT_SECURITY_POLICY)
  }
  const gwConfig = safeParseJson<Partial<DlpPolicyConfig>>(row.gateway_dlp_config_json, {})
  const rawGuardrails = safeParseJson<DesiredSecurityPolicy>(row.client_guardrails_json, structuredClone(DEFAULT_TENANT_SECURITY_POLICY.clientGuardrails))
  const meta = parseStoredOverrides(row.overrides_json)
  const storedTier: SecurityProfileTier = typeof rawGuardrails.profile === 'string' && VALID_SECURITY_TIERS.has(rawGuardrails.profile)
    ? rawGuardrails.profile as SecurityProfileTier
    : 'standard'
  const normalizedGuardrails: DesiredSecurityPolicy = {
    ...rawGuardrails,
    profile: storedTier,
  }
  const storedPreset = meta.profiles?.[storedTier] !== undefined
    ? mergeDesiredSecurityPolicies(SECURITY_PROFILE_PRESETS[storedTier], meta.profiles[storedTier])
    : SECURITY_PROFILE_PRESETS[storedTier]
  const clientGuardrails = applyGuardrailsPresetDefaults(normalizedGuardrails, storedPreset)
  return {
    gatewayDlp: {
      ...structuredClone(DEFAULT_TENANT_SECURITY_POLICY.gatewayDlp),
      ...gwConfig,
      enabled: Number(row.gateway_dlp_enabled) !== 0,
      action: normalizeDlpAction(row.gateway_dlp_action, 'audit'),
    },
    clientGuardrails: {
      ...structuredClone(DEFAULT_TENANT_SECURITY_POLICY.clientGuardrails),
      ...clientGuardrails,
    },
    mcpAllowUserDefined: meta.mcpAllowUserDefined,
    overrides: meta.overrides,
    ...(meta.profiles !== undefined ? { profiles: meta.profiles } : {}),
    hmacKeyRotatedAt: meta.hmacKeyRotatedAt ?? null,
    updatedAt: Number(row.updated_at),
    updatedBy: row.updated_by,
  }
}

const SECURITY_TIER_RANK: Record<SecurityProfileTier, number> = {
  relaxed: 1,
  standard: 2,
  strict: 3,
}

const RULE_EFFECT_RANK: Record<RuleEffect, number> = {
  allow: 1,
  prompt: 2,
  deny: 3,
}

const MAX_PROTOCOL_FILE_RULES = 200
const MAX_PROTOCOL_CUSTOM_COMMAND_RULES = 100
const MAX_PROTOCOL_STRING_LIST = 1000
const MAX_PROTOCOL_DLP_IGNORE_PATTERNS = 100

function dedupeAndBoundRules<T extends { id: string; effect: RuleEffect }>(
  rules: readonly T[],
  limit: number,
): T[] {
  const byId = new Map<string, T>()
  for (const rule of rules) {
    const existing = byId.get(rule.id)
    if (existing === undefined || RULE_EFFECT_RANK[rule.effect] > RULE_EFFECT_RANK[existing.effect]) {
      byId.set(rule.id, rule)
    }
  }
  const unique = [...byId.values()]
  if (unique.length <= limit) return unique
  // Keep stricter rules first so bounding to protocol limits never drops deny rules in favor of allow rules.
  return unique
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => RULE_EFFECT_RANK[b.rule.effect] - RULE_EFFECT_RANK[a.rule.effect] || a.index - b.index)
    .slice(0, limit)
    .map(item => item.rule)
}

function dedupeAndBoundStrings(values: readonly string[], limit: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= limit) break
  }
  return out
}

function boundDesiredSecurityPolicy(policy: DesiredSecurityPolicy): DesiredSecurityPolicy {
  const out: DesiredSecurityPolicy = structuredClone(policy)
  if (out.files?.rules !== undefined) {
    out.files.rules = dedupeAndBoundRules<FileAccessRule>(out.files.rules, MAX_PROTOCOL_FILE_RULES)
  }
  if (out.files?.boundary?.roots !== undefined) {
    out.files.boundary.roots = dedupeAndBoundStrings(out.files.boundary.roots, MAX_PROTOCOL_STRING_LIST)
  }
  if (out.commands?.customRules !== undefined) {
    out.commands.customRules = dedupeAndBoundRules<CustomCommandRule>(out.commands.customRules, MAX_PROTOCOL_CUSTOM_COMMAND_RULES)
  }
  if (out.network?.egress !== undefined) {
    const egress = out.network.egress
    if (egress.allowDomains !== undefined) egress.allowDomains = dedupeAndBoundStrings(egress.allowDomains, MAX_PROTOCOL_STRING_LIST)
    if (egress.denyDomains !== undefined) egress.denyDomains = dedupeAndBoundStrings(egress.denyDomains, MAX_PROTOCOL_STRING_LIST)
    if (egress.intranetSuffixes !== undefined) egress.intranetSuffixes = dedupeAndBoundStrings(egress.intranetSuffixes, MAX_PROTOCOL_STRING_LIST)
    if (egress.allowedCidrs !== undefined) egress.allowedCidrs = dedupeAndBoundStrings(egress.allowedCidrs, MAX_PROTOCOL_STRING_LIST)
    if (egress.hostnameAllowlist !== undefined) egress.hostnameAllowlist = dedupeAndBoundStrings(egress.hostnameAllowlist, MAX_PROTOCOL_STRING_LIST)
  }
  if (out.dlp?.ignorePatterns !== undefined) {
    out.dlp.ignorePatterns = dedupeAndBoundStrings(out.dlp.ignorePatterns, MAX_PROTOCOL_DLP_IGNORE_PATTERNS)
  }
  return out
}

const VALID_SECURITY_TIERS = new Set<string>(['relaxed', 'standard', 'strict'])
const VALID_DLP_ACTIONS = new Set<string>(['audit', 'redact', 'block'])

function applyGuardrailsPresetDefaults(
  explicit: DesiredSecurityPolicy,
  preset: DesiredSecurityPolicy,
): DesiredSecurityPolicy {
  const out: DesiredSecurityPolicy = structuredClone(explicit)
  if (out.locked === undefined && preset.locked !== undefined) out.locked = preset.locked
  if (out.profile === undefined && preset.profile !== undefined) out.profile = preset.profile
  if (out.disallowDangerFullAccess === undefined && preset.disallowDangerFullAccess !== undefined) {
    out.disallowDangerFullAccess = preset.disallowDangerFullAccess
  }
  if (out.disablePtcNodeApi === undefined && preset.disablePtcNodeApi !== undefined) {
    out.disablePtcNodeApi = preset.disablePtcNodeApi
  }
  if (preset.files !== undefined) {
    out.files = {
      ...structuredClone(preset.files),
      ...(out.files ?? {}),
    }
  }
  if (preset.commands !== undefined) {
    out.commands = {
      ...structuredClone(preset.commands),
      ...(out.commands ?? {}),
      categories: {
        ...(preset.commands.categories ?? {}),
        ...(out.commands?.categories ?? {}),
      },
      ...(preset.commands.optionalHardening !== undefined || out.commands?.optionalHardening !== undefined
        ? {
            optionalHardening: {
              ...(preset.commands.optionalHardening ?? {}),
              ...(out.commands?.optionalHardening ?? {}),
            },
          }
        : {}),
    }
  }
  if (preset.network !== undefined) {
    out.network = {
      ...structuredClone(preset.network),
      ...(out.network ?? {}),
      ...(preset.network.egress !== undefined || out.network?.egress !== undefined
        ? {
            egress: {
              ...(preset.network.egress ?? {}),
              ...(out.network?.egress ?? {}),
            },
          }
        : {}),
    }
  }
  if (preset.dlp !== undefined) {
    out.dlp = {
      ...structuredClone(preset.dlp),
      ...(out.dlp ?? {}),
    }
  }
  return out
}

function validateIgnorePatternList(patterns: unknown, label: string): string | undefined {
  if (patterns === undefined) return undefined
  if (!Array.isArray(patterns) || patterns.length > 100) {
    return `${label} 必须是数组且不超过 100 条`
  }
  for (const pat of patterns) {
    if (typeof pat !== 'string' || pat.length > 512) {
      return `${label} 每项须为不超过 512 字符的字符串`
    }
    if (pat.trim() !== '') {
      const checked = validateSafeRegexPattern(pat, { flags: 'u' })
      if (!checked.ok) {
        return `${label} 含不安全或无效正则（${pat}）：${checked.reason ?? 'invalid regex'}`
      }
    }
  }
  return undefined
}

function validateClientGuardrailsShape(value: unknown, label: string): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `${label} 必须是 JSON 对象`
  }
  const probe = validateDesiredState({
    schema: DESIRED_STATE_SCHEMA,
    version: DESIRED_STATE_VERSION,
    revision: 1,
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
    organization: { id: 'validate', name: 'validate' },
    security: value,
  })
  if (!probe.ok) {
    return `${label} 校验失败：${probe.path} ${probe.reason}`
  }
  const rec = value as DesiredSecurityPolicy
  if (rec.files?.rules !== undefined) {
    const seenFileRuleIds = new Set<string>()
    for (const rule of rec.files.rules) {
      if (seenFileRuleIds.has(rule.id)) {
        return `${label}.files.rules 存在重复规则 ID：${rule.id}`
      }
      seenFileRuleIds.add(rule.id)
      const pathCheck = validateFileRulePathPattern(rule.pathPattern)
      if (!pathCheck.ok) {
        return `${label}.files.rules 规则「${rule.id}」校验失败：${pathCheck.reason ?? 'invalid pathPattern'}`
      }
    }
  }
  if (rec.network?.egress !== undefined) {
    for (const [listName, list] of [
      ['allowDomains', rec.network.egress.allowDomains],
      ['denyDomains', rec.network.egress.denyDomains],
      ['hostnameAllowlist', rec.network.egress.hostnameAllowlist],
    ] as const) {
      for (const domain of list ?? []) {
        const domainCheck = validateHostnameRulePattern(domain)
        if (!domainCheck.ok) {
          return `${label}.network.egress.${listName} 校验失败：${domainCheck.reason ?? 'invalid domain'}`
        }
      }
    }
  }
  if (rec.commands?.customRules !== undefined) {
    for (const rule of rec.commands.customRules) {
      if (typeof rule.pattern === 'string' && rule.pattern.trim() !== '') {
        const checked = validateSafeRegexPattern(rule.pattern, { flags: 'iu' })
        if (!checked.ok) {
          return `${label}.commands.customRules 规则「${rule.id}」正则校验失败：${checked.reason ?? 'invalid regex'}`
        }
      }
    }
  }
  const dlpIgnoreErr = validateIgnorePatternList(rec.dlp?.ignorePatterns, `${label}.dlp.ignorePatterns`)
  if (dlpIgnoreErr !== undefined) return dlpIgnoreErr
  return undefined
}

export function validateSecurityPolicyUpdate(input: Partial<TenantSecurityPolicyDoc>): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return '安全策略请求体必须是对象'
  }
  if (input.mcpAllowUserDefined !== undefined && typeof input.mcpAllowUserDefined !== 'boolean') {
    return 'mcpAllowUserDefined 必须是布尔值'
  }
  if (input.gatewayDlp !== undefined) {
    const gw: Partial<DlpPolicyConfig> = input.gatewayDlp
    if (gw === null || typeof gw !== 'object' || Array.isArray(gw)) {
      return 'gatewayDlp 必须是对象'
    }
    if (gw.enabled !== undefined && typeof gw.enabled !== 'boolean') return 'gatewayDlp.enabled 必须是布尔值'
    if (gw.observeResponses !== undefined && typeof gw.observeResponses !== 'boolean') return 'gatewayDlp.observeResponses 必须是布尔值'
    if (gw.blockHistoricalMessages !== undefined && typeof gw.blockHistoricalMessages !== 'boolean') return 'gatewayDlp.blockHistoricalMessages 必须是布尔值'
    if (gw.excludePublicExamples !== undefined && typeof gw.excludePublicExamples !== 'boolean') return 'gatewayDlp.excludePublicExamples 必须是布尔值'
    if (gw.action !== undefined && (typeof gw.action !== 'string' || !VALID_DLP_ACTIONS.has(gw.action))) {
      return `gatewayDlp.action 无效：${String(gw.action)}`
    }
    if (gw.ruleOverrides !== undefined) {
      const ov = gw.ruleOverrides
      if (ov === null || typeof ov !== 'object' || Array.isArray(ov)) {
        return 'gatewayDlp.ruleOverrides 必须是对象'
      }
      const builtinById = new Map(BUILTIN_DLP_RULES.map(r => [r.id, r]))
      for (const [ruleId, ruleCfg] of Object.entries(ov)) {
        const builtinRule = builtinById.get(ruleId)
        if (builtinRule === undefined) {
          return `未知的内置 DLP 规则 ID：${ruleId}`
        }
        if (ruleCfg === null || typeof ruleCfg !== 'object' || Array.isArray(ruleCfg)) {
          return `gatewayDlp.ruleOverrides.${ruleId} 必须是对象`
        }
        if (ruleCfg.enabled !== undefined && typeof ruleCfg.enabled !== 'boolean') {
          return `gatewayDlp.ruleOverrides.${ruleId}.enabled 必须是布尔值`
        }
        if (ruleCfg.action !== undefined) {
          if (typeof ruleCfg.action !== 'string' || !VALID_DLP_ACTIONS.has(ruleCfg.action)) {
            return `gatewayDlp.ruleOverrides.${ruleId}.action 无效`
          }
          if (!builtinRule.allowedActions.includes(ruleCfg.action as DlpAction)) {
            return `内置规则「${ruleId}」不允许设置处置动作：${ruleCfg.action}`
          }
        }
        const ovIgnoreErr = validateIgnorePatternList(ruleCfg.ignorePatterns, `gatewayDlp.ruleOverrides.${ruleId}.ignorePatterns`)
        if (ovIgnoreErr !== undefined) return ovIgnoreErr
      }
    }
    const gwIgnoreErr = validateIgnorePatternList(gw.ignorePatterns, 'gatewayDlp.ignorePatterns')
    if (gwIgnoreErr !== undefined) return gwIgnoreErr
  }
  const customRules = input.gatewayDlp?.customRules
  if (customRules !== undefined) {
    if (!Array.isArray(customRules) || customRules.length > 100) {
      return '自定义 DLP 规则数量不能超过 100 条'
    }
    const validConfidences = new Set<string>(DLP_CONFIDENCES)
    const builtinIds = new Set(BUILTIN_DLP_RULES.map(r => r.id))
    const seenIds = new Set<string>()
    for (let i = 0; i < customRules.length; i += 1) {
      const rule: unknown = customRules[i]
      if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
        return `gatewayDlp.customRules[${String(i)}] 必须是对象`
      }
      const rec = rule as Record<string, unknown>
      if (typeof rec['id'] !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/u.test(rec['id'])) {
        return `无效的自定义规则 ID：${String(rec['id'])}`
      }
      const ruleId = rec['id']
      if (builtinIds.has(ruleId)) {
        return `自定义规则 ID 不能与内置规则 ID 冲突：${ruleId}`
      }
      if (seenIds.has(ruleId)) {
        return `重复的自定义规则 ID：${ruleId}`
      }
      seenIds.add(ruleId)
      if (rec['name'] !== undefined && (typeof rec['name'] !== 'string' || rec['name'].length > 120)) {
        return `规则「${ruleId}」的名称必须是长度不超过 120 的字符串`
      }
      if (typeof rec['enabled'] !== 'boolean') {
        return `规则「${ruleId}」的 enabled 必须是布尔值`
      }
      if (typeof rec['pattern'] !== 'string' || rec['pattern'].trim() === '') {
        return `规则「${ruleId}」的 pattern 必须是非空字符串`
      }
      if (typeof rec['action'] !== 'string' || !VALID_DLP_ACTIONS.has(rec['action'])) {
        return `规则「${ruleId}」的 action 无效：${String(rec['action'])}`
      }
      if (rec['confidence'] !== undefined && (typeof rec['confidence'] !== 'string' || !validConfidences.has(rec['confidence']))) {
        return `规则「${ruleId}」的 confidence 无效`
      }
      if (rec['secretGroup'] !== undefined && (typeof rec['secretGroup'] !== 'number' || !Number.isInteger(rec['secretGroup']) || rec['secretGroup'] < 0 || rec['secretGroup'] > 32)) {
        return `规则「${ruleId}」的 secretGroup 必须是 0–32 的整数`
      }
      if (rec['minLength'] !== undefined && (typeof rec['minLength'] !== 'number' || !Number.isInteger(rec['minLength']) || rec['minLength'] < 1 || rec['minLength'] > 1024)) {
        return `规则「${ruleId}」的 minLength 必须是 1–1024 的整数`
      }
      if (rec['minEntropy'] !== undefined && (typeof rec['minEntropy'] !== 'number' || !Number.isFinite(rec['minEntropy']) || rec['minEntropy'] < 0 || rec['minEntropy'] > 8)) {
        return `规则「${ruleId}」的 minEntropy 必须是 0–8 的有效数值`
      }
      const action = rec['action'] as DlpAction
      const checked = validateCustomDlpPattern(rec['pattern'], action)
      if (!checked.ok) {
        const displayName = typeof rec['name'] === 'string' && rec['name'].trim() !== '' ? rec['name'] : ruleId
        return `规则「${displayName}」校验失败：${checked.reason ?? 'invalid pattern'}`
      }
      const ruleIgnoreErr = validateIgnorePatternList(rec['ignorePatterns'], `gatewayDlp.customRules.${ruleId}.ignorePatterns`)
      if (ruleIgnoreErr !== undefined) return ruleIgnoreErr
    }
  }
  if (input.clientGuardrails !== undefined) {
    const err = validateClientGuardrailsShape(input.clientGuardrails, 'clientGuardrails')
    if (err !== undefined) return err
  }
  if (input.profiles !== undefined) {
    if (input.profiles === null || typeof input.profiles !== 'object' || Array.isArray(input.profiles)) {
      return 'profiles 必须是对象'
    }
    for (const [tier, spec] of Object.entries(input.profiles as Record<string, unknown>)) {
      if (!VALID_SECURITY_TIERS.has(tier)) {
        return `无效的安全档位名称：${tier}`
      }
      if (spec !== undefined) {
        const err = validateClientGuardrailsShape(spec, `profiles.${tier}`)
        if (err !== undefined) return err
      }
    }
  }
  if (input.overrides !== undefined) {
    if (!Array.isArray(input.overrides) || input.overrides.length > 200) {
      return 'overrides 必须是数组且不超过 200 条'
    }
    for (let i = 0; i < input.overrides.length; i += 1) {
      const ov = input.overrides[i]
      if (ov === undefined || ov === null || typeof ov !== 'object' || Array.isArray(ov)) {
        return `overrides[${String(i)}] 必须是对象`
      }
      if (ov.targetType !== 'department' && ov.targetType !== 'user') {
        return `overrides[${String(i)}].targetType 必须为 department 或 user`
      }
      if (typeof ov.targetId !== 'string' || ov.targetId.trim() === '') {
        return `overrides[${String(i)}].targetId 不能为空`
      }
      if (ov.gatewayDlpEnabled !== undefined && typeof ov.gatewayDlpEnabled !== 'boolean') {
        return `overrides[${String(i)}].gatewayDlpEnabled 必须是布尔值`
      }
      if (ov.gatewayDlpAction !== undefined && (typeof ov.gatewayDlpAction !== 'string' || !VALID_DLP_ACTIONS.has(ov.gatewayDlpAction))) {
        return `overrides[${String(i)}].gatewayDlpAction 无效`
      }
      if (ov.securityProfile !== undefined && (typeof ov.securityProfile !== 'string' || !VALID_SECURITY_TIERS.has(ov.securityProfile))) {
        return `overrides[${String(i)}].securityProfile 无效`
      }
      if (ov.clientGuardrails !== undefined) {
        const err = validateClientGuardrailsShape(ov.clientGuardrails, `overrides[${String(i)}].clientGuardrails`)
        if (err !== undefined) return err
      }
    }
  }
  return undefined
}

export function createSecurityStore(store: Store, sealer: Sealer): SecurityStore {
  interface CachedTenantPolicy {
    version: number
    doc: TenantSecurityPolicyDoc
    hmacKey: string | undefined
    enginesByActionKey: Map<string, CompiledDlpEngine>
  }

  let cached: CachedTenantPolicy | undefined
  let hmacKeyInFlight: Promise<string> | undefined
  const observeDedup = new Map<string, number>()

  async function loadRow(db: Db = store.db): Promise<SecurityPolicyRow | undefined> {
    return db.get<SecurityPolicyRow>(
      `SELECT tenant_id, gateway_dlp_enabled, gateway_dlp_action, gateway_dlp_config_json,
              client_guardrails_json, overrides_json, dlp_hmac_key_sealed, updated_at, updated_by
       FROM tenant_security_policies WHERE tenant_id = $1`,
      [store.tenantId],
    )
  }

  async function loadSnapshot(): Promise<CachedTenantPolicy> {
    const ver = store.cacheVersion()
    if (cached !== undefined && cached.version === ver) return cached
    const row = await loadRow()
    const doc = rowToDoc(row)
    const hmacKey = row?.dlp_hmac_key_sealed !== null && row?.dlp_hmac_key_sealed !== undefined
      ? sealer.open(row.dlp_hmac_key_sealed)
      : undefined
    const snap: CachedTenantPolicy = {
      version: ver,
      doc,
      hmacKey,
      enginesByActionKey: new Map(),
    }
    if (store.cacheVersion() === ver) cached = snap
    return snap
  }

  async function ensureHmacKey(): Promise<string> {
    const snap = await loadSnapshot()
    if (snap.hmacKey !== undefined && snap.hmacKey !== '') return snap.hmacKey
    if (hmacKeyInFlight !== undefined) return hmacKeyInFlight
    const task = (async (): Promise<string> => {
      const generated = randomBytes(32).toString('hex')
      const sealed = sealer.seal(generated)
      const now = Date.now()
      await retryTransaction(store.db, async (tx) => {
        const existing = await loadRow(tx)
        if (existing === undefined) {
          const def = DEFAULT_TENANT_SECURITY_POLICY
          const ovBlob = JSON.stringify({ overrides: def.overrides, mcpAllowUserDefined: def.mcpAllowUserDefined, hmacKeyRotatedAt: now })
          await tx.run(
            `INSERT INTO tenant_security_policies (tenant_id, gateway_dlp_enabled, gateway_dlp_action, gateway_dlp_config_json, client_guardrails_json, overrides_json, dlp_hmac_key_sealed, updated_at, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (tenant_id) DO UPDATE SET dlp_hmac_key_sealed = COALESCE(tenant_security_policies.dlp_hmac_key_sealed, EXCLUDED.dlp_hmac_key_sealed)`,
            [store.tenantId, def.gatewayDlp.enabled ? 1 : 0, def.gatewayDlp.action, JSON.stringify(def.gatewayDlp), JSON.stringify(def.clientGuardrails), ovBlob, sealed, now, 'system'],
          )
        } else if (existing.dlp_hmac_key_sealed === null) {
          await tx.run('UPDATE tenant_security_policies SET dlp_hmac_key_sealed = $1 WHERE tenant_id = $2 AND dlp_hmac_key_sealed IS NULL', [sealed, store.tenantId])
        }
      })
      cached = undefined
      const reloaded = await loadRow()
      return reloaded?.dlp_hmac_key_sealed !== null && reloaded?.dlp_hmac_key_sealed !== undefined
        ? sealer.open(reloaded.dlp_hmac_key_sealed)
        : generated
    })()
    hmacKeyInFlight = task
    try {
      return await task
    } finally {
      if (hmacKeyInFlight === task) hmacKeyInFlight = undefined
    }
  }

  async function peekHmacKey(): Promise<string | undefined> {
    const snap = await loadSnapshot()
    return snap.hmacKey !== undefined && snap.hmacKey !== '' ? snap.hmacKey : undefined
  }

  async function findOverrideForPerson(
    doc: TenantSecurityPolicyDoc,
    person: User,
  ): Promise<{ deptChain: TenantSecurityOverride[]; dept?: TenantSecurityOverride; user?: TenantSecurityOverride }> {
    const chainIds = await store.departmentChain(person.department_id)
    const deptById = new Map<string, TenantSecurityOverride>()
    let user: TenantSecurityOverride | undefined
    for (const ov of doc.overrides) {
      if (ov.targetType === 'user' && ov.targetId === person.id) user = ov
      if (ov.targetType === 'department') deptById.set(ov.targetId, ov)
    }
    const deptChain: TenantSecurityOverride[] = []
    for (const depId of chainIds) {
      const matched = deptById.get(depId)
      if (matched !== undefined) deptChain.push(matched)
    }
    // Nearest matching department wins for scalar overrides such as gateway DLP enabled/action.
    const dept = deptChain.length > 0 ? deptChain[deptChain.length - 1] : undefined
    return { deptChain, dept, user }
  }

  async function getPolicy(): Promise<TenantSecurityPolicyDoc> {
    return structuredClone((await loadSnapshot()).doc)
  }

  async function updatePolicy(next: Partial<TenantSecurityPolicyDoc>, actorId: string): Promise<TenantSecurityPolicyDoc> {
    const err = validateSecurityPolicyUpdate(next)
    if (err !== undefined) throw new HttpError(400, 'invalid_security_policy', err)

    const persisted = await retryTransaction(store.db, async (tx) => {
      const existingRow = await loadRow(tx)
      const current = rowToDoc(existingRow)
      const nextProfiles = next.profiles ?? current.profiles
      const currentTier: SecurityProfileTier = current.clientGuardrails.profile ?? 'standard'
      const resolvedTier: SecurityProfileTier = next.clientGuardrails?.profile ?? currentTier
      const profileChanged = next.clientGuardrails?.profile !== undefined && next.clientGuardrails.profile !== currentTier
      const targetPreset = nextProfiles?.[resolvedTier] !== undefined
        ? mergeDesiredSecurityPolicies(SECURITY_PROFILE_PRESETS[resolvedTier], nextProfiles[resolvedTier])
        : SECURITY_PROFILE_PRESETS[resolvedTier]
      const nextClientGuardrails: DesiredSecurityPolicy = next.clientGuardrails === undefined
        ? current.clientGuardrails
        : mergeClientGuardrailsUpdate(
            current.clientGuardrails,
            next.clientGuardrails,
            targetPreset,
            profileChanged,
          )

      const mergedGuardrailsErr = validateClientGuardrailsShape(nextClientGuardrails, 'clientGuardrails')
      if (mergedGuardrailsErr !== undefined) {
        throw new HttpError(400, 'invalid_security_policy', mergedGuardrailsErr)
      }

      const merged: TenantSecurityPolicyDoc = {
        gatewayDlp: {
          ...current.gatewayDlp,
          ...(next.gatewayDlp ?? {}),
          enabled: next.gatewayDlp?.enabled ?? current.gatewayDlp.enabled,
          action: normalizeDlpAction(next.gatewayDlp?.action, current.gatewayDlp.action),
        },
        clientGuardrails: nextClientGuardrails,
        mcpAllowUserDefined: next.mcpAllowUserDefined ?? current.mcpAllowUserDefined,
        overrides: next.overrides ?? current.overrides,
        ...(nextProfiles !== undefined
          ? { profiles: nextProfiles }
          : {}),
        hmacKeyRotatedAt: current.hmacKeyRotatedAt ?? null,
      }

      let hmacKeySealed = existingRow?.dlp_hmac_key_sealed ?? null
      const now = Date.now()
      if (hmacKeySealed === null && merged.gatewayDlp.enabled) {
        hmacKeySealed = sealer.seal(randomBytes(32).toString('hex'))
        merged.hmacKeyRotatedAt = now
      }

      const overridesBlob = JSON.stringify({
        overrides: merged.overrides,
        mcpAllowUserDefined: merged.mcpAllowUserDefined,
        ...(merged.profiles !== undefined ? { profiles: merged.profiles } : {}),
        hmacKeyRotatedAt: merged.hmacKeyRotatedAt,
      })

      await tx.run(
        `INSERT INTO tenant_security_policies (
          tenant_id, gateway_dlp_enabled, gateway_dlp_action, gateway_dlp_config_json,
          client_guardrails_json, overrides_json, dlp_hmac_key_sealed, updated_at, updated_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (tenant_id) DO UPDATE SET
          gateway_dlp_enabled = EXCLUDED.gateway_dlp_enabled,
          gateway_dlp_action = EXCLUDED.gateway_dlp_action,
          gateway_dlp_config_json = EXCLUDED.gateway_dlp_config_json,
          client_guardrails_json = EXCLUDED.client_guardrails_json,
          overrides_json = EXCLUDED.overrides_json,
          dlp_hmac_key_sealed = COALESCE(EXCLUDED.dlp_hmac_key_sealed, tenant_security_policies.dlp_hmac_key_sealed),
          updated_at = EXCLUDED.updated_at,
          updated_by = EXCLUDED.updated_by`,
        [
          store.tenantId,
          merged.gatewayDlp.enabled ? 1 : 0,
          merged.gatewayDlp.action,
          JSON.stringify(merged.gatewayDlp),
          JSON.stringify(merged.clientGuardrails),
          overridesBlob,
          hmacKeySealed,
          now,
          actorId,
        ],
      )
      await store.bumpRevision(tx)
      tx.onCommit?.(() => { cached = undefined })
      return merged
    })

    cached = undefined
    await store.audit({
      actorType: 'admin',
      actorId,
      action: 'security.policy.updated',
      target: store.tenantId,
      detail: {
        gatewayDlpEnabled: persisted.gatewayDlp.enabled,
        gatewayDlpAction: persisted.gatewayDlp.action,
        mcpAllowUserDefined: persisted.mcpAllowUserDefined,
        overrideCount: persisted.overrides.length,
        customRuleCount: persisted.gatewayDlp.customRules?.length ?? 0,
      },
    })
    return getPolicy()
  }

  async function rotateHmacKey(actorId: string): Promise<{ rotatedAt: number }> {
    const now = await retryTransaction(store.db, async (tx) => {
      const existingRow = await loadRow(tx)
      const current = rowToDoc(existingRow)
      const rotatedAt = Date.now()
      const nextKey = randomBytes(32).toString('hex')
      const sealed = sealer.seal(nextKey)
      const overridesBlob = JSON.stringify({
        overrides: current.overrides,
        mcpAllowUserDefined: current.mcpAllowUserDefined,
        ...(current.profiles !== undefined ? { profiles: current.profiles } : {}),
        hmacKeyRotatedAt: rotatedAt,
      })
      await tx.run(
        `INSERT INTO tenant_security_policies (
          tenant_id, gateway_dlp_enabled, gateway_dlp_action, gateway_dlp_config_json,
          client_guardrails_json, overrides_json, dlp_hmac_key_sealed, updated_at, updated_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (tenant_id) DO UPDATE SET
          dlp_hmac_key_sealed = EXCLUDED.dlp_hmac_key_sealed,
          overrides_json = EXCLUDED.overrides_json,
          updated_at = EXCLUDED.updated_at,
          updated_by = EXCLUDED.updated_by`,
        [
          store.tenantId,
          current.gatewayDlp.enabled ? 1 : 0,
          current.gatewayDlp.action,
          JSON.stringify(current.gatewayDlp),
          JSON.stringify(current.clientGuardrails),
          overridesBlob,
          sealed,
          rotatedAt,
          actorId,
        ],
      )
      await store.bumpRevision(tx)
      tx.onCommit?.(() => { cached = undefined })
      return rotatedAt
    })

    cached = undefined
    await store.audit({
      actorType: 'admin',
      actorId,
      action: 'security.hmac_key.rotated',
      target: store.tenantId,
      detail: { rotatedAt: now },
    })
    return { rotatedAt: now }
  }

  async function effectiveGatewayDlp(person: User): Promise<EffectiveGatewayDlp> {
    const snap = await loadSnapshot()
    const { dept, user } = await findOverrideForPerson(snap.doc, person)
    // User override > nearest Department override (with ancestor inheritance) > Tenant baseline.
    const enabled = user?.gatewayDlpEnabled ?? dept?.gatewayDlpEnabled ?? snap.doc.gatewayDlp.enabled
    const action = user?.gatewayDlpAction ?? dept?.gatewayDlpAction ?? snap.doc.gatewayDlp.action
    const config: DlpPolicyConfig = {
      ...snap.doc.gatewayDlp,
      enabled,
      action,
    }
    const cacheKey = `${enabled ? '1' : '0'}:${action}`
    let engine = snap.enginesByActionKey.get(cacheKey)
    if (engine === undefined) {
      engine = compileDlpEngine(buildEffectiveDlpRules(config))
      snap.enginesByActionKey.set(cacheKey, engine)
    }
    const hmacKey = enabled ? await ensureHmacKey() : (snap.hmacKey ?? '')
    return { enabled, action, config, engine, hmacKey }
  }

  async function effectiveClientSecurity(
    person: User,
    profileTier?: SecurityProfileTier,
  ): Promise<EffectiveClientSecurity> {
    const snap = await loadSnapshot()
    const doc = snap.doc
    const { deptChain, dept, user } = await findOverrideForPerson(doc, person)
    const sources: Array<{ field: string; layer: string; value: string }> = []

    const baseTier: SecurityProfileTier = doc.clientGuardrails.profile ?? 'standard'
    const basePreset = doc.profiles?.[baseTier] !== undefined
      ? mergeDesiredSecurityPolicies(SECURITY_PROFILE_PRESETS[baseTier], doc.profiles[baseTier])
      : SECURITY_PROFILE_PRESETS[baseTier]

    // Fill only omitted fields from the base tier preset so explicit console toggles are preserved.
    let merged: DesiredSecurityPolicy = applyGuardrailsPresetDefaults(doc.clientGuardrails, basePreset)
    sources.push({
      field: 'clientGuardrails',
      layer: 'tenant',
      value: baseTier,
    })

    let deptTier: SecurityProfileTier | undefined
    for (const d of deptChain) {
      deptTier = strictestSecurityProfile(
        deptTier,
        strictestSecurityProfile(d.securityProfile, d.clientGuardrails?.profile),
      )
    }
    const userTier = strictestSecurityProfile(user?.securityProfile, user?.clientGuardrails?.profile)
    const elevatedTier = strictestSecurityProfile(
      deptTier,
      strictestSecurityProfile(userTier, profileTier),
    )

    if (elevatedTier !== undefined && SECURITY_TIER_RANK[elevatedTier] > SECURITY_TIER_RANK[baseTier]) {
      const preset = doc.profiles?.[elevatedTier] !== undefined
        ? mergeDesiredSecurityPolicies(SECURITY_PROFILE_PRESETS[elevatedTier], doc.profiles[elevatedTier])
        : SECURITY_PROFILE_PRESETS[elevatedTier]
      merged = mergeDesiredSecurityPolicies(merged, preset)
      const sourceLayer = profileTier === elevatedTier
        ? 'profile'
        : userTier === elevatedTier
          ? 'user-override'
          : 'department-override'
      sources.push({
        field: 'securityProfile',
        layer: sourceLayer,
        value: elevatedTier,
      })
    } else {
      sources.push({
        field: 'securityProfile',
        layer: 'tenant',
        value: baseTier,
      })
    }

    for (const d of deptChain) {
      if (d.clientGuardrails !== undefined) {
        merged = mergeDesiredSecurityPolicies(merged, d.clientGuardrails)
        sources.push({ field: 'departmentOverride', layer: `department:${d.targetId}`, value: 'applied' })
      }
    }
    if (user?.clientGuardrails !== undefined) {
      merged = mergeDesiredSecurityPolicies(merged, user.clientGuardrails)
      sources.push({ field: 'userOverride', layer: `user:${user.targetId}`, value: 'applied' })
    }

    const gwEnabled = user?.gatewayDlpEnabled ?? dept?.gatewayDlpEnabled ?? doc.gatewayDlp.enabled
    const gwAction = user?.gatewayDlpAction ?? dept?.gatewayDlpAction ?? doc.gatewayDlp.action
    merged.gatewayDlpSummary = {
      enabled: gwEnabled,
      action: gwAction,
    }
    sources.push({
      field: 'gatewayDlp',
      layer: user?.gatewayDlpEnabled !== undefined || user?.gatewayDlpAction !== undefined
        ? `user:${user.targetId}`
        : (dept?.gatewayDlpEnabled !== undefined || dept?.gatewayDlpAction !== undefined ? `department:${dept.targetId}` : 'tenant'),
      value: gwEnabled ? gwAction : 'disabled',
    })

    // Enforce enterprise single-source-of-truth for legacy clients (<= v2.3.0) as well as new clients.
    merged.locked = true
    const bounded = boundDesiredSecurityPolicy(merged)
    return {
      security: bounded,
      mcpAllowUserDefined: doc.mcpAllowUserDefined,
      sources,
    }
  }

  function shouldEmitObservedAudit(deviceId: string, ruleId: string, fingerprint: string, now = Date.now()): boolean {
    const key = `${deviceId}|${ruleId}|${fingerprint}`
    const prev = observeDedup.get(key)
    if (prev !== undefined) {
      if (now - prev < OBSERVE_DEDUP_WINDOW_MS) {
        return false
      }
      // Refresh insertion order so LRU eviction does not drop a freshly renewed key.
      observeDedup.delete(key)
    }
    if (observeDedup.size >= MAX_OBSERVE_DEDUP_KEYS) {
      for (const [k, ts] of observeDedup.entries()) {
        if (now - ts >= OBSERVE_DEDUP_WINDOW_MS) observeDedup.delete(k)
      }
      if (observeDedup.size >= MAX_OBSERVE_DEDUP_KEYS) {
        const oldest = observeDedup.keys().next().value
        if (oldest !== undefined) observeDedup.delete(oldest)
      }
    }
    observeDedup.set(key, now)
    return true
  }

  async function dlpStats(days = 7): Promise<DlpStatsResponse> {
    const boundedDays = Number.isFinite(days) ? Math.max(1, Math.min(90, Math.floor(days))) : 7
    const sinceMs = Date.now() - boundedDays * 24 * 60 * 60 * 1000
    const rows = await store.db.all<{ target: string | null; action: string; hits: number | string; users: number | string }>(
      `SELECT target, action, COUNT(*) AS hits, COUNT(DISTINCT actor_id) AS users
       FROM audit_events
       WHERE tenant_id = $1
         AND action IN ('gateway.dlp.detected', 'gateway.dlp.redacted', 'gateway.dlp.blocked')
         AND at >= $2
       GROUP BY target, action`,
      [store.tenantId, sinceMs],
    )
    const userCountRows = await store.db.all<{ target: string | null; users: number | string }>(
      `SELECT target, COUNT(DISTINCT actor_id) AS users
       FROM audit_events
       WHERE tenant_id = $1
         AND action IN ('gateway.dlp.detected', 'gateway.dlp.redacted', 'gateway.dlp.blocked')
         AND at >= $2
       GROUP BY target`,
      [store.tenantId, sinceMs],
    )
    const distinctUsersByRule = new Map<string, number>()
    for (const row of userCountRows) {
      const ruleId = row.target ?? 'unknown'
      distinctUsersByRule.set(ruleId, Number(row.users))
    }

    const byRule = new Map<string, DlpStatsRuleItem>()
    let totalHits = 0
    for (const row of rows) {
      const ruleId = row.target ?? 'unknown'
      const hits = Number(row.hits)
      totalHits += hits
      let entry = byRule.get(ruleId)
      if (entry === undefined) {
        entry = {
          ruleId,
          hitCount: 0,
          affectedUserCount: distinctUsersByRule.get(ruleId) ?? Number(row.users),
          byAction: { detected: 0, redacted: 0, blocked: 0 },
        }
        byRule.set(ruleId, entry)
      }
      entry.hitCount += hits
      if (row.action === 'gateway.dlp.detected') entry.byAction.detected += hits
      else if (row.action === 'gateway.dlp.redacted') entry.byAction.redacted += hits
      else if (row.action === 'gateway.dlp.blocked') entry.byAction.blocked += hits
    }

    const rules = [...byRule.values()].sort((a, b) => b.hitCount - a.hitCount)
    return {
      days: boundedDays,
      since: new Date(sinceMs).toISOString(),
      totalHits,
      rules,
    }
  }

  return {
    getPolicy,
    updatePolicy,
    rotateHmacKey,
    effectiveGatewayDlp,
    effectiveClientSecurity,
    ensureHmacKey,
    peekHmacKey,
    shouldEmitObservedAudit,
    dlpStats,
  }
}
