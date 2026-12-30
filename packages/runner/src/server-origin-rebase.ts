/**
 * Rewrites self-referential management server URLs inside a verified DesiredState
 * from the server's public origin (e.g. `http://127.0.0.1:18080`) to the
 * container-reachable internal server origin (e.g. `http://host.docker.internal:18080`).
 *
 * Only URLs matching the detected management server origin(s) are rewritten;
 * third-party model providers and external MCP servers are left untouched.
 */

import type { CompanyPluginItem, DesiredState } from '@dsmatrix/protocol'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const TELEMETRY_EVENTS_PATH_RE = /^\/v1\/(?:runner|device)\/runs\/[^/]+\/events$/u
const MARKET_INDEX_PATH_RE = /^\/v1\/market\/[^/]+\/index\.json$/u
const MARKET_REGISTRY_PATH_RE = /^\/v1\/market\/[^/]+\/registry\/?$/u

function tryParseUrl(raw: string | undefined): URL | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    return new URL(raw)
  } catch (_invalidUrl) {
    // Non-URL strings are left unchanged by origin rebasing.
    return undefined
  }
}

function isLoopbackOrigin(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
}

function normalizedPort(url: URL): string {
  if (url.port !== '') return url.port
  if (url.protocol === 'https:') return '443'
  if (url.protocol === 'http:') return '80'
  return ''
}

function collectServerSourceOrigins(
  state: DesiredState,
  internalUrl: URL,
  publicUrlHint?: string,
): Set<string> {
  const origins = new Set<string>()
  const addOrigin = (raw: string | undefined): void => {
    const parsed = tryParseUrl(raw)
    if (parsed !== undefined) origins.add(parsed.origin)
  }

  addOrigin(publicUrlHint)
  addOrigin(state.knowledge?.serverUrl)

  const telemetryUrl = tryParseUrl(state.telemetry?.endpoint)
  if (telemetryUrl !== undefined && TELEMETRY_EVENTS_PATH_RE.test(telemetryUrl.pathname)) {
    origins.add(telemetryUrl.origin)
  }

  const feedUrl = tryParseUrl(state.updates?.feedUrl)
  if (feedUrl !== undefined && feedUrl.pathname.endsWith('/v1/client-updates/dsmatrix-latest.json')) {
    origins.add(feedUrl.origin)
  }

  for (const idx of state.plugins?.indexes ?? []) {
    const parsed = tryParseUrl(idx)
    if (parsed !== undefined && MARKET_INDEX_PATH_RE.test(parsed.pathname)) {
      origins.add(parsed.origin)
    }
  }

  const registryUrl = tryParseUrl(state.plugins?.registry)
  if (registryUrl !== undefined && MARKET_REGISTRY_PATH_RE.test(registryUrl.pathname)) {
    origins.add(registryUrl.origin)
  }

  const internalIsLoopback = isLoopbackOrigin(internalUrl)
  const internalPort = normalizedPort(internalUrl)
  const isSamePortLoopback = (parsed: URL): boolean =>
    !internalIsLoopback && isLoopbackOrigin(parsed) && normalizedPort(parsed) === internalPort

  for (const route of Object.values(state.models?.providers ?? {})) {
    const parsed = tryParseUrl(route.baseURL)
    if (parsed === undefined) continue
    if (!parsed.pathname.startsWith('/llm/')) continue
    const usesOrgCred = typeof route.credential === 'string' && route.credential.startsWith('DSMATRIX_')
    if (usesOrgCred || isSamePortLoopback(parsed)) {
      origins.add(parsed.origin)
    }
  }

  for (const server of state.mcp ?? []) {
    if (server.transport !== 'streamable-http') continue
    const parsed = tryParseUrl(server.url)
    if (parsed === undefined || !parsed.pathname.startsWith('/mcp/')) continue
    const usesOrgCred = Object.values(server.headers ?? {}).some(
      v => typeof v === 'string' && v.includes('${credential:DSMATRIX_'),
    )
    if (usesOrgCred || isSamePortLoopback(parsed)) {
      origins.add(parsed.origin)
    }
  }

  origins.delete(internalUrl.origin)
  return origins
}

