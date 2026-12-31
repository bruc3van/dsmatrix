import type {
  CompanyMcpItem,
  CompanyPluginItemView,
  CompanyQuotaItem,
  CompanySkillItem,
  CompanySkillSubmissionItem,
  ComputerNodeItem,
  ConnectionStatus,
  CrossDeviceSessionItem,
  EnterpriseAccountOverview,
  MemberWorkspaceSummaryView,
  PersonalImStatusView,
  SnapshotSource,
  UpdateState,
  WorkbenchKnowledgeCreationPolicy,
  WorkbenchKnowledgeSpace,
} from './types.ts'

export type SettingsSectionId = 'general' | 'security' | 'runtime' | 'account' | 'im' | 'diagnostics' | 'updates'

export type CapabilitiesSubTab = 'all' | 'skills' | 'mcps' | 'plugins'

export type ExecutionSubTab = 'tasks' | 'schedules' | 'service'

export interface ExecutionPresenceSnapshot {
  loaded: boolean
  pendingApprovals: number
  totalRuns: number
  totalOwnedServiceRuns: number
  totalSchedules: number
  totalOwnedServiceJobs: number
}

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
  | 'im'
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
    case 'im':
      return 'im'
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
    || tab === 'im'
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
  computerNodes: ComputerNodeItem[]
  computerNodesLoaded: boolean
  personalIm: PersonalImStatusView | null
  personalImLoaded: boolean
  executionPresence: ExecutionPresenceSnapshot
  knowledgeAvailable: boolean
  knowledgeSyncing: boolean
  knowledgeAuthError: string | null
  knowledgeSpaces: WorkbenchKnowledgeSpace[]
  knowledgeCreationPolicy: WorkbenchKnowledgeCreationPolicy | null
}

export function createInitialWorkbenchState(): WorkbenchStoreState {
  return {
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
    computerNodes: [],
    computerNodesLoaded: false,
    personalIm: null,
    personalImLoaded: false,
    executionPresence: {
      loaded: false,
      pendingApprovals: 0,
      totalRuns: 0,
      totalOwnedServiceRuns: 0,
      totalSchedules: 0,
      totalOwnedServiceJobs: 0,
    },
    knowledgeAvailable: false,
    knowledgeSyncing: false,
    knowledgeAuthError: null,
    knowledgeSpaces: [],
    knowledgeCreationPolicy: null,
  }
}

export function createStore<T>(initial: T): SnapshotSource<T> & { set(next: T): void; patch(partial: Partial<T>): void } {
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
