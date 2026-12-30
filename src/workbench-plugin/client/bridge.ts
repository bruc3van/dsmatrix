import type {
  CompanyMcpItem,
  CompanyPluginItemView,
  CompanyQuotaItem,
  CompanySkillItem,
  CompanySkillSubmissionItem,
  ConnectionStatus,
  CrossDeviceSessionItem,
  DesktopBridge,
  EnterpriseAccountOverview,
  MemberWorkspaceSummaryView,
  RemoteWorkbenchApi,
  RemoteWorkbenchResult,
  SecurityGuardStateView,
  SnapshotSource,
  UpdateState,
  WorkbenchKnowledgeCreationPolicy,
  WorkbenchKnowledgeSpace,
} from './types.ts'

export type SettingsSectionId = 'general' | 'security' | 'runtime' | 'account' | 'diagnostics' | 'updates'

export type CapabilitiesSubTab = 'all' | 'skills' | 'mcps' | 'plugins'

export type ExecutionSubTab = 'tasks' | 'nodes' | 'im'

export interface ExecutionDispatchDraft {
  deviceId: string
  sessionId: string
}

export type WorkbenchTabId =
  | 'overview'
  | 'capabilities'
  | 'skills'
  | 'mcps'
  | 'plugins'
  | 'knowledge'
  | 'execution'
  | 'quotas'
  | 'client'
  | 'connection'
  | 'general'
  | 'security'
  | 'runtime'
  | 'account'
  | 'enterprise'
  | 'diagnostics'
  | 'updates'

export function resolveSettingsSectionFromTab(tab: WorkbenchTabId, fallback: SettingsSectionId): SettingsSectionId {
  switch (tab) {
    case 'connection':
    case 'general':
      return 'general'
    case 'security':
      return 'security'
    case 'runtime':
      return 'runtime'
    case 'enterprise':
    case 'account':
      return 'account'
    case 'diagnostics':
      return 'diagnostics'
    case 'updates':
      return 'updates'
    default:
      return fallback
  }
}

export function isSettingsSectionTab(tab: WorkbenchTabId): boolean {
  return tab === 'connection'
    || tab === 'general'
    || tab === 'security'
    || tab === 'runtime'
    || tab === 'enterprise'
    || tab === 'account'
    || tab === 'diagnostics'
    || tab === 'updates'
}

export interface WorkbenchStoreState {
  status: ConnectionStatus | null
  statusError: string | null
  update: UpdateState | null
  activeTab: WorkbenchTabId
  settingsSection: SettingsSectionId
  capabilitiesSubTab: CapabilitiesSubTab
  executionSubTab: ExecutionSubTab
  dispatchDraft: ExecutionDispatchDraft | null
  focusedRunId: string | null
  quotaHighlightEpoch: number
  sidebarPinned: boolean
  skills: CompanySkillItem[]
  skillsLoading: boolean
  skillsLoaded: boolean
  skillsError: string | null
  skillSubmissions: CompanySkillSubmissionItem[]
  skillSubmissionsLoaded: boolean
  mcps: CompanyMcpItem[]
  mcpsLoading: boolean
  mcpsLoaded: boolean
  mcpsError: string | null
  plugins: CompanyPluginItemView[]
  pluginsLoading: boolean
  pluginsLoaded: boolean
  pluginsError: string | null
  quotas: CompanyQuotaItem[]
  quotasTimeZone: string
  quotasLoading: boolean
  quotasLoaded: boolean
  quotasError: string | null
  account: EnterpriseAccountOverview | null
  accountLoading: boolean
  accountError: string | null
  workspaceSummary: MemberWorkspaceSummaryView | null
  sessionsCatalog: CrossDeviceSessionItem[]
  sessionsCatalogLoading: boolean
  sessionsCatalogLoaded: boolean
  knowledgeAvailable: boolean
  knowledgeSyncing: boolean
  knowledgeAuthError: string | null
  knowledgeSpaces: WorkbenchKnowledgeSpace[]
  knowledgeCreationPolicy: WorkbenchKnowledgeCreationPolicy | null
}

