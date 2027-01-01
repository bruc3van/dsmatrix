import {
  createInitialWorkbenchState,
  createStore,
  isSettingsSectionTab,
  resolveSettingsSectionFromTab,
  type CapabilitiesSubTab,
  type ExecutionDispatchDraft,
  type ExecutionPresenceSnapshot,
  type ExecutionSubTab,
  type SettingsSectionId,
  type WorkbenchStoreState,
  type WorkbenchTabId,
} from './bridge-state.ts'
import type {
  CompanyPluginItemView,
  ComputerNodeItem,
  ConnectionStatus,
  CrossDeviceSessionItem,
  DesktopBridge,
  MemberWorkspaceSummaryView,
  PersonalImStatusView,
  RemoteWorkbenchApi,
  RemoteWorkbenchResult,
  SecurityGuardStateView,
  UpdateState,
} from './types.ts'

export {
  isSettingsSectionTab,
  resolveSettingsSectionFromTab,
  type CapabilitiesSubTab,
  type ExecutionDispatchDraft,
  type ExecutionPresenceSnapshot,
  type ExecutionSubTab,
  type SettingsSectionId,
  type WorkbenchStoreState,
  type WorkbenchTabId,
}

export function getDesktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const candidate = (window as unknown as { desktop?: unknown }).desktop
  if (candidate === null || typeof candidate !== 'object') return undefined
  const bridge = candidate as Partial<DesktopBridge>
  if (typeof bridge.connection?.getStatus !== 'function' || typeof bridge.update?.getStatus !== 'function') {
    return undefined
  }
  return bridge as DesktopBridge
}

function unwrapRemoteResult<T>(res: RemoteWorkbenchResult<T>): T {
  if (res !== null && typeof res === 'object' && 'ok' in res) {
    const rec = res as { ok?: unknown; value?: unknown; error?: { message?: string; code?: string } }
    if (rec.ok === true && 'value' in rec) {
      return rec.value as T
    }
    if (rec.ok === false && rec.error !== undefined && typeof rec.error === 'object') {
      throw new Error(rec.error.message ?? rec.error.code ?? 'Remote request failed')
    }
  }
  return res as T
}

export function createConcurrencyLimiter(maxConcurrent: number): <T>(task: () => Promise<T>, priority?: 'high' | 'normal') => Promise<T> {
  const limit = Math.max(1, Math.floor(maxConcurrent))
  let active = 0
  const highQueue: Array<() => void> = []
  const normalQueue: Array<() => void> = []
  const runNext = (): void => {
    if (active >= limit) return
    const next = highQueue.shift() ?? normalQueue.shift()
    if (next !== undefined) next()
  }
  return <T>(task: () => Promise<T>, priority: 'high' | 'normal' = 'normal'): Promise<T> => new Promise<T>((resolve, reject) => {
    const start = (): void => {
      active += 1
      let result: Promise<T>
      try {
        result = Promise.resolve(task())
      } catch (err) {
        active -= 1
        runNext()
        reject(err)
        return
      }
      result.then(resolve, reject).finally(() => {
        active -= 1
        runNext()
      })
    }
    if (active < limit) start()
    else if (priority === 'high') highQueue.push(start)
    else normalQueue.push(start)
  })
}

