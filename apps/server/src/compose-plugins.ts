/**
 * Plugin registry and fallback-registry composition helpers for DesiredState.
 * In `intranet` outbound policy mode, public npm registries are never injected
 * by default and `fallbackRegistries` defaults to `[]` so clients lock
 * `plugin-manager` away from public npmjs / npmmirror endpoints.
 * @module @dsmatrix/server/compose-plugins
 */

import type { ProfileSpec } from '@dsmatrix/protocol'

const PUBLIC_FALLBACK_REGISTRIES = ['https://registry.npmjs.org/', 'https://registry.npmmirror.com/']

function dedupeStrings(items: readonly (string | undefined)[]): string[] {
  const out: string[] = []
  for (const item of items) {
    if (typeof item === 'string' && item !== '' && !out.includes(item)) out.push(item)
  }
  return out
}

export interface ComposedMarketPlugins {
  readonly indexUrl?: string
  readonly registryUrl?: string
  readonly blocked: readonly string[]
  readonly hostedNames: ReadonlySet<string>
  readonly hostedVersions: ReadonlyMap<string, ReadonlySet<string>>
  readonly approvedRegistries: ReadonlyMap<string, string>
}

export interface OrgPluginSettings {
  readonly registry?: string
  readonly fallbackRegistries?: readonly string[]
}

export function buildBasePluginsSpec(options: {
  readonly fromMarket?: ComposedMarketPlugins
  readonly orgPluginSettings: OrgPluginSettings
  readonly intranetMode: boolean
}): ProfileSpec['plugins'] | undefined {
  const { fromMarket, orgPluginSettings, intranetMode } = options
  if (
    !intranetMode
    && fromMarket === undefined
    && orgPluginSettings.registry === undefined
    && orgPluginSettings.fallbackRegistries === undefined
  ) {
    return undefined
  }
  const plugins: NonNullable<ProfileSpec['plugins']> = {}
  if (fromMarket?.indexUrl !== undefined) plugins.indexes = [fromMarket.indexUrl]
  if (fromMarket !== undefined && fromMarket.blocked.length > 0) plugins.blocked = [...fromMarket.blocked]
  if (orgPluginSettings.registry !== undefined) {
    plugins.registry = orgPluginSettings.registry
  } else if (intranetMode && fromMarket?.registryUrl !== undefined) {
    plugins.registry = fromMarket.registryUrl
  }
  if (orgPluginSettings.fallbackRegistries !== undefined) {
    plugins.fallbackRegistries = [...orgPluginSettings.fallbackRegistries]
  } else if (intranetMode) {
    plugins.fallbackRegistries = []
  }
  return Object.keys(plugins).length > 0 ? plugins : undefined
}

export function finalizeMergedPluginsSpec(
  merged: ProfileSpec,
  options: {
    readonly fromMarket?: ComposedMarketPlugins
    readonly orgPluginSettings: OrgPluginSettings
    readonly includePluginPolicies: boolean
    readonly intranetMode: boolean
  },
): void {
  const { fromMarket, orgPluginSettings, includePluginPolicies, intranetMode } = options
  if (!includePluginPolicies && merged.plugins?.required !== undefined) {
    const legacyRequired = merged.plugins.required
      .filter(plugin => plugin.policy !== 'manual')
      .map(({ name, spec }) => ({ name, spec }))
    if (legacyRequired.length > 0) merged.plugins.required = legacyRequired
    else delete merged.plugins.required
    if (Object.keys(merged.plugins).length === 0) delete merged.plugins
  }
  if (fromMarket === undefined) return

  const defaultPublicFallbacks = intranetMode ? [] : PUBLIC_FALLBACK_REGISTRIES
  const hostedUrl = fromMarket.registryUrl
  const required = merged.plugins?.required ?? []
  const needsHostedForRequired = hostedUrl !== undefined && required.some((req) => {
    const prefix = req.name + '@'
    if (!req.spec.startsWith(prefix)) return false
    const version = req.spec.slice(prefix.length)
    return fromMarket.hostedNames.has(req.name) && fromMarket.hostedVersions.get(req.name)?.has(version) === true
  })
  const requiredCustomRegistries = dedupeStrings(required.map(req => fromMarket.approvedRegistries.get(req.name)))

  if (needsHostedForRequired && hostedUrl !== undefined) {
    merged.plugins ??= {}
    if (merged.plugins.registry === undefined) {
      merged.plugins.registry = hostedUrl
      merged.plugins.fallbackRegistries = (
        merged.plugins.fallbackRegistries === undefined
          ? dedupeStrings([...requiredCustomRegistries, ...defaultPublicFallbacks])
          : dedupeStrings([...merged.plugins.fallbackRegistries, ...requiredCustomRegistries])
      ).filter(url => url !== hostedUrl)
    } else if (merged.plugins.registry === orgPluginSettings.registry) {
      const prevRegistry = merged.plugins.registry
      merged.plugins.registry = hostedUrl
      merged.plugins.fallbackRegistries = dedupeStrings([
        prevRegistry,
        ...(merged.plugins.fallbackRegistries ?? []),
        ...requiredCustomRegistries,
      ]).filter(url => url !== hostedUrl)
    } else {
      const primary = merged.plugins.registry
      merged.plugins.fallbackRegistries = dedupeStrings([
        hostedUrl,
        ...(merged.plugins.fallbackRegistries ?? []),
        ...requiredCustomRegistries,
      ]).filter(url => url !== primary)
    }
  } else if (requiredCustomRegistries.length > 0) {
    merged.plugins ??= {}
    if (merged.plugins.registry === undefined && merged.plugins.fallbackRegistries === undefined) {
      merged.plugins.fallbackRegistries = dedupeStrings([...requiredCustomRegistries, ...defaultPublicFallbacks])
    } else {
      const primary = merged.plugins.registry
      merged.plugins.fallbackRegistries = dedupeStrings([
        ...(merged.plugins.fallbackRegistries ?? []),
        ...requiredCustomRegistries,
      ]).filter(url => url !== primary)
    }
  }
}
