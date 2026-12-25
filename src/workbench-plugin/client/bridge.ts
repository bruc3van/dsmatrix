import type {
  CompanyMcpItem,
  CompanyPluginItemView,
  CompanyQuotaItem,
  CompanySkillItem,
  CompanySkillSubmissionItem,
  ConnectionStatus,
  DesktopBridge,
  EnterpriseAccountOverview,
  SnapshotSource,
  UpdateState,
  WorkbenchKnowledgeSpace,
} from './types.ts'

export type SettingsSectionId = 'general' | 'security' | 'runtime' | 'account' | 'diagnostics' | 'updates'

export type CapabilitiesSubTab = 'all' | 'skills' | 'mcps' | 'plugins'

export type WorkbenchTabId =
  | 'overview'
  | 'capabilities'
  | 'skills'
  | 'mcps'
  | 'plugins'
  | 'knowledge'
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
  knowledgeAvailable: boolean
  knowledgeSyncing: boolean
  knowledgeAuthError: string | null
  knowledgeSpaces: WorkbenchKnowledgeSpace[]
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

export function createWorkbenchController(bridge: DesktopBridge) {
  const store = createStore<WorkbenchStoreState>({
    status: null,
    statusError: null,
    update: null,
    activeTab: 'overview',
    settingsSection: 'general',
    capabilitiesSubTab: 'all',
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
    knowledgeAvailable: false,
    knowledgeSyncing: false,
    knowledgeAuthError: null,
    knowledgeSpaces: [],
  })

  let disposed = false
  let statusGeneration = 0
  let statusInFlight: Promise<ConnectionStatus | null> | null = null
  let updateGeneration = 0
  let skillsGeneration = 0
  let skillsInFlight: Promise<void> | null = null
  let submissionsGeneration = 0
  let submissionsInFlight: Promise<void> | null = null
  let mcpsGeneration = 0
  let mcpsInFlight: Promise<void> | null = null
  let pluginsGeneration = 0
  let pluginsInFlight: Promise<void> | null = null
  let quotasGeneration = 0
  let quotasInFlight: Promise<void> | null = null
  let accountGeneration = 0
  let accountInFlight: Promise<void> | null = null

  const refreshStatus = async (): Promise<ConnectionStatus | null> => {
    if (statusInFlight !== null) return statusInFlight
    const gen = ++statusGeneration
    const run = async (): Promise<ConnectionStatus | null> => {
      try {
        const next = await bridge.connection.getStatus()
        if (disposed || gen !== statusGeneration) return null
        store.patch({ status: next, statusError: null })
        return next
      } catch (error) {
        if (disposed || gen !== statusGeneration) return null
        store.patch({ statusError: error instanceof Error ? error.message : String(error) })
        return null
      } finally {
        if (statusInFlight === task) statusInFlight = null
      }
    }
    const task = run()
    statusInFlight = task
    return task
  }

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

  const loadSkills = async (): Promise<void> => {
    if (skillsInFlight !== null) return skillsInFlight
    const gen = ++skillsGeneration
    store.patch({ skillsLoading: true, skillsError: null })
    const run = async (): Promise<void> => {
      try {
        const res = await bridge.connection.enterpriseSkills()
        if (disposed || gen !== skillsGeneration) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load company skills')
        store.patch({ skills: res.skills ?? [], skillsLoading: false, skillsLoaded: true, skillsError: null })
      } catch (error) {
        if (disposed || gen !== skillsGeneration) return
        store.patch({ skillsLoading: false, skillsError: error instanceof Error ? error.message : String(error) })
      } finally {
        if (skillsInFlight === task) skillsInFlight = null
      }
    }
    const task = run()
    skillsInFlight = task
    return task
  }

  const loadMcps = async (): Promise<void> => {
    if (mcpsInFlight !== null) return mcpsInFlight
    const gen = ++mcpsGeneration
    store.patch({ mcpsLoading: true, mcpsError: null })
    const run = async (): Promise<void> => {
      try {
        const res = await bridge.connection.enterpriseMcps()
        if (disposed || gen !== mcpsGeneration) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load company MCP servers')
        store.patch({ mcps: res.mcps ?? [], mcpsLoading: false, mcpsLoaded: true, mcpsError: null })
      } catch (error) {
        if (disposed || gen !== mcpsGeneration) return
        store.patch({ mcpsLoading: false, mcpsError: error instanceof Error ? error.message : String(error) })
      } finally {
        if (mcpsInFlight === task) mcpsInFlight = null
      }
    }
    const task = run()
    mcpsInFlight = task
    return task
  }

  const loadPlugins = async (): Promise<void> => {
    if (typeof bridge.connection.enterprisePlugins !== 'function') {
      store.patch({ plugins: [], pluginsLoading: false, pluginsLoaded: true, pluginsError: null })
      return
    }
    if (pluginsInFlight !== null) return pluginsInFlight
    const gen = ++pluginsGeneration
    store.patch({ pluginsLoading: true, pluginsError: null })
    const run = async (): Promise<void> => {
      try {
        const res = await bridge.connection.enterprisePlugins?.()
        if (res === undefined) return
        if (disposed || gen !== pluginsGeneration) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load company plugins')
        store.patch({ plugins: res.plugins ?? [], pluginsLoading: false, pluginsLoaded: true, pluginsError: null })
      } catch (error) {
        if (disposed || gen !== pluginsGeneration) return
        store.patch({ pluginsLoading: false, pluginsError: error instanceof Error ? error.message : String(error) })
      } finally {
        if (pluginsInFlight === task) pluginsInFlight = null
      }
    }
    const task = run()
    pluginsInFlight = task
    return task
  }

  const applyPluginsSnapshot = (plugins: CompanyPluginItemView[]): void => {
    ++pluginsGeneration
    store.patch({ plugins, pluginsLoading: false, pluginsLoaded: true, pluginsError: null })
  }

  const loadQuotas = async (): Promise<void> => {
    const ent = store.getSnapshot().status?.enterprise
    if (ent?.mode !== 'server' || ent.user === undefined) return
    if (quotasInFlight !== null) return quotasInFlight
    const gen = ++quotasGeneration
    store.patch({ quotasLoading: true, quotasError: null })
    const run = async (): Promise<void> => {
      try {
        const res = await bridge.connection.enterpriseQuotas()
        if (disposed || gen !== quotasGeneration) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load quotas')
        store.patch({
          quotas: res.quotas ?? [],
          quotasTimeZone: res.timeZone ?? 'UTC',
          quotasLoading: false,
          quotasLoaded: true,
          quotasError: null,
        })
      } catch (error) {
        if (disposed || gen !== quotasGeneration) return
        store.patch({ quotasLoading: false, quotasError: error instanceof Error ? error.message : String(error) })
      } finally {
        if (quotasInFlight === task) quotasInFlight = null
      }
    }
    const task = run()
    quotasInFlight = task
    return task
  }

  const loadAccount = async (): Promise<void> => {
    if (typeof bridge.connection.enterpriseAccount !== 'function') return
    if (accountInFlight !== null) return accountInFlight
    const gen = ++accountGeneration
    store.patch({ accountLoading: true, accountError: null })
    const run = async (): Promise<void> => {
      try {
        const res = await bridge.connection.enterpriseAccount?.()
        if (res === undefined) return
        if (disposed || gen !== accountGeneration) return
        if (!res.ok) throw new Error(res.error ?? 'Failed to load account info')
        store.patch({ account: res.account ?? null, accountLoading: false, accountError: null })
      } catch (error) {
        if (disposed || gen !== accountGeneration) return
        store.patch({ accountLoading: false, accountError: error instanceof Error ? error.message : String(error) })
      } finally {
        if (accountInFlight === task) accountInFlight = null
      }
    }
    const task = run()
    accountInFlight = task
    return task
  }

  const loadSkillSubmissions = async (): Promise<void> => {
    if (typeof bridge.connection.enterpriseSkillSubmissions !== 'function') return
    if (submissionsInFlight !== null) return submissionsInFlight
    const gen = ++submissionsGeneration
    const run = async (): Promise<void> => {
      try {
        const res = await bridge.connection.enterpriseSkillSubmissions?.()
        if (res === undefined) return
        if (disposed || gen !== submissionsGeneration) return
        if (res.ok) {
          store.patch({ skillSubmissions: res.submissions ?? [], skillSubmissionsLoaded: true })
        }
      } catch {
        /* Submissions stay optional when talking to an older server. */
      } finally {
        if (submissionsInFlight === task) submissionsInFlight = null
      }
    }
    const task = run()
    submissionsInFlight = task
    return task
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
      await Promise.all([loadSkills(), loadMcps(), loadPlugins(), loadQuotas(), loadAccount(), loadSkillSubmissions()])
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

  const unsubStatus = bridge.connection.subscribe?.((next) => {
    if (disposed) return
    ++statusGeneration
    const prevEnt = store.getSnapshot().status?.enterprise
    const prevRevision = prevEnt?.revision
    const nextEnt = next.enterprise
    store.patch({ status: next, statusError: null })
    if (nextEnt === undefined || nextEnt.mode === 'personal') {
      if (prevEnt !== undefined && prevEnt.mode !== 'personal') {
        ++skillsGeneration
        skillsInFlight = null
        ++submissionsGeneration
        submissionsInFlight = null
        ++mcpsGeneration
        mcpsInFlight = null
        ++pluginsGeneration
        pluginsInFlight = null
        ++quotasGeneration
        quotasInFlight = null
        ++accountGeneration
        accountInFlight = null
        store.patch({
          skills: [], skillsLoading: false, skillsLoaded: false, skillsError: null,
          mcps: [], mcpsLoading: false, mcpsLoaded: false, mcpsError: null,
          plugins: [], pluginsLoading: false, pluginsLoaded: false, pluginsError: null,
          quotas: [], quotasLoading: false, quotasLoaded: false, quotasError: null,
          account: null, accountLoading: false, accountError: null,
          skillSubmissions: [], skillSubmissionsLoaded: false,
          knowledgeSyncing: false, knowledgeAuthError: null, knowledgeSpaces: [],
        })
      }
      return
    }
    const modeChanged = prevEnt?.mode !== nextEnt.mode
    const problemsChanged = JSON.stringify(prevEnt?.problems ?? []) !== JSON.stringify(nextEnt.problems ?? [])
    if (nextEnt.mode === 'file') {
      if (modeChanged || nextEnt.revision !== prevRevision) void loadEnterpriseResources()
      else if (problemsChanged) void loadPlugins()
    } else if (nextEnt.mode === 'server' && nextEnt.user !== undefined) {
      if (modeChanged || nextEnt.revision !== prevRevision) void loadEnterpriseResources()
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

  return {
    bridge,
    store,
    init,
    refreshStatus,
    refreshUpdate,
    loadSkills,
    loadSkillSubmissions,
    loadMcps,
    loadPlugins,
    applyPluginsSnapshot,
    loadQuotas,
    loadAccount,
    loadEnterpriseResources,
    setActiveTab,
    setSettingsSection,
    setCapabilitiesSubTab,
    clearQuotaHighlight,
    setSidebarPinned,
    dispose: (): void => {
      disposed = true
      statusInFlight = null
      skillsInFlight = null
      submissionsInFlight = null
      mcpsInFlight = null
      pluginsInFlight = null
      ++quotasGeneration
      quotasInFlight = null
      accountInFlight = null
      unsubStatus?.()
      unsubUpdate?.()
    },
  }
}

export type WorkbenchController = ReturnType<typeof createWorkbenchController>