export function createRemoteWorkbenchBridge(remote: RemoteWorkbenchApi): DesktopBridge {
  const scheduleRead = createConcurrencyLimiter(2)
  let lastKnownServerOrigin: string | undefined
  const isAllowedServerUrl = (resolved: URL, requiredPathPrefix: string): boolean => {
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return false
    if (!resolved.pathname.startsWith(requiredPathPrefix)) return false
    const allowedOrigins = new Set<string>([window.location.origin])
    if (lastKnownServerOrigin !== undefined) allowedOrigins.add(lastKnownServerOrigin)
    return allowedOrigins.has(resolved.origin)
  }
  const unsupportedUpdate: UpdateState = {
    phase: 'unsupportedPlatform',
    currentVersion: '',
    info: null,
    progress: null,
    error: null,
    dismissed: true,
  }
  return {
    platform: 'web',
    versions: { electron: '', chrome: '', node: '' },
    connection: {
      restart: async () => ({ started: false, error: 'unsupported_in_web' }),
      getStatus: async () => {
        const status = unwrapRemoteResult(await remote.getStatus())
        if (typeof status.targetUrl === 'string' && status.targetUrl.trim() !== '') {
          try {
            lastKnownServerOrigin = new URL(status.targetUrl).origin
          } catch (_badTargetUrl) {
            // Keep existing origin fallback when targetUrl is non-URL.
          }
        }
        return {
          ...status,
          runtimeEnvironment: status.runtimeEnvironment ?? (status.enterprise?.webManaged === true ? 'web_managed' : 'web_cli'),
        }
      },
      enterpriseAction: async (action) => unwrapRemoteResult(await remote.enterpriseAction(action)),
      joinOrganisation: async () => ({ saved: false, error: 'unsupported_in_web' }),
      enterpriseSkills: () => scheduleRead(async () => unwrapRemoteResult(await remote.getSkills())),
      setEnterpriseSkill: async ({ id, installed }) => unwrapRemoteResult(await remote.setSkillSubscription(id, installed)),
      ...(typeof remote.listSkillSubmissions === 'function'
        ? {
            enterpriseSkillSubmissions: () => scheduleRead(async () => (
              typeof remote.listSkillSubmissions === 'function'
                ? unwrapRemoteResult(await remote.listSkillSubmissions())
                : { ok: true, submissions: [] }
            )),
          }
        : {}),
      ...(typeof remote.submitSkill === 'function'
        ? {
            submitEnterpriseSkill: async (payload) => (
              typeof remote.submitSkill === 'function'
                ? unwrapRemoteResult(await remote.submitSkill(payload))
                : { ok: false, error: 'unsupported' }
            ),
          }
        : {}),
      ...(typeof remote.withdrawSkillSubmission === 'function'
        ? {
            withdrawEnterpriseSkillSubmission: async (id) => (
              typeof remote.withdrawSkillSubmission === 'function'
                ? unwrapRemoteResult(await remote.withdrawSkillSubmission(id))
                : { ok: false, error: 'unsupported' }
            ),
          }
        : {}),
      enterpriseMcps: () => scheduleRead(async () => unwrapRemoteResult(await remote.getMcps())),
      setEnterpriseMcp: async ({ id, installed }) => unwrapRemoteResult(await remote.setMcpSubscription(id, installed)),
      enterprisePlugins: () => scheduleRead(async () => unwrapRemoteResult(await remote.getPlugins())),
      ...(typeof remote.installPlugin === 'function'
        ? {
            installEnterprisePlugin: async ({ name }) => (
              typeof remote.installPlugin === 'function'
                ? unwrapRemoteResult(await remote.installPlugin(name))
                : { installed: false, error: 'unsupported' }
            ),
          }
        : {}),
      ...(typeof remote.removePlugin === 'function'
        ? {
            removeEnterprisePlugin: async ({ name }) => (
              typeof remote.removePlugin === 'function'
                ? unwrapRemoteResult(await remote.removePlugin(name))
                : { removed: false, error: 'unsupported' }
            ),
          }
        : {}),
      ...(typeof remote.installAllPlugins === 'function'
        ? {
            installAllEnterprisePlugins: async () => (
              typeof remote.installAllPlugins === 'function'
                ? unwrapRemoteResult(await remote.installAllPlugins())
                : { ok: false, attempted: 0, succeeded: 0, failed: 0, errors: ['unsupported'] }
            ),
          }
        : {}),
      enterpriseQuotas: () => scheduleRead(async () => unwrapRemoteResult(await remote.getQuotas()), 'normal'),
      enterpriseAccount: () => scheduleRead(async () => unwrapRemoteResult(await remote.getAccount()), 'normal'),
      enterpriseSessions: (options) => scheduleRead(async () => unwrapRemoteResult(await remote.listSessions(options)), 'high'),
      enterprisePreferences: () => scheduleRead(async () => unwrapRemoteResult(await remote.getPreferences()), 'normal'),
      revokeEnterpriseDevice: async (id) => unwrapRemoteResult(await remote.revokeDevice(id)),
      changeEnterprisePassword: async (payload) => unwrapRemoteResult(await remote.changePassword(payload)),
      enterpriseComputerNodes: () => scheduleRead(async () => remote.listComputerNodes ? unwrapRemoteResult(await remote.listComputerNodes()) : { ok: true, nodes: [] }, 'normal'),
      enterpriseWorkspace: () => scheduleRead(async () => remote.getWorkspace ? unwrapRemoteResult(await remote.getWorkspace()) : { ok: false, error: 'unsupported' }, 'high'),
      enterprisePersonalIm: () => scheduleRead(async () => remote.getPersonalIm ? unwrapRemoteResult(await remote.getPersonalIm()) : { ok: false, error: 'unsupported' }, 'normal'),
      createEnterpriseImBindCode: async (provider, accountId) => remote.createPersonalImBindCode ? unwrapRemoteResult(await remote.createPersonalImBindCode(provider, accountId)) : { ok: false, error: 'unsupported' },
      startEnterpriseWeixinQr: async () => remote.startPersonalWeixinQr ? unwrapRemoteResult(await remote.startPersonalWeixinQr()) : { ok: false, error: 'unsupported' },
      pollEnterpriseWeixinQr: async (qrId) => remote.pollPersonalWeixinQr ? unwrapRemoteResult(await remote.pollPersonalWeixinQr(qrId)) : { ok: false, error: 'unsupported' },
      unbindEnterpriseImAccount: async (accountId) => remote.unbindPersonalImAccount ? unwrapRemoteResult(await remote.unbindPersonalImAccount(accountId)) : { ok: false, error: 'unsupported' },
      enterpriseSchedules: (options) => scheduleRead(async () => remote.listSchedules ? unwrapRemoteResult(await remote.listSchedules(options)) : { ok: true, schedules: [], ownedServiceJobs: [] }, 'high'),
      enterpriseRuns: (status, options) => scheduleRead(async () => remote.listRuns ? unwrapRemoteResult(await remote.listRuns(status, options)) : { ok: true, runs: [], ownedServiceRuns: [] }, 'high'),
      enterpriseRunDetail: (runId, options) => scheduleRead(async () => remote.getRunDetail ? unwrapRemoteResult(await remote.getRunDetail(runId, options)) : { ok: false, error: 'unsupported' }, 'high'),
      createEnterpriseRun: async (payload) => remote.createRun ? unwrapRemoteResult(await remote.createRun(payload)) : { ok: false, error: 'unsupported' },
      cancelEnterpriseRun: async (runId, reason) => remote.cancelRun ? unwrapRemoteResult(await remote.cancelRun(runId, reason)) : { ok: false, error: 'unsupported' },
      enterpriseApprovals: (status, options) => scheduleRead(async () => remote.listApprovals ? unwrapRemoteResult(await remote.listApprovals(status, options)) : { ok: true, approvals: [] }, 'high'),
      decideEnterpriseApproval: async (id, payload) => remote.decideApproval ? unwrapRemoteResult(await remote.decideApproval(id, payload)) : { ok: false, error: 'unsupported' },
      enterpriseApprovalScreenshot: (id) => scheduleRead(async () => remote.getApprovalScreenshot ? unwrapRemoteResult(await remote.getApprovalScreenshot(id)) : { ok: true, dataUrl: null }, 'high'),
      openEnterpriseTakeoverVnc: async (approvalId) => {
        if (!remote.requestVncTicket) return { ok: false, error: 'unsupported' }
        const ticket = unwrapRemoteResult(await remote.requestVncTicket(approvalId))
        if (!ticket.ok || typeof ticket.url !== 'string') {
          return { ok: false, error: ticket.error ?? 'unavailable' }
        }
        let resolved: URL
        try {
          resolved = new URL(ticket.url, lastKnownServerOrigin ?? window.location.origin)
        } catch (_badUrl) {
          // Reject malformed VNC launch URLs.
          return { ok: false, error: 'invalid_vnc_url' }
        }
        if (!isAllowedServerUrl(resolved, '/v1/computer-nodes/')) {
          return { ok: false, error: 'invalid_vnc_url' }
        }
        window.open(resolved.href, '_blank', 'noopener,noreferrer')
        return { ok: true }
      },
      downloadEnterpriseRunArtifact: async (artifactId) => {
        if (!remote.requestArtifactDownloadTicket) return { ok: false, error: 'unsupported' }
        const ticket = unwrapRemoteResult(await remote.requestArtifactDownloadTicket(artifactId))
        if (!ticket.ok || typeof ticket.url !== 'string') {
          return { ok: false, error: ticket.error ?? 'unavailable' }
        }
        let resolved: URL
        try {
          resolved = new URL(ticket.url, lastKnownServerOrigin ?? window.location.origin)
        } catch (_badUrl) {
          // Reject malformed artifact download URLs.
          return { ok: false, error: 'invalid_artifact_url' }
        }
        if (!isAllowedServerUrl(resolved, '/v1/artifacts/')) {
          return { ok: false, error: 'invalid_artifact_url' }
        }
        window.open(resolved.href, '_blank', 'noopener,noreferrer')
        return { ok: true }
      },
      setBundledMarketEnabled: async () => ({ enabled: false }),
    },
    security: {
      getState: async (): Promise<SecurityGuardStateView> => unwrapRemoteResult(await remote.getSecurityState()),
      updateLocal: async () => ({ ok: false, error: 'managed_by_organisation' }),
    },
    update: {
      getStatus: async () => unsupportedUpdate,
      check: async () => ({ hasUpdate: false }),
      install: async () => ({ started: false, error: 'unsupported_in_web' }),
      dismiss: async () => {},
    },
  }
}

