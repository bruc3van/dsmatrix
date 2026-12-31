import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { describeAgentRuntime } from '../shared/agent-runtime-copy.ts'
import { shouldShowKnowledgeTab, shouldShowTasksTab } from '../shared/workbench-helpers.ts'
import {
  isSettingsSectionTab,
  resolveSettingsSectionFromTab,
  type CapabilitiesSubTab,
  type ExecutionDispatchDraft,
  type ExecutionPresenceSnapshot,
  type ExecutionSubTab,
  type SettingsSectionId,
  type WorkbenchTabId,
} from '../bridge.ts'
import { PinIcon, SettingsGearIcon, type UseWorkbenchHook } from '../icons.tsx'
import type { CompanyMcpItem, CompanyPluginItemView, CompanySkillItem, DesktopBridge, TranslateFn, WorkbenchKnowledgeActions } from '../types.ts'
import { CapabilitiesTab } from './CapabilitiesTab.tsx'
import { EnterpriseClientSettingsTab, hasAccountAttention, hasGeneralAttention, hasUpdateAttention, PersonalDesktopPage, WorkbenchFooter } from './DesktopSettingsTab.tsx'
import { ExecutionApprovalsTab } from './ExecutionApprovalsTab.tsx'
import { KnowledgeTab } from './KnowledgeTab.tsx'
import { OverviewTab } from './OverviewTab.tsx'
import { isPluginActionRequired } from './PluginsTab.tsx'

const NOOP_REFRESH_PLUGINS = async (): Promise<void> => {}

export interface WorkbenchPageProps {
  useWorkbench: UseWorkbenchHook
  t: TranslateFn
  isChinese: () => boolean
  onSelectTab: (tab: WorkbenchTabId) => void
  onSelectSettingsSection?: (section: SettingsSectionId) => void
  onSelectCapabilitiesSubTab?: (subTab: CapabilitiesSubTab) => void
  onSelectExecutionSubTab?: (subTab: ExecutionSubTab) => void
  onOpenExecutionDispatch?: (draft: ExecutionDispatchDraft) => void
  onClearExecutionDispatchDraft?: () => void
  onClearQuotaHighlight?: (epoch?: number) => void
  onFocusRun?: (runId: string) => void
  onClearFocusedRun?: (runId?: string) => void
  onSetExecutionPresence?: (presence: ExecutionPresenceSnapshot) => void
  onUpdatePendingApprovalsCount?: (count: number) => void
  onReloadEnterpriseExtras?: () => Promise<void>
  onRefreshStatus: () => Promise<void>
  onRepinToSidebar: () => void
  onLoadSkills: () => Promise<void>
  onLoadMcps: () => Promise<void>
  onLoadPlugins?: () => Promise<void>
  onLoadQuotas: () => Promise<void>
  onLoadAccount?: () => Promise<void>
  onLoadSessions?: () => Promise<void>
  onRevokeDevice?: (id: string) => Promise<{ ok: boolean; error?: string }>
  onChangePassword?: (payload: { currentPassword: string; newPassword: string }) => Promise<{ ok: boolean; error?: string }>
  onSubmitSkill?: (payload: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }) => Promise<{ ok: boolean; error?: string }>
  onWithdrawSkillSubmission?: (id: string) => Promise<{ ok: boolean; error?: string }>
  onOpenSkillChat?: () => Promise<{ ok: boolean; reason?: 'unavailable' | 'draft-exists' | 'cancelled' | 'failed'; message?: string }>
  onToggleSkill: (skill: CompanySkillItem, installed: boolean) => Promise<{ saved: boolean; synced?: boolean; error?: string }>
  onToggleMcp: (mcp: CompanyMcpItem, installed: boolean) => Promise<{ saved: boolean; synced?: boolean; error?: string }>
  onInstallPlugin?: (plugin: CompanyPluginItemView) => Promise<{ installed: boolean; error?: string }>
  onRemovePlugin?: (plugin: CompanyPluginItemView) => Promise<{ removed: boolean; error?: string }>
  onInstallAllPlugins?: () => Promise<{ ok?: boolean; attempted: number; succeeded: number; failed: number; errors: string[] }>
  onEnterpriseAction: (action: 'sync' | 'diagnostics' | 'use-personal' | 'sign-out' | 'sign-out-confirmed') => Promise<{ ok: boolean; cancelled?: boolean; error?: string }>
  knowledgeActions?: WorkbenchKnowledgeActions
  bridge: DesktopBridge
}