export function rebaseDesiredStateServerOrigin(
  state: DesiredState,
  internalServerUrl: string,
  publicUrlHint?: string,
): DesiredState {
  const internalUrl = tryParseUrl(internalServerUrl)
  if (internalUrl === undefined) return state

  const sourceOrigins = collectServerSourceOrigins(state, internalUrl, publicUrlHint)
  if (sourceOrigins.size === 0) return state

  const internalOrigin = internalUrl.origin
  const rebaseUrl = (raw: string): string => {
    const parsed = tryParseUrl(raw)
    if (parsed === undefined || !sourceOrigins.has(parsed.origin)) return raw
    if (parsed.pathname === '/' && parsed.search === '' && parsed.hash === '' && !raw.trim().endsWith('/')) {
      return internalOrigin
    }
    return `${internalOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`
  }

  let changed = false
  let nextModels = state.models
  if (state.models !== undefined) {
    let modelsChanged = false
    const providers: NonNullable<DesiredState['models']>['providers'] = {}
    for (const [key, route] of Object.entries(state.models.providers)) {
      const nextBaseUrl = rebaseUrl(route.baseURL)
      if (nextBaseUrl !== route.baseURL) {
        modelsChanged = true
        providers[key] = { ...route, baseURL: nextBaseUrl }
      } else {
        providers[key] = route
      }
    }
    if (modelsChanged) {
      changed = true
      nextModels = { ...state.models, providers }
    }
  }

  let nextMcp = state.mcp
  if (state.mcp !== undefined) {
    let mcpChanged = false
    const rewritten = state.mcp.map((server) => {
      if (server.transport !== 'streamable-http' || server.url === undefined) return server
      const nextUrl = rebaseUrl(server.url)
      if (nextUrl === server.url) return server
      mcpChanged = true
      return { ...server, url: nextUrl }
    })
    if (mcpChanged) {
      changed = true
      nextMcp = rewritten
    }
  }

  let nextPlugins = state.plugins
  if (state.plugins !== undefined) {
    let pluginsChanged = false
    const copy = { ...state.plugins }
    if (copy.indexes !== undefined) {
      const indexes = copy.indexes.map((idx) => {
        const nextIdx = rebaseUrl(idx)
        if (nextIdx !== idx) pluginsChanged = true
        return nextIdx
      })
      if (pluginsChanged) copy.indexes = indexes
    }
    if (copy.registry !== undefined) {
      const nextRegistry = rebaseUrl(copy.registry)
      if (nextRegistry !== copy.registry) {
        pluginsChanged = true
        copy.registry = nextRegistry
      }
    }
    if (copy.fallbackRegistries !== undefined) {
      let fbChanged = false
      const fallbacks = copy.fallbackRegistries.map((reg) => {
        const nextReg = rebaseUrl(reg)
        if (nextReg !== reg) fbChanged = true
        return nextReg
      })
      if (fbChanged) {
        pluginsChanged = true
        copy.fallbackRegistries = fallbacks
      }
    }
    if (pluginsChanged) {
      changed = true
      nextPlugins = copy
    }
  }

  let nextKnowledge = state.knowledge
  if (state.knowledge?.serverUrl !== undefined) {
    const nextServerUrl = rebaseUrl(state.knowledge.serverUrl)
    if (nextServerUrl !== state.knowledge.serverUrl) {
      changed = true
      nextKnowledge = { ...state.knowledge, serverUrl: nextServerUrl }
    }
  }

  let nextTelemetry = state.telemetry
  if (state.telemetry?.endpoint !== undefined) {
    const nextEndpoint = rebaseUrl(state.telemetry.endpoint)
    if (nextEndpoint !== state.telemetry.endpoint) {
      changed = true
      nextTelemetry = { ...state.telemetry, endpoint: nextEndpoint }
    }
  }

  if (!changed) return state
  return {
    ...state,
    ...(nextModels !== undefined ? { models: nextModels } : {}),
    ...(nextMcp !== undefined ? { mcp: nextMcp } : {}),
    ...(nextPlugins !== undefined ? { plugins: nextPlugins } : {}),
    ...(nextKnowledge !== undefined ? { knowledge: nextKnowledge } : {}),
    ...(nextTelemetry !== undefined ? { telemetry: nextTelemetry } : {}),
  }
}

export function rebaseCompanyPluginItems(
  items: readonly CompanyPluginItem[],
  internalServerUrl: string,
  state?: DesiredState,
  publicUrlHint?: string,
): CompanyPluginItem[] {
  const internalUrl = tryParseUrl(internalServerUrl)
  if (internalUrl === undefined) return [...items]

  const sourceOrigins = state !== undefined
    ? collectServerSourceOrigins(state, internalUrl, publicUrlHint)
    : new Set<string>()
  const hintOrigin = tryParseUrl(publicUrlHint)?.origin
  if (hintOrigin !== undefined && hintOrigin !== internalUrl.origin) {
    sourceOrigins.add(hintOrigin)
  }
  for (const item of items) {
    const parsed = tryParseUrl(item.registry)
    if (parsed !== undefined && MARKET_REGISTRY_PATH_RE.test(parsed.pathname) && parsed.origin !== internalUrl.origin) {
      sourceOrigins.add(parsed.origin)
    }
  }
  if (sourceOrigins.size === 0) return [...items]

  const internalOrigin = internalUrl.origin
  return items.map((item) => {
    const rawRegistry = item.registry
    const parsed = tryParseUrl(rawRegistry)
    if (rawRegistry === undefined || parsed === undefined || !sourceOrigins.has(parsed.origin)) return item
    const nextRegistry = parsed.pathname === '/' && parsed.search === '' && parsed.hash === '' && !rawRegistry.trim().endsWith('/')
      ? internalOrigin
      : `${internalOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`
    return { ...item, registry: nextRegistry }
  })
}