function createStore<T>(initial: T): SnapshotSource<T> & { set(next: T): void; patch(partial: Partial<T>): void } {
  let value = initial
  const listeners = new Set<() => void>()
  const set = (next: T): void => {
    if (Object.is(value, next)) return
    value = next
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set,
    patch: (partial) => {
      set({ ...value, ...partial })
    },
  }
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

export function createRemoteWorkbenchBridge(remote: RemoteWorkbenchApi): DesktopBridge {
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
      enterpriseSkills: async () => unwrapRemoteResult(await remote.getSkills()),
      setEnterpriseSkill: async ({ id, installed }) => unwrapRemoteResult(await remote.setSkillSubscription(id, installed)),
      ...(typeof remote.listSkillSubmissions === 'function'
        ? {
            enterpriseSkillSubmissions: async () => (
              typeof remote.listSkillSubmissions === 'function'
                ? unwrapRemoteResult(await remote.listSkillSubmissions())
                : { ok: true, submissions: [] }
            ),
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
      enterpriseMcps: async () => unwrapRemoteResult(await remote.getMcps()),
      setEnterpriseMcp: async ({ id, installed }) => unwrapRemoteResult(await remote.setMcpSubscription(id, installed)),
      enterprisePlugins: async () => unwrapRemoteResult(await remote.getPlugins()),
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
      enterpriseQuotas: async () => unwrapRemoteResult(await remote.getQuotas()),
      enterpriseAccount: async () => unwrapRemoteResult(await remote.getAccount()),
      enterpriseSessions: async () => unwrapRemoteResult(await remote.listSessions()),
      enterprisePreferences: async () => unwrapRemoteResult(await remote.getPreferences()),
      revokeEnterpriseDevice: async (id) => unwrapRemoteResult(await remote.revokeDevice(id)),
      changeEnterprisePassword: async (payload) => unwrapRemoteResult(await remote.changePassword(payload)),
      enterpriseComputerNodes: async () => remote.listComputerNodes ? unwrapRemoteResult(await remote.listComputerNodes()) : { ok: true, nodes: [] },
      enterpriseWorkspace: async () => remote.getWorkspace ? unwrapRemoteResult(await remote.getWorkspace()) : { ok: false, error: 'unsupported' },
      enterprisePersonalIm: async () => remote.getPersonalIm ? unwrapRemoteResult(await remote.getPersonalIm()) : { ok: false, error: 'unsupported' },
      createEnterpriseImBindCode: async (provider, accountId) => remote.createPersonalImBindCode ? unwrapRemoteResult(await remote.createPersonalImBindCode(provider, accountId)) : { ok: false, error: 'unsupported' },
      startEnterpriseWeixinQr: async () => remote.startPersonalWeixinQr ? unwrapRemoteResult(await remote.startPersonalWeixinQr()) : { ok: false, error: 'unsupported' },
      pollEnterpriseWeixinQr: async (qrId) => remote.pollPersonalWeixinQr ? unwrapRemoteResult(await remote.pollPersonalWeixinQr(qrId)) : { ok: false, error: 'unsupported' },
      unbindEnterpriseImAccount: async (accountId) => remote.unbindPersonalImAccount ? unwrapRemoteResult(await remote.unbindPersonalImAccount(accountId)) : { ok: false, error: 'unsupported' },
      enterpriseSchedules: async (options) => remote.listSchedules ? unwrapRemoteResult(await remote.listSchedules(options)) : { ok: true, schedules: [], ownedServiceJobs: [] },
      enterpriseRuns: async (status) => remote.listRuns ? unwrapRemoteResult(await remote.listRuns(status)) : { ok: true, runs: [], ownedServiceRuns: [] },
      enterpriseRunDetail: async (runId, options) => remote.getRunDetail ? unwrapRemoteResult(await remote.getRunDetail(runId, options)) : { ok: false, error: 'unsupported' },
      createEnterpriseRun: async (payload) => remote.createRun ? unwrapRemoteResult(await remote.createRun(payload)) : { ok: false, error: 'unsupported' },
      cancelEnterpriseRun: async (runId, reason) => remote.cancelRun ? unwrapRemoteResult(await remote.cancelRun(runId, reason)) : { ok: false, error: 'unsupported' },
      enterpriseApprovals: async (status) => remote.listApprovals ? unwrapRemoteResult(await remote.listApprovals(status)) : { ok: true, approvals: [] },
      decideEnterpriseApproval: async (id, payload) => remote.decideApproval ? unwrapRemoteResult(await remote.decideApproval(id, payload)) : { ok: false, error: 'unsupported' },
      enterpriseApprovalScreenshot: async (id) => remote.getApprovalScreenshot ? unwrapRemoteResult(await remote.getApprovalScreenshot(id)) : { ok: true, dataUrl: null },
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
  const store = createStore<WorkbenchStoreState>({
    status: null,
    statusError: null,
    update: null,
    activeTab: 'overview',
    settingsSection: 'general',
    capabilitiesSubTab: 'all',
    executionSubTab: 'tasks',
    dispatchDraft: null,
    focusedRunId: null,
    quotaHighlightEpoch: 0,
    sidebarPinned: true,
    skills: [],
    skillsLoading: false,
    skillsLoaded: false,
    skillsError: null,
    skillSubmissions: [],
    skillSubmissionsLoaded: false,
    mcps: [],
    mcpsLoading: false,
    mcpsLoaded: false,
    mcpsError: null,
    plugins: [],
    pluginsLoading: false,
    pluginsLoaded: false,
    pluginsError: null,
    quotas: [],
    quotasTimeZone: 'UTC',
    quotasLoading: false,
    quotasLoaded: false,
    quotasError: null,
    account: null,
    accountLoading: false,
    accountError: null,
    workspaceSummary: null,
    sessionsCatalog: [],
    sessionsCatalogLoading: false,
    sessionsCatalogLoaded: false,
    knowledgeAvailable: false,
    knowledgeSyncing: false,
    knowledgeAuthError: null,
    knowledgeSpaces: [],
    knowledgeCreationPolicy: null,
  })

  let disposed = false
  let updateGeneration = 0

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

  const resetEnterpriseResourceCache = (): void => {
    skillsLoader.invalidate()
    submissionsLoader.invalidate()
    mcpsLoader.invalidate()
    pluginsLoader.invalidate()
    quotasLoader.invalidate()
    accountLoader.invalidate()
    workspaceLoader.invalidate()
    sessionsLoader.invalidate()
    store.patch({
      skills: [], skillsLoading: false, skillsLoaded: false, skillsError: null,
      mcps: [], mcpsLoading: false, mcpsLoaded: false, mcpsError: null,
      plugins: [], pluginsLoading: false, pluginsLoaded: false, pluginsError: null,
      quotas: [], quotasLoading: false, quotasLoaded: false, quotasError: null,
      account: null, accountLoading: false, accountError: null,
      workspaceSummary: null,
      sessionsCatalog: [], sessionsCatalogLoading: false, sessionsCatalogLoaded: false,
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
        loadSkills(),
        loadMcps(),
        loadPlugins(),
        loadQuotas(),
        loadAccount(),
        loadWorkspaceSummary(),
        loadSkillSubmissions(),
        loadSessionsCatalog(),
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
      store.patch({
        activeTab: isEnterprise ? 'client' : nextSection,
        settingsSection: nextSection,
        quotaHighlightEpoch: 0,
      })
      return
    }
    store.patch({ activeTab: tab, quotaHighlightEpoch: 0 })
    if (tab === 'overview') {
      void loadQuotas()
      void loadWorkspaceSummary()
    }
  }

  const setSettingsSection = (section: SettingsSectionId): void => {
    const ent = store.getSnapshot().status?.enterprise
    const isEnterprise = ent !== undefined && ent.mode !== 'personal'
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
    const prevEnt = store.getSnapshot().status?.enterprise
    const prevRevision = prevEnt?.revision
    const nextEnt = next.enterprise
    store.patch({ status: next, statusError: null })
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
    const problemsChanged = JSON.stringify(prevEnt?.problems ?? []) !== JSON.stringify(nextEnt.problems ?? [])
    if (nextEnt.mode === 'file') {
      if (modeChanged || nextEnt.revision !== prevRevision) void loadEnterpriseResources()
      else if (problemsChanged) void loadPlugins()
    } else if (nextEnt.mode === 'server' && nextEnt.user !== undefined) {
      if (userChanged && prevEnt?.user !== undefined) {
        resetEnterpriseResourceCache()
      }
      if (modeChanged || userChanged || nextEnt.revision !== prevRevision) void loadEnterpriseResources()
      else if (problemsChanged) void loadPlugins()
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
    skillsLoader.invalidate()
    submissionsLoader.invalidate()
    mcpsLoader.invalidate()
    pluginsLoader.invalidate()
    quotasLoader.invalidate()
    accountLoader.invalidate()
    workspaceLoader.invalidate()
    sessionsLoader.invalidate()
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
      skillsLoader.invalidate()
      submissionsLoader.invalidate()
      mcpsLoader.invalidate()
      pluginsLoader.invalidate()
      quotasLoader.invalidate()
      accountLoader.invalidate()
      workspaceLoader.invalidate()
      sessionsLoader.invalidate()
      unsubStatus?.()
      unsubUpdate?.()
    },
  }
}

export type WorkbenchController = ReturnType<typeof createWorkbenchController>
