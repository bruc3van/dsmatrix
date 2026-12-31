import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DesiredState } from '@dsmatrix/protocol'
import { KNOWLEDGE_WIPE_PENDING_FILE, redactMarketTokens } from '@dsmatrix/runtime-reconciler'
import type { ActiveEnterpriseCa, CachedState, ControllerBaseDeps, EnterpriseStatus } from './controller-types.ts'

export interface ControllerDiagnosticsDeps extends Pick<
  ControllerBaseDeps,
  'options' | 'state' | 'active' | 'dshHome' | 'isPersonalAllowed' | 'organizationName'
> {
  readonly readCache: () => CachedState | undefined
  readonly knownProblems: () => string[]
  readonly invalidSourceProblem: () => string
  readonly isOffline: () => boolean
  readonly getLastCheckedAt: () => number | undefined
  readonly personalOption: () => string | undefined
  readonly activeEnterpriseCa: () => ActiveEnterpriseCa | undefined
}

export function createControllerDiagnostics(deps: ControllerDiagnosticsDeps) {
  const {
    options,
    state: ctrl,
    active,
    dshHome,
    isPersonalAllowed,
    organizationName,
    readCache,
    knownProblems,
    invalidSourceProblem,
    isOffline,
    getLastCheckedAt,
    personalOption,
    activeEnterpriseCa,
  } = deps

  function summarizePolicy(state: DesiredState | undefined): EnterpriseStatus['policy'] {
    if (state === undefined) return undefined
    const models: string[] = []
    let defaultModel: string | undefined
    if (state.models !== undefined) {
      for (const [providerKey, route] of Object.entries(state.models.providers)) {
        for (const model of route.models) {
          const label = typeof model.name === 'string' && model.name !== '' ? model.name : model.id
          if (!models.includes(label)) models.push(label)
          if (state.models.default !== undefined && state.models.default.provider === providerKey && state.models.default.model === model.id) {
            defaultModel = label
          }
        }
      }
      if (state.models.default !== undefined && defaultModel === undefined) defaultModel = state.models.default.model
    }
    const pinnedPlatforms = Object.keys(state.agentRuntime?.packages ?? {})
    return {
      models,
      ...defaultModel !== undefined && { defaultModel },
      deniedTools: [...(state.tools?.deny ?? [])],
      ...state.agentRuntime?.python !== undefined && { agentRuntimePython: state.agentRuntime.python },
      ...pinnedPlatforms.length > 0 && { agentRuntimePinnedPlatforms: pinnedPlatforms },
    }
  }

  function status(): EnterpriseStatus {
    if (ctrl.personalChosen) return { mode: 'personal', problems: [], ...personalOption() !== undefined && { available: personalOption() }, ...ctrl.joined && { joined: true } }
    if (ctrl.source.kind === 'personal') return { mode: 'personal', problems: [], joinable: true }
    const cached = readCache()
    const organization = organizationName(cached)
    const policy = summarizePolicy(cached?.state)
    const userName = ctrl.session?.user()?.name
    const lastCheckedAt = getLastCheckedAt()
    return {
      mode: ctrl.source.kind,
      ...organization !== undefined && { organization },
      ...ctrl.source.kind === 'file' && { signed: ctrl.source.signed },
      ...userName !== undefined && { user: userName },
      ...cached !== undefined && { revision: cached.state.revision, receivedAt: cached.receivedAt },
      offline: isOffline(),
      problems: ctrl.source.kind === 'invalid' ? [invalidSourceProblem()] : knownProblems(),
      ...ctrl.session !== undefined && { credentialProtection: ctrl.session.credentialProtection() },
      ...lastCheckedAt !== undefined && { lastCheckedAt },
      ...ctrl.source.kind === 'file' && { managedFile: join(ctrl.source.dir, 'managed.json') },
      ...isPersonalAllowed(cached) && { personalAllowed: true },
      ...ctrl.joined && { joined: true },
      ...policy !== undefined && { policy },
      ...cached?.state.workspace !== undefined && { workspace: cached.state.workspace },
      ...cached?.state.schedule !== undefined && { schedule: cached.state.schedule },
      ...cached !== undefined && { knowledgeEnabled: cached.state.knowledge !== undefined },
      ...cached?.state.branding !== undefined && { branding: cached.state.branding },
      ...cached?.state.updates !== undefined && { updates: {
        feedManaged: cached.state.updates.feedUrl !== undefined,
        ...cached.state.updates.autoCheck !== undefined && { autoCheck: cached.state.updates.autoCheck },
        ...cached.state.updates.force !== undefined && { force: cached.state.updates.force },
        ...cached.state.updates.minVersion !== undefined && { minVersion: cached.state.updates.minVersion },
      } },
    }
  }

  function diagnostics(): Record<string, unknown> {
    const cached = readCache()
    const state = cached?.state
    const currentStatus = status()
    return {
      ...currentStatus,
      problems: currentStatus.problems.map(redactMarketTokens),
      managedDir: options.managedDir,
      dshHome: active() ? dshHome() : undefined,
      server: ctrl.source.kind === 'server' ? ctrl.source.enrollment.server : undefined,
      deviceId: ctrl.session?.deviceId(),
      tlsCa: (() => {
        const ca = activeEnterpriseCa()
        return ca === undefined ? { configured: false } : { configured: true, source: ca.source }
      })(),
      knowledge: {
        enabled: state?.knowledge !== undefined,
        spaceCount: state?.knowledge?.spaces.length ?? 0,
        wipePending: existsSync(join(dshHome(), KNOWLEDGE_WIPE_PENDING_FILE)),
      },
      document: state === undefined ? undefined : {
        revision: state.revision,
        issuedAt: state.issuedAt,
        source: state.source,
        modelRoutes: Object.keys(state.models?.providers ?? {}),
        credentialNames: Object.keys(state.credentials ?? {}),
        pluginIndexes: state.plugins?.indexes?.map(redactMarketTokens),
        pluginRegistry: state.plugins?.registry === undefined ? undefined : redactMarketTokens(state.plugins.registry),
        pluginFallbackRegistries: state.plugins?.fallbackRegistries?.map(redactMarketTokens),
        requiredPlugins: state.plugins?.required?.map(plugin => plugin.spec),
        blockedPlugins: state.plugins?.blocked,
        skills: state.skills?.map(skill => skill.name),
        mcps: state.mcp?.map(server => server.name),
        deniedTools: state.tools?.deny,
        agentRuntime: state.agentRuntime === undefined ? undefined : {
          python: state.agentRuntime.python ?? 'bundled',
          packages: Object.fromEntries(
            Object.entries(state.agentRuntime.packages ?? {}).map(([plat, spec]) => [
              plat,
              {
                sha256: spec?.sha256,
                ...spec?.url !== undefined && { urlHost: (() => { try { return new URL(spec.url).host } catch { return 'invalid' } })() },
              },
            ]),
          ),
        },
      },
    }
  }

  return { status, diagnostics }
}