export function createWorkbenchController(bridge: DesktopBridge) {
  const store = createStore<WorkbenchStoreState>(createInitialWorkbenchState())

  let disposed = false
  let updateGeneration = 0
  let settingsSectionUserSelected = false

  interface ResourceLoader<T> {
    run(work: (isCurrent: () => boolean) => Promise<T>): Promise<T>
    invalidate(): void
  }

  const createResourceLoader = <T>(): ResourceLoader<T> => {
    let generation = 0
    let inFlight: Promise<T> | null = null
    return {
      run(work): Promise<T> {
        if (inFlight !== null) return inFlight
        const gen = ++generation
        const task = work(() => !disposed && gen === generation).finally(() => {
          if (inFlight === task) inFlight = null
        })
        inFlight = task
        return task
      },
      invalidate(): void {
        generation += 1
        inFlight = null
      },
    }
  }

  const statusLoader = createResourceLoader<ConnectionStatus | null>()
  const skillsLoader = createResourceLoader<void>()
  const submissionsLoader = createResourceLoader<void>()
  const mcpsLoader = createResourceLoader<void>()
  const pluginsLoader = createResourceLoader<void>()
  const quotasLoader = createResourceLoader<void>()
  const accountLoader = createResourceLoader<void>()
  const workspaceLoader = createResourceLoader<void>()
  const sessionsLoader = createResourceLoader<void>()
  const nodesLoader = createResourceLoader<void>()
  const personalImLoader = createResourceLoader<void>()
  const executionPresenceLoader = createResourceLoader<void>()

  const invalidateEnterpriseLoaders = (): void => {
    skillsLoader.invalidate()
    submissionsLoader.invalidate()
    mcpsLoader.invalidate()
    pluginsLoader.invalidate()
    quotasLoader.invalidate()
    accountLoader.invalidate()
    workspaceLoader.invalidate()
    sessionsLoader.invalidate()
    nodesLoader.invalidate()
    personalImLoader.invalidate()
    executionPresenceLoader.invalidate()
  }

  const resetEnterpriseResourceCache = (): void => {
    invalidateEnterpriseLoaders()
    settingsSectionUserSelected = false
    store.patch({
      settingsSection: 'general',
      dispatchDraft: null,
      focusedRunId: null,
      skills: [], skillsLoading: false, skillsLoaded: false, skillsError: null,
      mcps: [], mcpsLoading: false, mcpsLoaded: false, mcpsError: null,
      plugins: [], pluginsLoading: false, pluginsLoaded: false, pluginsError: null,
      quotas: [], quotasLoading: false, quotasLoaded: false, quotasError: null,
      account: null, accountLoading: false, accountError: null,
      workspaceSummary: null,
      sessionsCatalog: [], sessionsCatalogLoading: false, sessionsCatalogLoaded: false,
      computerNodes: [], computerNodesLoaded: false,
      personalIm: null, personalImLoaded: false,
      executionPresence: {
        loaded: false,
        pendingApprovals: 0,
        totalRuns: 0,
        totalOwnedServiceRuns: 0,
        totalSchedules: 0,
        totalOwnedServiceJobs: 0,
      },
      skillSubmissions: [], skillSubmissionsLoaded: false,
      knowledgeSyncing: false, knowledgeAuthError: null, knowledgeSpaces: [], knowledgeCreationPolicy: null,
    })
  }

  const refreshStatus = (): Promise<ConnectionStatus | null> =>
    statusLoader.run(async (isCurrent) => {
      try {
        const next = await bridge.connection.getStatus()
        if (!isCurrent()) return null
        store.patch({ status: next, statusError: null })
        return next
      } catch (error) {
        if (!isCurrent()) return null
        store.patch({ statusError: error instanceof Error ? error.message : String(error) })
        return null
      }
    })

  const refreshUpdate = async (): Promise<void> => {
    const gen = ++updateGeneration
    try {
      const next = await bridge.update.getStatus()
      if (disposed) return
      if (gen === updateGeneration) {
        store.patch({ update: next })
        return
      }
      const current = store.getSnapshot().update
      if (
        current !== null
        && current.info !== null
        && current.info.notes === undefined
        && next?.info !== null
        && next?.info !== undefined
        && current.info.availableVersion === next.info.availableVersion
        && next.info.notes !== undefined
      ) {
        store.patch({ update: { ...current, info: { ...current.info, notes: next.info.notes } } })
      }
    } catch {
      /* Update status stays optional; button remains clickable for manual check. */
    }
  }

  const loadSkills = (): Promise<void> =>
    skillsLoader.run(async (isCurrent) => {
      store.patch({ skillsLoading: true, skillsError: null })
      try {
        const res = await bridge.connection.enterpriseSkills()
        if (!isCurrent()) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load company skills')
        store.patch({ skills: res.skills ?? [], skillsLoading: false, skillsLoaded: true, skillsError: null })
      } catch (error) {
        if (!isCurrent()) return
        store.patch({ skillsLoading: false, skillsError: error instanceof Error ? error.message : String(error) })
      }
    })

  const loadMcps = (): Promise<void> =>
    mcpsLoader.run(async (isCurrent) => {
      store.patch({ mcpsLoading: true, mcpsError: null })
      try {
        const res = await bridge.connection.enterpriseMcps()
        if (!isCurrent()) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load company MCP servers')
        store.patch({ mcps: res.mcps ?? [], mcpsLoading: false, mcpsLoaded: true, mcpsError: null })
      } catch (error) {
        if (!isCurrent()) return
        store.patch({ mcpsLoading: false, mcpsError: error instanceof Error ? error.message : String(error) })
      }
    })

  const loadPlugins = async (): Promise<void> => {
    if (typeof bridge.connection.enterprisePlugins !== 'function') {
      store.patch({ plugins: [], pluginsLoading: false, pluginsLoaded: true, pluginsError: null })
      return
    }
    return pluginsLoader.run(async (isCurrent) => {
      store.patch({ pluginsLoading: true, pluginsError: null })
      try {
        const res = await bridge.connection.enterprisePlugins?.()
        if (res === undefined || !isCurrent()) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load company plugins')
        store.patch({ plugins: res.plugins ?? [], pluginsLoading: false, pluginsLoaded: true, pluginsError: null })
      } catch (error) {
        if (!isCurrent()) return
        store.patch({ pluginsLoading: false, pluginsError: error instanceof Error ? error.message : String(error) })
      }
    })
  }

  const applyPluginsSnapshot = (plugins: CompanyPluginItemView[]): void => {
    pluginsLoader.invalidate()
    store.patch({ plugins, pluginsLoading: false, pluginsLoaded: true, pluginsError: null })
  }

  const loadQuotas = async (): Promise<void> => {
    const ent = store.getSnapshot().status?.enterprise
    if (ent?.mode !== 'server' || ent.user === undefined) return
    return quotasLoader.run(async (isCurrent) => {
      store.patch({ quotasLoading: true, quotasError: null })
      try {
        const res = await bridge.connection.enterpriseQuotas()
        if (!isCurrent()) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load quotas')
        store.patch({
          quotas: res.quotas ?? [],
          quotasTimeZone: res.timeZone ?? 'UTC',
          quotasLoading: false,
          quotasLoaded: true,
          quotasError: null,
        })
      } catch (error) {
        if (!isCurrent()) return
        store.patch({ quotasLoading: false, quotasError: error instanceof Error ? error.message : String(error) })
      }
    })
  }

  const loadAccount = async (): Promise<void> => {
    if (typeof bridge.connection.enterpriseAccount !== 'function') return
    return accountLoader.run(async (isCurrent) => {
      store.patch({ accountLoading: true, accountError: null })
      try {
        const res = await bridge.connection.enterpriseAccount?.()
        if (res === undefined || !isCurrent()) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load account info')
        store.patch({ account: res.account ?? null, accountLoading: false, accountError: null })
      } catch (error) {
        if (!isCurrent()) return
        store.patch({ accountLoading: false, accountError: error instanceof Error ? error.message : String(error) })
      }
    })
  }

  const loadSkillSubmissions = async (): Promise<void> => {
    if (typeof bridge.connection.enterpriseSkillSubmissions !== 'function') return
    return submissionsLoader.run(async (isCurrent) => {
      let res: Awaited<ReturnType<NonNullable<DesktopBridge['connection']['enterpriseSkillSubmissions']>>> | undefined
      try {
        res = await bridge.connection.enterpriseSkillSubmissions?.()
      } catch (_submissionsUnsupported) {
        // Submissions stay optional when talking to an older server.
        return
      }
      if (res === undefined || !isCurrent()) return
      if (res.ok) {
        store.patch({ skillSubmissions: res.submissions ?? [], skillSubmissionsLoaded: true })
      }
    })
  }

  const loadSessionsCatalog = async (): Promise<void> => {
    if (typeof bridge.connection.enterpriseSessions !== 'function') return
    return sessionsLoader.run(async (isCurrent) => {
      store.patch({ sessionsCatalogLoading: true })
      let res: { ok: boolean; sessions?: CrossDeviceSessionItem[]; error?: string } | undefined
      try {
        res = await bridge.connection.enterpriseSessions?.()
      } catch (_sessionsUnavailable) {
        // Cross-device session catalog stays optional on older servers or local-only hosts.
        if (isCurrent()) store.patch({ sessionsCatalogLoading: false })
        return
      }
      if (res === undefined || !isCurrent()) return
      if (res.ok) {
        store.patch({
          sessionsCatalog: Array.isArray(res.sessions) ? res.sessions : [],
          sessionsCatalogLoading: false,
          sessionsCatalogLoaded: true,
        })
      } else {
        store.patch({ sessionsCatalogLoading: false })
      }
    })
  }

  const loadWorkspaceSummary = async (): Promise<void> => {
    const snap = store.getSnapshot().status
    const ent = snap?.enterprise
    if (
      ent?.mode !== 'server'
      || ent.user === undefined
      || snap?.runtimeEnvironment !== 'web_managed'
      || typeof bridge.connection.enterpriseWorkspace !== 'function'
    ) {
      workspaceLoader.invalidate()
      if (store.getSnapshot().workspaceSummary !== null) {
        store.patch({ workspaceSummary: null })
      }
      return
    }
    return workspaceLoader.run(async (isCurrent) => {
      let res: { ok: boolean; workspace?: MemberWorkspaceSummaryView | null; error?: string } | undefined
      try {
        res = await bridge.connection.enterpriseWorkspace?.()
      } catch (_workspaceUnavailable) {
        // Workspace summary stays optional on older servers or non-web_managed hosts.
        return
      }
      if (res === undefined || !isCurrent()) return
      if (res.ok) {
        store.patch({ workspaceSummary: res.workspace ?? null })
      }
    })
  }

  const loadComputerNodes = async (): Promise<void> => {
    if (typeof bridge.connection.enterpriseComputerNodes !== 'function') {
      store.patch({ computerNodes: [], computerNodesLoaded: true })
      return
    }
    return nodesLoader.run(async (isCurrent) => {
      let res: { ok: boolean; nodes?: ComputerNodeItem[]; error?: string } | undefined
      try {
        res = await bridge.connection.enterpriseComputerNodes?.()
      } catch (_nodesUnavailable) {
        // Computer nodes stay optional on older servers.
        if (isCurrent()) store.patch({ computerNodesLoaded: true })
        return
      }
      if (res === undefined || !isCurrent()) return
      store.patch({
        computerNodes: res.ok && Array.isArray(res.nodes) ? res.nodes : [],
        computerNodesLoaded: true,
      })
    })
  }

  const loadPersonalIm = async (): Promise<void> => {
    if (typeof bridge.connection.enterprisePersonalIm !== 'function') {
      personalImLoader.invalidate()
      store.patch({ personalIm: null, personalImLoaded: true })
      return
    }
    return personalImLoader.run(async (isCurrent) => {
      let res: { ok: boolean; im?: PersonalImStatusView; error?: string } | undefined
      try {
        res = await bridge.connection.enterprisePersonalIm?.()
      } catch (_imUnavailable) {
        // Personal IM status stays optional when disabled or unsupported.
        if (isCurrent()) store.patch({ personalIm: null, personalImLoaded: true })
        return
      }
      if (res === undefined || !isCurrent()) return
      store.patch({
        personalIm: res.ok && res.im !== undefined ? res.im : null,
        personalImLoaded: true,
      })
    })
  }

  const loadExecutionPresence = async (): Promise<void> => {
    const ent = store.getSnapshot().status?.enterprise
    if (ent?.mode !== 'server' || ent.user === undefined) return
    return executionPresenceLoader.run(async (isCurrent) => {
      const [runsRes, approvalsRes, schedRes] = await Promise.all([
        typeof bridge.connection.enterpriseRuns === 'function'
          ? bridge.connection.enterpriseRuns(undefined, { limit: 1 }).catch(() => ({ ok: false as const }))
          : Promise.resolve({ ok: false as const }),
        typeof bridge.connection.enterpriseApprovals === 'function'
          ? bridge.connection.enterpriseApprovals('pending', { limit: 20, sort: 'expires_asc' }).catch(() => ({ ok: false as const }))
          : Promise.resolve({ ok: false as const }),
        typeof bridge.connection.enterpriseSchedules === 'function'
          ? bridge.connection.enterpriseSchedules({ limit: 1 }).catch(() => ({ ok: false as const }))
          : Promise.resolve({ ok: false as const }),
      ])
      if (!isCurrent()) return
      const prev = store.getSnapshot().executionPresence
      const anyOk = runsRes.ok || approvalsRes.ok || schedRes.ok
      store.patch({
        executionPresence: {
          loaded: prev.loaded || anyOk,
          pendingApprovals: approvalsRes.ok && Array.isArray(approvalsRes.approvals) ? approvalsRes.approvals.length : prev.pendingApprovals,
          totalRuns: runsRes.ok && Array.isArray(runsRes.runs) ? runsRes.runs.length : prev.totalRuns,
          totalOwnedServiceRuns: runsRes.ok && Array.isArray(runsRes.ownedServiceRuns) ? runsRes.ownedServiceRuns.length : prev.totalOwnedServiceRuns,
          totalSchedules: schedRes.ok && Array.isArray(schedRes.schedules) ? schedRes.schedules.length : prev.totalSchedules,
          totalOwnedServiceJobs: schedRes.ok && Array.isArray(schedRes.ownedServiceJobs) ? schedRes.ownedServiceJobs.length : prev.totalOwnedServiceJobs,
        },
      })
    })
  }

  const setExecutionPresence = (next: ExecutionPresenceSnapshot): void => {
    executionPresenceLoader.invalidate()
    store.patch({ executionPresence: next })
  }

  const updatePendingApprovalsCount = (count: number): void => {
    executionPresenceLoader.invalidate()
    const prev = store.getSnapshot().executionPresence
    store.patch({ executionPresence: { ...prev, loaded: true, pendingApprovals: count } })
  }

  const reloadEnterpriseExtras = async (): Promise<void> => {
    nodesLoader.invalidate()
    personalImLoader.invalidate()
    workspaceLoader.invalidate()
    executionPresenceLoader.invalidate()
    await Promise.all([
      loadComputerNodes(),
      loadPersonalIm(),
      loadWorkspaceSummary(),
      loadExecutionPresence(),
    ])
  }

  const loadEnterpriseResources = async (): Promise<void> => {
    const snap = store.getSnapshot().status
    const ent = snap?.enterprise
    if (ent === undefined || ent.mode === 'personal') return
    if (ent.mode === 'file') {
      await Promise.all([loadSkills(), loadMcps(), loadPlugins()])
      return
    }
    if (ent.mode === 'server' && ent.user !== undefined) {
      await Promise.all([
        loadWorkspaceSummary(),
        loadSessionsCatalog(),
        loadSkills(),
        loadMcps(),
        loadPlugins(),
        loadQuotas(),
        loadAccount(),
        loadSkillSubmissions(),
        loadComputerNodes(),
        loadPersonalIm(),
        loadExecutionPresence(),
      ])
    }
  }

  const setActiveTab = (tab: WorkbenchTabId): void => {
    const snap = store.getSnapshot()
    const ent = snap.status?.enterprise
    const isEnterprise = ent !== undefined && ent.mode !== 'personal'

    if (tab === 'skills' || tab === 'mcps' || tab === 'plugins') {
      store.patch({ activeTab: 'capabilities', capabilitiesSubTab: tab, quotaHighlightEpoch: 0 })
      if (tab === 'plugins') void loadPlugins()
      return
    }
    if (tab === 'capabilities') {
      store.patch({ activeTab: 'capabilities', quotaHighlightEpoch: 0 })
      void loadPlugins()
      return
    }
    if (tab === 'quotas') {
      store.patch({ activeTab: 'overview', quotaHighlightEpoch: snap.quotaHighlightEpoch + 1 })
      void loadQuotas()
      return
    }
    if (isSettingsSectionTab(tab)) {
      const nextSection = resolveSettingsSectionFromTab(tab, snap.settingsSection)
      settingsSectionUserSelected = true
      store.patch({
        activeTab: isEnterprise ? 'client' : nextSection,
        settingsSection: nextSection,
        quotaHighlightEpoch: 0,
      })
      return
    }
    if (tab === 'client' && isEnterprise && !settingsSectionUserSelected) {
      store.patch({ activeTab: 'client', settingsSection: 'account', quotaHighlightEpoch: 0 })
      return
    }
    store.patch({ activeTab: tab, quotaHighlightEpoch: 0 })
    if (tab === 'overview') {
      void loadQuotas()
      void loadWorkspaceSummary()
      void loadExecutionPresence()
    }
  }

  const setSettingsSection = (section: SettingsSectionId): void => {
    const ent = store.getSnapshot().status?.enterprise
    const isEnterprise = ent !== undefined && ent.mode !== 'personal'
    settingsSectionUserSelected = true
    store.patch({
      settingsSection: section,
      activeTab: isEnterprise ? 'client' : section,
      quotaHighlightEpoch: 0,
    })
  }

  const setCapabilitiesSubTab = (subTab: CapabilitiesSubTab): void => {
    store.patch({ activeTab: 'capabilities', capabilitiesSubTab: subTab, quotaHighlightEpoch: 0 })
    if (subTab === 'plugins') {
      void loadPlugins()
    }
  }

  const clearQuotaHighlight = (expectedEpoch?: number): void => {
    const current = store.getSnapshot().quotaHighlightEpoch
    if (current === 0) return
    if (expectedEpoch !== undefined && current !== expectedEpoch) return
    store.patch({ quotaHighlightEpoch: 0 })
  }

  const setSidebarPinned = (pinned: boolean): void => {
    if (store.getSnapshot().sidebarPinned !== pinned) {
      store.patch({ sidebarPinned: pinned })
    }
  }

  const setExecutionSubTab = (subTab: ExecutionSubTab): void => {
    store.patch({ activeTab: 'execution', executionSubTab: subTab, quotaHighlightEpoch: 0 })
  }

  const openExecutionDispatch = (draft: ExecutionDispatchDraft): void => {
    store.patch({
      activeTab: 'execution',
      executionSubTab: 'tasks',
      dispatchDraft: draft,
      quotaHighlightEpoch: 0,
    })
  }

  const clearExecutionDispatchDraft = (): void => {
    if (store.getSnapshot().dispatchDraft !== null) {
      store.patch({ dispatchDraft: null })
    }
  }

  const focusExecutionRun = (runId: string): void => {
    store.patch({
      activeTab: 'execution',
      executionSubTab: 'tasks',
      focusedRunId: runId,
      quotaHighlightEpoch: 0,
    })
  }

  const clearFocusedRun = (expectedRunId?: string): void => {
    const cur = store.getSnapshot().focusedRunId
    if (cur === null) return
    if (expectedRunId !== undefined && cur !== expectedRunId) return
    store.patch({ focusedRunId: null })
  }

  const unsubStatus = bridge.connection.subscribe?.((next) => {
    if (disposed) return
    statusLoader.invalidate()
    const prevStatus = store.getSnapshot().status
    const prevEnt = prevStatus?.enterprise
    const prevRevision = prevEnt?.revision
    const nextEnt = next.enterprise
    const enteringEnterprise = (prevEnt === undefined || prevEnt.mode === 'personal')
      && nextEnt !== undefined && nextEnt.mode !== 'personal'
    if (enteringEnterprise) {
      settingsSectionUserSelected = false
    }
    store.patch({
      status: next,
      statusError: null,
      ...(enteringEnterprise && !isSettingsSectionTab(store.getSnapshot().activeTab) ? { settingsSection: 'account' } : {}),
    })
    if (nextEnt === undefined || nextEnt.mode === 'personal') {
      if (prevEnt !== undefined && prevEnt.mode !== 'personal') {
        resetEnterpriseResourceCache()
      }
      return
    }
    if (nextEnt.mode === 'server' && nextEnt.user === undefined) {
      if (prevEnt?.user !== undefined) {
        resetEnterpriseResourceCache()
      }
      return
    }
    const modeChanged = prevEnt?.mode !== nextEnt.mode
    const userChanged = prevEnt?.user !== nextEnt.user
    const revisionChanged = nextEnt.revision !== prevRevision
    const problemsChanged = JSON.stringify(prevEnt?.problems ?? []) !== JSON.stringify(nextEnt.problems ?? [])
    const nodeModeChanged = prevStatus?.allowRemoteDispatch !== next.allowRemoteDispatch
      || prevStatus?.computerNodeMode !== next.computerNodeMode
    if (nextEnt.mode === 'file') {
      if (modeChanged || revisionChanged) {
        invalidateEnterpriseLoaders()
        void loadEnterpriseResources()
      } else if (problemsChanged) {
        pluginsLoader.invalidate()
        void loadPlugins()
      }
    } else if (nextEnt.mode === 'server' && nextEnt.user !== undefined) {
      if (userChanged && prevEnt?.user !== undefined) {
        resetEnterpriseResourceCache()
      }
      if (modeChanged || userChanged || revisionChanged) {
        invalidateEnterpriseLoaders()
        void loadEnterpriseResources()
      } else {
        if (problemsChanged) {
          pluginsLoader.invalidate()
          void loadPlugins()
        }
        if (nodeModeChanged) {
          nodesLoader.invalidate()
          void loadComputerNodes()
        }
      }
    }
  })

  const unsubUpdate = bridge.update.subscribe?.((next) => {
    if (disposed) return
    ++updateGeneration
    const prev = store.getSnapshot().update
    if (
      next !== null
      && next.info !== null
      && next.info.notes === undefined
      && prev?.info !== null
      && prev?.info !== undefined
      && prev.info.availableVersion === next.info.availableVersion
      && prev.info.notes !== undefined
    ) {
      store.patch({ update: { ...next, info: { ...next.info, notes: prev.info.notes } } })
      return
    }
    store.patch({ update: next })
  })

  const init = async (): Promise<void> => {
    const status = await refreshStatus()
    await refreshUpdate()
    if (status?.enterprise !== undefined && status.enterprise.mode !== 'personal') {
      await loadEnterpriseResources()
    }
  }

  const refreshAfterReconnect = async (): Promise<void> => {
    statusLoader.invalidate()
    invalidateEnterpriseLoaders()
    const status = await refreshStatus()
    if (status?.enterprise !== undefined && status.enterprise.mode !== 'personal') {
      await loadEnterpriseResources()
    }
  }

  return {
    bridge,
    store,
    init,
    refreshAfterReconnect,
    refreshStatus,
    refreshUpdate,
    loadSkills,
    loadSkillSubmissions,
    loadMcps,
    loadPlugins,
    applyPluginsSnapshot,
    loadQuotas,
    loadAccount,
    loadWorkspaceSummary,
    loadSessionsCatalog,
    loadComputerNodes,
    loadPersonalIm,
    loadExecutionPresence,
    setExecutionPresence,
    updatePendingApprovalsCount,
    reloadEnterpriseExtras,
    loadEnterpriseResources,
    setActiveTab,
    setSettingsSection,
    setCapabilitiesSubTab,
    setExecutionSubTab,
    openExecutionDispatch,
    clearExecutionDispatchDraft,
    clearQuotaHighlight,
    focusExecutionRun,
    clearFocusedRun,
    setSidebarPinned,
    dispose: (): void => {
      disposed = true
      statusLoader.invalidate()
      invalidateEnterpriseLoaders()
      unsubStatus?.()
      unsubUpdate?.()
    },
  }
}

export type WorkbenchController = ReturnType<typeof createWorkbenchController>