export function WorkbenchPage({
  useWorkbench,
  t,
  isChinese,
  onSelectTab,
  onSelectSettingsSection,
  onSelectCapabilitiesSubTab,
  onSelectExecutionSubTab,
  onClearExecutionDispatchDraft,
  onClearQuotaHighlight,
  onFocusRun,
  onClearFocusedRun,
  onSetExecutionPresence,
  onUpdatePendingApprovalsCount,
  onReloadEnterpriseExtras,
  onRefreshStatus,
  onRepinToSidebar,
  onLoadSkills,
  onLoadMcps,
  onLoadPlugins,
  onLoadQuotas,
  onLoadAccount,
  onLoadSessions,
  onRevokeDevice,
  onChangePassword,
  onSubmitSkill,
  onWithdrawSkillSubmission,
  onOpenSkillChat,
  onToggleSkill,
  onToggleMcp,
  onInstallPlugin,
  onRemovePlugin,
  onInstallAllPlugins,
  onEnterpriseAction,
  knowledgeActions,
  bridge,
}: WorkbenchPageProps) {
  const activeTab = useWorkbench(s => s.activeTab)
  const settingsSection = useWorkbench(s => s.settingsSection)
  const capabilitiesSubTab = useWorkbench(s => s.capabilitiesSubTab)
  const executionSubTab = useWorkbench(s => s.executionSubTab)
  const dispatchDraft = useWorkbench(s => s.dispatchDraft)
  const focusedRunId = useWorkbench(s => s.focusedRunId)
  const quotaHighlightEpoch = useWorkbench(s => s.quotaHighlightEpoch)
  const status = useWorkbench(s => s.status)
  const statusError = useWorkbench(s => s.statusError)
  const update = useWorkbench(s => s.update)
  const sidebarPinned = useWorkbench(s => s.sidebarPinned)
  const skills = useWorkbench(s => s.skills)
  const skillsLoaded = useWorkbench(s => s.skillsLoaded)
  const skillsLoading = useWorkbench(s => s.skillsLoading)
  const skillsError = useWorkbench(s => s.skillsError)
  const skillSubmissions = useWorkbench(s => s.skillSubmissions)
  const mcps = useWorkbench(s => s.mcps)
  const mcpsLoaded = useWorkbench(s => s.mcpsLoaded)
  const mcpsLoading = useWorkbench(s => s.mcpsLoading)
  const mcpsError = useWorkbench(s => s.mcpsError)
  const plugins = useWorkbench(s => s.plugins)
  const pluginsLoaded = useWorkbench(s => s.pluginsLoaded)
  const pluginsLoading = useWorkbench(s => s.pluginsLoading)
  const pluginsError = useWorkbench(s => s.pluginsError)
  const quotas = useWorkbench(s => s.quotas)
  const quotasLoading = useWorkbench(s => s.quotasLoading)
  const quotasError = useWorkbench(s => s.quotasError)
  const quotasTimeZone = useWorkbench(s => s.quotasTimeZone)
  const account = useWorkbench(s => s.account)
  const accountLoading = useWorkbench(s => s.accountLoading)
  const accountError = useWorkbench(s => s.accountError)
  const workspaceSummary = useWorkbench(s => s.workspaceSummary)
  const sessionsCatalog = useWorkbench(s => s.sessionsCatalog)
  const computerNodes = useWorkbench(s => s.computerNodes)
  const executionPresence = useWorkbench(s => s.executionPresence)
  const knowledgeAvailable = useWorkbench(s => s.knowledgeAvailable)
  const knowledgeSyncing = useWorkbench(s => s.knowledgeSyncing)
  const knowledgeAuthError = useWorkbench(s => s.knowledgeAuthError)
  const knowledgeSpaces = useWorkbench(s => s.knowledgeSpaces)
  const knowledgeCreationPolicy = useWorkbench(s => s.knowledgeCreationPolicy)

  const chinese = isChinese()
  const [busyAction, setBusyAction] = useState<'sync' | 'use-personal' | 'sign-out' | 'sign-out-confirmed' | null>(null)
  const [banner, setBanner] = useState<{ text: string; isError: boolean } | null>(null)
  const [execSyncEpoch, setExecSyncEpoch] = useState<number>(0)
  const [polledApprovalsCount, setPolledApprovalsCount] = useState<number | null>(null)
  const approvalsSeqRef = useRef<number>(0)
  const onUpdatePendingApprovalsCountRef = useRef(onUpdatePendingApprovalsCount)
  onUpdatePendingApprovalsCountRef.current = onUpdatePendingApprovalsCount
  const handlePendingApprovalsChange = useCallback((count: number) => {
    approvalsSeqRef.current = (approvalsSeqRef.current ?? 0) + 1
    setPolledApprovalsCount(count)
    onUpdatePendingApprovalsCountRef.current?.(count)
  }, [])
  const mountedRef = useRef(true)
  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (syncTimeoutRef.current !== null) {
        clearTimeout(syncTimeoutRef.current)
        syncTimeoutRef.current = null
      }
    }
  }, [])
  const onLoadQuotasRef = useRef<(() => Promise<void>) | null>(onLoadQuotas)
  onLoadQuotasRef.current = onLoadQuotas
  const activeTabRef = useRef<WorkbenchTabId>(activeTab)
  activeTabRef.current = activeTab

  const entMode = status?.enterprise?.mode
  const entUser = status?.enterprise?.user
  const pluginsListForPoll = Array.isArray(plugins) ? plugins : []
  const hasRetryablePendingPlugin = pluginsListForPoll.some(
    p => isPluginActionRequired(p) && !(p.lastError !== undefined && p.retryable === false),
  )
  const onLoadPluginsRef = useRef<(() => Promise<void>) | null>(onLoadPlugins ?? null)
  onLoadPluginsRef.current = onLoadPlugins ?? null
  const onRefreshStatusRef = useRef<(() => Promise<void>) | null>(onRefreshStatus)
  onRefreshStatusRef.current = onRefreshStatus

  useEffect(() => {
    if (bridge.platform !== 'web' || entMode !== 'server' || entUser === undefined || !hasRetryablePendingPlugin) return
    let active = true
    let inFlight = false
    const timer = setInterval(() => {
      if (!active || inFlight) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      inFlight = true
      void Promise.all([
        onLoadPluginsRef.current?.(),
        onRefreshStatusRef.current?.(),
      ]).catch(() => undefined).finally(() => {
        inFlight = false
      })
    }, 5_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [bridge.platform, entMode, entUser, hasRetryablePendingPlugin])

  useEffect(() => {
    if (entMode !== 'server' || entUser === undefined) return
    if (activeTabRef.current === 'overview' || activeTabRef.current === 'quotas') {
      void onLoadQuotasRef.current?.()
    }
  }, [entMode, entUser])

  useEffect(() => {
    if (entMode !== 'server' || entUser === undefined || activeTab === 'execution' || typeof bridge.connection.enterpriseApprovals !== 'function') return
    let active = true
    const pollPending = async () => {
      const seq = (approvalsSeqRef.current ?? 0) + 1
      approvalsSeqRef.current = seq
      let res: Awaited<ReturnType<NonNullable<typeof bridge.connection.enterpriseApprovals>>> | null = null
      try {
        res = await bridge.connection.enterpriseApprovals?.('pending', { limit: 20, sort: 'expires_asc' }) ?? null
      } catch (_ignorePollErr) {
        // Keep previous badge count when transient poll fails.
      }
      if (active && seq === approvalsSeqRef.current && res !== null && res.ok !== false && Array.isArray(res.approvals)) {
        setPolledApprovalsCount(res.approvals.length)
        onUpdatePendingApprovalsCountRef.current?.(res.approvals.length)
      }
    }
    void pollPending()
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void pollPending()
    }, 15_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [activeTab, bridge.connection, entMode, entUser])

  const handleRefreshEnterprise = useCallback(async () => {
    const res = await onEnterpriseAction('sync')
    await onRefreshStatus()
    return res
  }, [onEnterpriseAction, onRefreshStatus])

  const handleAction = useCallback(async (action: 'sync' | 'use-personal' | 'sign-out' | 'sign-out-confirmed'): Promise<void> => {
    if (busyAction !== null) return
    setBusyAction(action)
    if (action === 'sync') setBanner({ text: t('wb.syncing'), isError: false })
    try {
      if (action === 'sync') {
        let timedOut = false
        const syncWork = (async (): Promise<{ ok: boolean; error?: string; kbError?: string }> => {
          const res = await onEnterpriseAction('sync')
          if (timedOut || !mountedRef.current) return { ok: false, error: '' }
          await onRefreshStatus()
          if (timedOut || !mountedRef.current) return { ok: false, error: '' }
          const kbSyncPromise = knowledgeAvailable && knowledgeActions !== undefined
            ? knowledgeActions.syncNow().catch((err: unknown) => ({
                ok: false as const,
                error: err instanceof Error ? err.message : String(err),
              }))
            : Promise.resolve(undefined)
          const [, , , , , , , kbRes] = await Promise.all([
            onLoadSkills(),
            onLoadMcps(),
            onLoadPlugins?.(),
            onLoadQuotas(),
            onLoadAccount?.(),
            onLoadSessions?.(),
            onReloadEnterpriseExtras?.(),
            kbSyncPromise,
          ])
          return {
            ok: res.ok,
            ...(res.error !== undefined ? { error: res.error } : {}),
            ...(kbRes !== undefined && !kbRes.ok ? { kbError: kbRes.error ?? t('wb.kb.syncFail') } : {}),
          }
        })().catch((err: unknown): { ok: boolean; error?: string; kbError?: string } => {
          if (timedOut) return { ok: false, error: '' }
          throw err
        })
        const timeoutPromise = new Promise<{ ok: false; error: string; kbError?: string }>((resolve) => {
          syncTimeoutRef.current = setTimeout(() => {
            timedOut = true
            syncTimeoutRef.current = null
            resolve({ ok: false, error: t('wb.syncTimeout') })
          }, 60_000)
        })
        const syncResult = await Promise.race([syncWork, timeoutPromise])
        if (syncTimeoutRef.current !== null) {
          clearTimeout(syncTimeoutRef.current)
          syncTimeoutRef.current = null
        }
        if (!mountedRef.current) return
        if (timedOut) {
          void onRefreshStatus().catch(() => undefined)
          setBanner({ text: syncResult.error ?? t('wb.syncTimeout'), isError: true })
          return
        }
        if (!syncResult.ok) {
          setBanner({ text: syncResult.error ?? 'Operation failed', isError: true })
          return
        }
        if (syncResult.kbError !== undefined) {
          setBanner({ text: t('wb.syncPartialKb', { error: syncResult.kbError }), isError: true })
          return
        }
        setBanner({ text: t('wb.syncDone'), isError: false })
        setExecSyncEpoch((n) => n + 1)
        return
      }
      const result = await onEnterpriseAction(action)
      if (!mountedRef.current) return
      if (!result.ok) {
        setBanner({ text: result.error ?? 'Operation failed', isError: true })
        return
      }
      setBanner(null)
    } catch (err) {
      if (mountedRef.current) setBanner({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      if (syncTimeoutRef.current !== null) {
        clearTimeout(syncTimeoutRef.current)
        syncTimeoutRef.current = null
      }
      if (mountedRef.current) setBusyAction(null)
    }
  }, [
    busyAction,
    knowledgeActions,
    knowledgeAvailable,
    onEnterpriseAction,
    onLoadAccount,
    onLoadMcps,
    onLoadPlugins,
    onLoadQuotas,
    onLoadSessions,
    onLoadSkills,
    onRefreshStatus,
    onReloadEnterpriseExtras,
    t,
  ])

  const handleSelectSettingsSection = useCallback((section: SettingsSectionId) => {
    if (onSelectSettingsSection !== undefined) {
      onSelectSettingsSection(section)
    } else {
      onSelectTab(section)
    }
  }, [onSelectSettingsSection, onSelectTab])

  const handleOpenAbout = useCallback(() => {
    handleSelectSettingsSection('updates')
  }, [handleSelectSettingsSection])

  const handleOpenDeviceSettings = useCallback(() => {
    handleSelectSettingsSection('account')
  }, [handleSelectSettingsSection])

  const handleSelectCapabilitiesSubTab = useCallback((subTab: CapabilitiesSubTab) => {
    if (onSelectCapabilitiesSubTab !== undefined) {
      onSelectCapabilitiesSubTab(subTab)
    } else {
      onSelectTab(subTab === 'all' ? 'capabilities' : subTab)
    }
  }, [onSelectCapabilitiesSubTab, onSelectTab])

  if (status === null) {
    return (
      <div className="dsh_wb_page">
        <div className="dsh_wb_scroll">
          <div className="dsh_wb_container">
            <div className="dsh_wb_content">
              <div className="dsh_wb_empty">{statusError ?? 'Loading…'}</div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const ent = status.enterprise
  if (ent === undefined || ent.mode === 'personal') {
    return (
      <PersonalDesktopPage
        useWorkbench={useWorkbench}
        t={t}
        isChinese={isChinese}
        activeTab={activeTab}
        settingsSection={settingsSection}
        onSelectTab={onSelectTab}
        onSelectSection={handleSelectSettingsSection}
        onRefreshStatus={onRefreshStatus}
        onRepinToSidebar={onRepinToSidebar}
        bridge={bridge}
      />
    )
  }

  const showKnowledgeTab = shouldShowKnowledgeTab({
    mode: ent.mode,
    signedIn: ent.user !== undefined,
    knowledgeEnabled: ent.knowledgeEnabled,
    knowledgeAvailable,
    knowledgeAuthError,
    knowledgeSpacesCount: knowledgeSpaces.length,
    canCreateSpace: knowledgeCreationPolicy?.enabled === true,
  })
  const nodesList = Array.isArray(computerNodes) ? computerNodes : []
  const presence = executionPresence ?? {
    loaded: false,
    pendingApprovals: 0,
    totalRuns: 0,
    totalOwnedServiceRuns: 0,
    totalSchedules: 0,
    totalOwnedServiceJobs: 0,
  }
  const effectivePendingApprovals = polledApprovalsCount ?? presence.pendingApprovals
  const localRemoteEnabled = status.allowRemoteDispatch === true || status.computerNodeMode === true
  const showTasksTab = shouldShowTasksTab({
    mode: ent.mode,
    signedIn: ent.user !== undefined,
    cloudExecutionEnabled: ent.workspace?.cloudExecutionEnabled,
    remoteNodesCount: nodesList.filter(n => n.remoteDispatchEnabled).length + (localRemoteEnabled ? 1 : 0),
    hasRuns: presence.totalRuns > 0,
    hasApprovals: effectivePendingApprovals > 0,
    hasOwnedService: presence.totalOwnedServiceRuns > 0 || presence.totalOwnedServiceJobs > 0,
    hasSchedules: presence.totalSchedules > 0,
    personalScheduleEnabled: ent.schedule?.personalEnabled,
  })

  const activeEnterpriseTab: 'overview' | 'capabilities' | 'knowledge' | 'execution' | 'client' =
    activeTab === 'capabilities' || activeTab === 'skills' || activeTab === 'mcps' || activeTab === 'plugins'
      ? 'capabilities'
      : activeTab === 'knowledge' && showKnowledgeTab
        ? 'knowledge'
        : activeTab === 'execution' && showTasksTab
          ? 'execution'
          : activeTab === 'client' || isSettingsSectionTab(activeTab)
            ? 'client'
            : 'overview'

  const effectiveCapabilitiesSubTab: CapabilitiesSubTab =
    activeTab === 'skills' || activeTab === 'mcps' || activeTab === 'plugins'
      ? activeTab
      : capabilitiesSubTab ?? 'all'

  const effectiveSettingsSection: SettingsSectionId = resolveSettingsSectionFromTab(
    activeTab,
    settingsSection ?? 'account',
  )

  const problems = ent.problems ?? []
  const branding = ent.branding
  const headerTitle = branding?.appName ?? ent.organization ?? t('wb.defaultOrg')
  const pillClass = ent.mode === 'invalid'
    ? 'is-err'
    : ent.offline === true
      ? 'is-warn'
      : problems.length > 0
        ? 'is-err'
        : 'is-ok'
  const pillLabel = ent.mode === 'invalid'
    ? t('wb.status.invalid')
    : ent.mode === 'file'
      ? t('wb.status.file')
      : ent.offline === true
        ? t('wb.status.offline')
        : problems.length > 0
          ? t('wb.status.issues')
          : t('wb.status.online')

  const runtimeAttention = status.agentRuntime !== undefined
    && describeAgentRuntime(status.agentRuntime, chinese).attention
  const isDesktopEnv = status.runtimeEnvironment === undefined || status.runtimeEnvironment === 'desktop'
  const settingsAttention = isDesktopEnv && (
    runtimeAttention
    || hasUpdateAttention(update)
    || hasGeneralAttention(status)
    || hasAccountAttention(status)
  )
  const pluginsList = Array.isArray(plugins) ? plugins : []
  const capabilitiesAttention = pluginsList.some(p => p.lastError !== undefined || isPluginActionRequired(p))

  const tabs: Array<{ id: 'overview' | 'capabilities' | 'knowledge' | 'execution'; label: string; count?: number; countTone?: 'warn'; attention?: boolean }> = [
    { id: 'overview', label: t('wb.tab.overview') },
    ...(showTasksTab
      ? [{
          id: 'execution' as const,
          label: t('wb.tab.execution'),
          count: effectivePendingApprovals > 0 ? effectivePendingApprovals : undefined,
          countTone: effectivePendingApprovals > 0 ? 'warn' as const : undefined,
        }]
      : []),
    ...(showKnowledgeTab
      ? [{ id: 'knowledge' as const, label: t('wb.tab.knowledge') }]
      : []),
    { id: 'capabilities', label: t('wb.tab.capabilities'), attention: capabilitiesAttention },
  ]

  const handleTopTabKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
    const count = tabs.length
    if (count === 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % count
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = count - 1
    if (nextIndex === null) return
    const nextTab = tabs[nextIndex]
    if (nextTab === undefined) return
    event.preventDefault()
    onSelectTab(nextTab.id)
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    buttons?.[nextIndex]?.focus()
  }

  return (
    <div className="dsh_wb_page">
      <div className="dsh_wb_scroll">
        <div className={`dsh_wb_container${activeEnterpriseTab === 'knowledge' ? ' is-wide' : ''}`}>
          <header className="dsh_wb_header" data-window-drag>
            <div className="dsh_wb_heading">
              <h1 className="dsh_wb_title">{headerTitle}</h1>
              <div className="dsh_wb_meta">
                <span className={`dsh_wb_pill ${pillClass}`}>
                  <span className="dsh_wb_pillDot" aria-hidden="true" />
                  {pillLabel}
                </span>
                {ent.user !== undefined && (
                  <>
                    <span className="dsh_wb_metaSep" aria-hidden="true">·</span>
                    <button
                      type="button"
                      className="dsh_wb_metaLink"
                      onClick={() => { handleSelectSettingsSection('account') }}
                    >
                      {ent.user}
                    </button>
                  </>
                )}
              </div>
            </div>
            <div className="dsh_wb_headerActions">
              {!sidebarPinned && (
                <button
                  type="button"
                  className="dsh_wb_btn"
                  onClick={onRepinToSidebar}
                >
                  <PinIcon size={14} />
                  <span>{t('wb.pinToSidebar')}</span>
                </button>
              )}
              {ent.mode === 'server' && (
                <button
                  type="button"
                  className={`dsh_wb_btn ${activeEnterpriseTab === 'overview' && effectivePendingApprovals === 0 ? 'is-primary' : ''}`}
                  disabled={busyAction !== null}
                  onClick={() => { void handleAction('sync') }}
                >
                  {busyAction === 'sync' ? t('wb.syncing') : t('wb.syncNow')}
                </button>
              )}
              <button
                type="button"
                aria-label={t('wb.settingsAria')}
                aria-current={activeEnterpriseTab === 'client' ? 'page' : undefined}
                className={`dsh_wb_btn dsh_wb_settingsBtn${activeEnterpriseTab === 'client' ? ' is-active' : ''}`}
                onClick={() => { onSelectTab('client') }}
              >
                <SettingsGearIcon size={15} />
                <span>{t('wb.settingsBtn')}</span>
                {settingsAttention && <span className="dsh_wb_tabDot" aria-hidden="true" />}
              </button>
            </div>
          </header>

          <div className="dsh_wb_tabsRow">
            <div className="dsh_wb_tabs" role="tablist">
              {tabs.map((tab, index) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  tabIndex={activeEnterpriseTab === tab.id || (activeEnterpriseTab === 'client' && index === 0) ? 0 : -1}
                  aria-selected={activeEnterpriseTab === tab.id ? 'true' : 'false'}
                  className={`dsh_wb_tab ${activeEnterpriseTab === tab.id ? 'is-active' : ''}`}
                  onClick={() => { onSelectTab(tab.id) }}
                  onKeyDown={(event) => { handleTopTabKeyDown(index, event) }}
                >
                  <span>{tab.label}</span>
                  {tab.count !== undefined && (
                    <span className={`dsh_wb_tabCount ${tab.countTone === 'warn' ? 'is-warn' : ''}`}>{tab.count}</span>
                  )}
                  {tab.attention === true && <span className="dsh_wb_tabDot" aria-hidden="true" />}
                </button>
              ))}
            </div>
          </div>

          <div className="dsh_wb_content">
            {banner !== null && (
              <div className={`dsh_wb_notice ${banner.isError ? 'is-err' : 'is-ok'}`} role={banner.isError ? 'alert' : 'status'}>
                {banner.text}
              </div>
            )}
            {activeEnterpriseTab === 'overview' && (
              <OverviewTab
                status={status}
                plugins={pluginsList}
                quotas={quotas}
                quotasLoading={quotasLoading}
                quotasError={quotasError}
                quotasTimeZone={quotasTimeZone}
                quotaHighlightEpoch={quotaHighlightEpoch}
                account={account}
                accountLoading={accountLoading}
                accountError={accountError}
                workspaceSummary={workspaceSummary}
                pendingApprovalsCount={effectivePendingApprovals}
                chinese={chinese}
                t={t}
                onSelectTab={onSelectTab}
                onSelectSettingsSection={handleSelectSettingsSection}
                onRefreshQuotas={onLoadQuotas}
                onClearQuotaHighlight={onClearQuotaHighlight}
                bridge={bridge}
              />
            )}
            {activeEnterpriseTab === 'capabilities' && (
              <CapabilitiesTab
                mode={ent.mode}
                subTab={effectiveCapabilitiesSubTab}
                onSelectSubTab={handleSelectCapabilitiesSubTab}
                skills={skills}
                skillsLoaded={skillsLoaded}
                skillsLoading={skillsLoading}
                skillsError={skillsError}
                skillSubmissions={skillSubmissions}
                mcps={mcps}
                mcpsLoaded={mcpsLoaded}
                mcpsLoading={mcpsLoading}
                mcpsError={mcpsError}
                plugins={pluginsList}
                pluginsLoaded={pluginsLoaded}
                pluginsLoading={Boolean(pluginsLoading)}
                pluginsError={pluginsError ?? null}
                t={t}
                onRefreshSkills={onLoadSkills}
                onRefreshMcps={onLoadMcps}
                onRefreshPlugins={onLoadPlugins ?? NOOP_REFRESH_PLUGINS}
                onToggleSkill={onToggleSkill}
                onToggleMcp={onToggleMcp}
                onInstallPlugin={onInstallPlugin}
                onRemovePlugin={onRemovePlugin}
                onInstallAllPlugins={onInstallAllPlugins}
                onSubmitSkill={onSubmitSkill}
                onWithdrawSkillSubmission={onWithdrawSkillSubmission}
                onOpenSkillChat={onOpenSkillChat}
              />
            )}
            {activeEnterpriseTab === 'knowledge' && showKnowledgeTab && (
              <KnowledgeTab
                available={knowledgeAvailable}
                syncing={knowledgeSyncing}
                authError={knowledgeAuthError}
                spaces={knowledgeSpaces}
                creationPolicy={knowledgeCreationPolicy}
                actions={knowledgeActions}
                onRefreshEnterprise={handleRefreshEnterprise}
                t={t}
              />
            )}
            {activeEnterpriseTab === 'execution' && showTasksTab && (
              <ExecutionApprovalsTab
                status={status}
                sessionsCatalog={sessionsCatalog}
                currentDeviceId={account?.currentDeviceId}
                chinese={chinese}
                syncEpoch={execSyncEpoch}
                subTab={executionSubTab}
                onSelectSubTab={onSelectExecutionSubTab}
                onOpenDeviceSettings={handleOpenDeviceSettings}
                dispatchDraft={dispatchDraft}
                onClearDispatchDraft={onClearExecutionDispatchDraft}
                focusedRunId={focusedRunId}
                onFocusRun={onFocusRun}
                onClearFocusedRun={onClearFocusedRun}
                t={t}
                bridge={bridge}
                onRefreshStatus={onRefreshStatus}
                onPendingApprovalsChange={handlePendingApprovalsChange}
                onExecutionPresenceChange={onSetExecutionPresence}
              />
            )}
            {activeEnterpriseTab === 'client' && (
              <EnterpriseClientSettingsTab
                useWorkbench={useWorkbench}
                t={t}
                isChinese={isChinese}
                activeSection={effectiveSettingsSection}
                onSelectSection={handleSelectSettingsSection}
                onAction={handleAction}
                onRefreshStatus={onRefreshStatus}
                onRevokeDevice={onRevokeDevice}
                onChangePassword={onChangePassword}
                actionBusy={busyAction !== null}
                bridge={bridge}
              />
            )}
          </div>

          <WorkbenchFooter
            version={status.desktopVersion}
            chinese={chinese}
            t={t}
            {...(status.runtimeEnvironment !== 'web_cli' && status.runtimeEnvironment !== 'web_managed'
              ? { onOpenAbout: handleOpenAbout }
              : {})}
          />
        </div>
      </div>
    </div>
  )
}
