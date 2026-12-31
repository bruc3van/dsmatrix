import { useMemo, useState, type KeyboardEvent } from 'react'
import type { CapabilitiesSubTab } from '../bridge.ts'
import { ChevronRightIcon, RefreshIcon, SearchIcon } from '../icons.tsx'
import type {
  CompanyMcpItem,
  CompanyPluginItemView,
  CompanySkillItem,
  CompanySkillSubmissionItem,
  TranslateFn,
} from '../types.ts'
import { McpsTab } from './McpsTab.tsx'
import { isPluginActionRequired, PluginsTab } from './PluginsTab.tsx'
import { SkillsTab } from './SkillsTab.tsx'
import { Tooltip } from './Tooltip.tsx'

export interface CapabilitiesTabProps {
  mode: 'file' | 'server' | 'invalid'
  subTab: CapabilitiesSubTab
  onSelectSubTab: (subTab: CapabilitiesSubTab) => void
  skills: CompanySkillItem[]
  skillsLoaded: boolean
  skillsLoading: boolean
  skillsError: string | null
  skillSubmissions: CompanySkillSubmissionItem[]
  mcps: CompanyMcpItem[]
  mcpsLoaded: boolean
  mcpsLoading: boolean
  mcpsError: string | null
  plugins: CompanyPluginItemView[]
  pluginsLoaded: boolean
  pluginsLoading: boolean
  pluginsError: string | null
  t: TranslateFn
  onRefreshSkills: () => Promise<void>
  onRefreshMcps: () => Promise<void>
  onRefreshPlugins: () => Promise<void>
  onToggleSkill: (skill: CompanySkillItem, installed: boolean) => Promise<{ saved: boolean; synced?: boolean; error?: string }>
  onToggleMcp: (mcp: CompanyMcpItem, installed: boolean) => Promise<{ saved: boolean; synced?: boolean; error?: string }>
  onInstallPlugin?: (plugin: CompanyPluginItemView) => Promise<{ installed: boolean; error?: string }>
  onRemovePlugin?: (plugin: CompanyPluginItemView) => Promise<{ removed: boolean; error?: string }>
  onInstallAllPlugins?: () => Promise<{ ok?: boolean; attempted: number; succeeded: number; failed: number; errors: string[] }>
  onSubmitSkill?: (payload: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }) => Promise<{ ok: boolean; error?: string }>
  onWithdrawSkillSubmission?: (id: string) => Promise<{ ok: boolean; error?: string }>
  onOpenSkillChat?: () => Promise<{ ok: boolean; reason?: 'unavailable' | 'draft-exists' | 'cancelled' | 'failed'; message?: string }>
}

const ALL_VIEW_PREVIEW_LIMIT = 6

export function CapabilitiesTab({
  mode,
  subTab,
  onSelectSubTab,
  skills,
  skillsLoaded,
  skillsLoading,
  skillsError,
  skillSubmissions,
  mcps,
  mcpsLoaded,
  mcpsLoading,
  mcpsError,
  plugins,
  pluginsLoaded,
  pluginsLoading,
  pluginsError,
  t,
  onRefreshSkills,
  onRefreshMcps,
  onRefreshPlugins,
  onToggleSkill,
  onToggleMcp,
  onInstallPlugin,
  onRemovePlugin,
  onInstallAllPlugins,
  onSubmitSkill,
  onWithdrawSkillSubmission,
  onOpenSkillChat,
}: CapabilitiesTabProps) {
  const [query, setQuery] = useState('')
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(null)
  const [openSubmitEpoch, setOpenSubmitEpoch] = useState<number>(0)

  const readOnly = mode !== 'server'
  const pendingPlugins = useMemo(() => plugins.filter(isPluginActionRequired), [plugins])
  const pluginsAttention = useMemo(
    () => plugins.some(p => p.lastError !== undefined || isPluginActionRequired(p)),
    [plugins],
  )
  const totalCount = (skillsLoaded ? skills.length : 0) + (mcpsLoaded ? mcps.length : 0) + (pluginsLoaded ? plugins.length : 0)
  const anyLoaded = skillsLoaded || mcpsLoaded || pluginsLoaded
  const anyLoading = skillsLoading || mcpsLoading || pluginsLoading

  const normalizedQuery = query.trim().toLowerCase()
  const matchedSkills = useMemo(() => {
    if (normalizedQuery === '') return skills
    return skills.filter((item) => {
      const hay = `${item.title} ${item.description ?? ''} ${item.id} ${(item.sourceProfiles ?? []).join(' ')}`.toLowerCase()
      return hay.includes(normalizedQuery)
    })
  }, [skills, normalizedQuery])

  const matchedMcps = useMemo(() => {
    if (normalizedQuery === '') return mcps
    return mcps.filter((item) => {
      const hay = `${item.title} ${item.description ?? ''} ${item.id} ${(item.sourceProfiles ?? []).join(' ')}`.toLowerCase()
      return hay.includes(normalizedQuery)
    })
  }, [mcps, normalizedQuery])

  const matchedPlugins = useMemo(() => {
    if (normalizedQuery === '') return plugins
    return plugins.filter((item) => {
      const hay = `${item.title} ${item.name} ${item.description ?? ''} ${(item.sourceProfiles ?? []).join(' ')}`.toLowerCase()
      return hay.includes(normalizedQuery)
    })
  }, [plugins, normalizedQuery])

  const handleRefreshActive = async (): Promise<void> => {
    if (subTab === 'skills') {
      await onRefreshSkills()
      return
    }
    if (subTab === 'mcps') {
      await onRefreshMcps()
      return
    }
    if (subTab === 'plugins') {
      await onRefreshPlugins()
      return
    }
    await Promise.all([onRefreshSkills(), onRefreshMcps(), onRefreshPlugins()])
  }

  const handleToggleSkillQuick = async (skill: CompanySkillItem, nextInstalled: boolean): Promise<void> => {
    setBusyKey(`skill:${skill.id}`)
    setFeedback({ text: nextInstalled ? t('wb.skills.installing') : t('wb.skills.removing'), isError: false })
    try {
      const result = await onToggleSkill(skill, nextInstalled)
      if (!result.saved) throw new Error(result.error ?? 'Operation failed')
      const synced = result.synced === true
      const text = nextInstalled
        ? synced ? t('wb.skills.installedOk', { name: skill.title }) : t('wb.skills.installedPending', { name: skill.title })
        : synced ? t('wb.skills.removedOk', { name: skill.title }) : t('wb.skills.removedPending', { name: skill.title })
      setFeedback({ text, isError: false })
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setBusyKey(null)
    }
  }

  const handleToggleMcpQuick = async (mcp: CompanyMcpItem, nextInstalled: boolean): Promise<void> => {
    setBusyKey(`mcp:${mcp.id}`)
    setFeedback({ text: nextInstalled ? t('wb.mcps.enabling') : t('wb.mcps.disabling'), isError: false })
    try {
      const result = await onToggleMcp(mcp, nextInstalled)
      if (!result.saved) throw new Error(result.error ?? 'Operation failed')
      const synced = result.synced === true
      const text = nextInstalled
        ? synced ? t('wb.mcps.enabledOk', { name: mcp.title }) : t('wb.mcps.enabledPending', { name: mcp.title })
        : synced ? t('wb.mcps.disabledOk', { name: mcp.title }) : t('wb.mcps.disabledPending', { name: mcp.title })
      setFeedback({ text, isError: false })
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setBusyKey(null)
    }
  }

  const handleInstallPluginQuick = async (plugin: CompanyPluginItemView): Promise<void> => {
    if (onInstallPlugin === undefined) return
    setBusyKey(`plugin:${plugin.name}`)
    setFeedback({ text: t('wb.plugins.installing', { name: plugin.title }), isError: false })
    try {
      const res = await onInstallPlugin(plugin)
      if (!res.installed) throw new Error(res.error ?? 'Operation failed')
      setFeedback({ text: t('wb.plugins.installedOk', { name: plugin.title }), isError: false })
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setBusyKey(null)
    }
  }

  const handleInstallAllQuick = async (): Promise<void> => {
    if (onInstallAllPlugins === undefined) return
    setBatchBusy(true)
    setFeedback({ text: t('wb.plugins.installingAll'), isError: false })
    try {
      const res = await onInstallAllPlugins()
      if (res.ok === false || (res.failed === 0 && res.errors.length > 0)) {
        setFeedback({ text: res.errors[0] ?? 'Operation failed', isError: true })
      } else if (res.failed > 0) {
        setFeedback({
          text: t('wb.plugins.installAllPartial', { ok: res.succeeded, fail: res.failed, err: res.errors[0] ?? '' }),
          isError: true,
        })
      } else {
        setFeedback({ text: t('wb.plugins.installAllOk', { count: res.succeeded }), isError: false })
      }
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setBatchBusy(false)
    }
  }

  const showMcpsSubTab = !mcpsLoaded || mcps.length > 0 || mcpsError !== null || subTab === 'mcps'
  const showPluginsSubTab = !pluginsLoaded || plugins.length > 0 || pluginsError !== null || subTab === 'plugins'

  const subTabs: Array<{ id: CapabilitiesSubTab; label: string; count?: number; attention?: boolean }> = [
    { id: 'all', label: t('wb.filter.all'), count: anyLoaded ? totalCount : undefined },
    { id: 'skills', label: t('wb.cap.skills'), count: skillsLoaded ? skills.length : undefined },
    ...(showMcpsSubTab ? [{ id: 'mcps' as const, label: t('wb.cap.mcps'), count: mcpsLoaded ? mcps.length : undefined }] : []),
    ...(showPluginsSubTab ? [{ id: 'plugins' as const, label: t('wb.cap.plugins'), count: pluginsLoaded ? plugins.length : undefined, attention: pluginsAttention }] : []),
  ]

  const handleSubTabKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>): void => {
    const count = subTabs.length
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % count
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = count - 1
    if (nextIndex === null) return
    const nextItem = subTabs[nextIndex]
    if (nextItem === undefined) return
    event.preventDefault()
    onSelectSubTab(nextItem.id)
    if (typeof document !== 'undefined') {
      const nextEl = document.getElementById(`dsh-wb-cap-tab-${nextItem.id}`)
      if (nextEl instanceof HTMLElement) nextEl.focus()
    }
  }

  const activeSubTabId = `dsh-wb-cap-tab-${subTab}`
  const activePanelId = `dsh-wb-cap-panel-${subTab}`

  const totalMatches = matchedSkills.length + matchedMcps.length + matchedPlugins.length
  const visibleSkills = normalizedQuery === '' ? matchedSkills.slice(0, ALL_VIEW_PREVIEW_LIMIT) : matchedSkills
  const visibleMcps = normalizedQuery === '' ? matchedMcps.slice(0, ALL_VIEW_PREVIEW_LIMIT) : matchedMcps
  const visiblePlugins = normalizedQuery === '' ? matchedPlugins.slice(0, ALL_VIEW_PREVIEW_LIMIT) : matchedPlugins

  return (
    <div className="dsh_wb_inner">
      {mode === 'file' && (
        <div className="dsh_wb_notice">
          {t(subTab === 'plugins' ? 'wb.plugins.fileModeNote' : 'wb.cap.fileModeNote')}
        </div>
      )}

      <div className="dsh_wb_subTabsRow">
        <div className="dsh_wb_subTabs" role="tablist" aria-label={t('wb.tab.capabilities')}>
          {subTabs.map((item, index) => {
            const selected = subTab === item.id
            return (
              <button
                key={item.id}
                id={`dsh-wb-cap-tab-${item.id}`}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected ? 'true' : 'false'}
                aria-controls={selected ? activePanelId : undefined}
                className={`dsh_wb_subTab ${selected ? 'is-active' : ''}`}
                onClick={() => { onSelectSubTab(item.id) }}
                onKeyDown={(event) => { handleSubTabKeyDown(index, event) }}
              >
                <span>{item.label}</span>
                {item.count !== undefined && <span className="dsh_wb_tabCount">{item.count}</span>}
                {item.attention === true && <span className="dsh_wb_tabDot" aria-hidden="true" />}
              </button>
            )
          })}
        </div>
        <div className="dsh_wb_subTabActions">
          {subTab === 'all' && mode === 'server' && onOpenSkillChat !== undefined && (
            <button
              type="button"
              className="dsh_wb_btn"
              onClick={() => {
                void onOpenSkillChat().then((res) => {
                  if (!res.ok) {
                    const text = res.reason === 'draft-exists'
                      ? t('wb.skills.chatDraftExists')
                      : res.reason === 'unavailable'
                        ? t('wb.skills.chatUnavailable')
                        : (res.message ?? t('wb.skills.chatUnavailable'))
                    setFeedback({ text, isError: res.reason === 'failed' })
                  }
                })
              }}
            >
              {t('wb.skills.chatSubmitBtn')}
            </button>
          )}
          {subTab === 'all' && mode === 'server' && onSubmitSkill !== undefined && (
            <button
              type="button"
              className="dsh_wb_btn"
              onClick={() => {
                setOpenSubmitEpoch((n) => n + 1)
                onSelectSubTab('skills')
              }}
            >
              {t('wb.skills.submitBtn')}
            </button>
          )}
          <Tooltip label={t('wb.refresh')}>
            <button
              type="button"
              className="dsh_wb_iconBtn"
              aria-label={t('wb.refresh')}
              disabled={anyLoading || batchBusy}
              onClick={() => { void handleRefreshActive() }}
            >
              <RefreshIcon size={15} />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="dsh_wb_capBar">
        <div className="dsh_wb_searchWrap">
          <span className="dsh_wb_searchIcon"><SearchIcon /></span>
          <input
            type="search"
            className="dsh_wb_input has-icon"
            value={query}
            aria-label={t('wb.cap.searchPlaceholder')}
            placeholder={t('wb.cap.searchPlaceholder')}
            onChange={(event) => { setQuery(event.target.value) }}
          />
        </div>
      </div>

      <div id={activePanelId} role="tabpanel" aria-labelledby={activeSubTabId} className="dsh_wb_inner">
      {subTab === 'all' && (
        <>
          {pendingPlugins.length > 0 && (
            <div className="dsh_wb_actionBanner is-warn" role="status">
              <div className="dsh_wb_actionBannerMain">
                <span className="dsh_wb_pillDot" aria-hidden="true" />
                <span>{t('wb.cap.pendingPluginsBanner', { count: pendingPlugins.length })}</span>
              </div>
              <div className="dsh_wb_groupControl">
                <button
                  type="button"
                  className="dsh_wb_btn"
                  onClick={() => { onSelectSubTab('plugins') }}
                >
                  {t('wb.cap.viewPlugins')}
                </button>
                {onInstallAllPlugins !== undefined && (
                  <button
                    type="button"
                    className="dsh_wb_btn is-primary"
                    disabled={batchBusy || busyKey !== null}
                    onClick={() => { void handleInstallAllQuick() }}
                  >
                    {batchBusy ? t('wb.plugins.installingAll') : t('wb.plugins.installAllBtn', { count: pendingPlugins.length })}
                  </button>
                )}
              </div>
            </div>
          )}

          {(skillsError !== null || mcpsError !== null || pluginsError !== null) && (
            <div className="dsh_wb_notice is-err" role="alert">
              {[skillsError, mcpsError, pluginsError].filter(Boolean).join(' · ')}
            </div>
          )}

          {feedback !== null && (
            <div className={`dsh_wb_notice ${feedback.isError ? 'is-err' : 'is-ok'}`} role={feedback.isError ? 'alert' : 'status'}>
              {feedback.text}
            </div>
          )}

          {!anyLoaded && anyLoading ? (
            <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
          ) : totalMatches === 0 ? (
            <div className="dsh_wb_empty">
              {totalCount === 0 ? t('wb.cap.empty') : t('wb.cap.noMatch')}
            </div>
          ) : (
            <div className="dsh_wb_settingsInner">
              {visibleSkills.length > 0 && (
                <section className="dsh_wb_group">
                  <div className="dsh_wb_groupTitleRow">
                    <h2 className="dsh_wb_groupTitle">
                      {t('wb.cap.skills')}
                      <span className="dsh_wb_badge">{matchedSkills.length}</span>
                    </h2>
                    <button type="button" className="dsh_wb_linkRowBtn" onClick={() => { onSelectSubTab('skills') }}>
                      <span>{t('wb.cap.manageAll')}</span>
                      <ChevronRightIcon size={14} />
                    </button>
                  </div>
                  <div className="dsh_wb_grid">
                    {visibleSkills.map((skill) => (
                      <section key={skill.id} className="dsh_wb_card">
                        <div className="dsh_wb_cardHead">
                          <h3 className="dsh_wb_cardTitle">{skill.title}</h3>
                          <span className="dsh_wb_badge">v{skill.version}</span>
                        </div>
                        {skill.description !== undefined && skill.description !== '' && (
                          <p className="dsh_wb_cardDesc">{skill.description}</p>
                        )}
                        <div className="dsh_wb_cardFoot">
                          {skill.distribution === 'profile' ? (
                            <span className="dsh_wb_badge is-ok">{t('wb.skills.profileBadge')}</span>
                          ) : skill.distribution === 'everyone' || readOnly ? (
                            <span className="dsh_wb_badge is-ok">{t('wb.skills.everyoneBadge')}</span>
                          ) : (
                            <>
                              <span className={`dsh_wb_badge ${skill.installed ? 'is-ok' : ''}`}>
                                {skill.installed ? t('wb.skills.installedBadge') : t('wb.filter.optional')}
                              </span>
                              <button
                                type="button"
                                className={`dsh_wb_btn ${skill.installed ? 'is-danger' : ''}`}
                                disabled={busyKey !== null || batchBusy}
                                onClick={() => { void handleToggleSkillQuick(skill, !skill.installed) }}
                              >
                                {skill.installed ? t('wb.skills.remove') : t('wb.skills.install')}
                              </button>
                            </>
                          )}
                        </div>
                      </section>
                    ))}
                  </div>
                </section>
              )}

              {visibleMcps.length > 0 && (
                <section className="dsh_wb_group">
                  <div className="dsh_wb_groupTitleRow">
                    <h2 className="dsh_wb_groupTitle">
                      {t('wb.cap.mcps')}
                      <span className="dsh_wb_badge">{matchedMcps.length}</span>
                    </h2>
                    <button type="button" className="dsh_wb_linkRowBtn" onClick={() => { onSelectSubTab('mcps') }}>
                      <span>{t('wb.cap.manageAll')}</span>
                      <ChevronRightIcon size={14} />
                    </button>
                  </div>
                  <div className="dsh_wb_grid">
                    {visibleMcps.map((mcp) => (
                      <section key={mcp.id} className="dsh_wb_card">
                        <div className="dsh_wb_cardHead">
                          <h3 className="dsh_wb_cardTitle">{mcp.title}</h3>
                          <span className="dsh_wb_badge">
                            {mcp.transport === 'stdio' ? t('wb.filter.stdio') : t('wb.filter.http')}
                          </span>
                        </div>
                        {mcp.description !== undefined && mcp.description !== '' && (
                          <p className="dsh_wb_cardDesc">{mcp.description}</p>
                        )}
                        <div className="dsh_wb_cardFoot">
                          {mcp.distribution === 'profile' ? (
                            <span className="dsh_wb_badge is-ok">{t('wb.mcps.profileBadge')}</span>
                          ) : mcp.distribution === 'everyone' || readOnly ? (
                            <span className="dsh_wb_badge is-ok">{t('wb.mcps.everyoneBadge')}</span>
                          ) : (
                            <>
                              <span className={`dsh_wb_badge ${mcp.installed ? 'is-ok' : ''}`}>
                                {mcp.installed ? t('wb.mcps.enabledBadge') : t('wb.filter.optional')}
                              </span>
                              <button
                                type="button"
                                className={`dsh_wb_btn ${mcp.installed ? 'is-danger' : ''}`}
                                disabled={busyKey !== null || batchBusy}
                                onClick={() => { void handleToggleMcpQuick(mcp, !mcp.installed) }}
                              >
                                {mcp.installed ? t('wb.mcps.disable') : t('wb.mcps.enable')}
                              </button>
                            </>
                          )}
                        </div>
                      </section>
                    ))}
                  </div>
                </section>
              )}

              {visiblePlugins.length > 0 && (
                <section className="dsh_wb_group">
                  <div className="dsh_wb_groupTitleRow">
                    <h2 className="dsh_wb_groupTitle">
                      {t('wb.cap.plugins')}
                      <span className="dsh_wb_badge">{matchedPlugins.length}</span>
                    </h2>
                    <button type="button" className="dsh_wb_linkRowBtn" onClick={() => { onSelectSubTab('plugins') }}>
                      <span>{t('wb.cap.manageAll')}</span>
                      <ChevronRightIcon size={14} />
                    </button>
                  </div>
                  <div className="dsh_wb_grid">
                    {visiblePlugins.map((plugin) => {
                      const isDisabled = plugin.installed && !plugin.satisfied && plugin.active === false
                      const isDisabledOnly = isDisabled && (plugin.version === '' || plugin.installedVersion === plugin.version)
                      const statusTone = plugin.lastError !== undefined
                        ? 'is-err'
                        : plugin.satisfied
                          ? 'is-ok'
                          : isPluginActionRequired(plugin)
                            ? 'is-warn'
                            : ''
                      const statusLabel = plugin.lastError !== undefined
                        ? t('wb.plugins.statusFailed')
                        : plugin.satisfied
                          ? t('wb.plugins.statusInstalled')
                          : isDisabled
                            ? t('wb.plugins.statusDisabled')
                            : plugin.installed
                              ? t('wb.plugins.statusNeedsUpdate', { current: plugin.installedVersion ?? '?' })
                              : t('wb.plugins.statusNotInstalled')
                      return (
                        <section key={plugin.name} className="dsh_wb_card">
                          <div className="dsh_wb_cardHead">
                            <div>
                              <h3 className="dsh_wb_cardTitle">{plugin.title}</h3>
                              <div className="dsh_wb_mono">
                                {plugin.name}{plugin.version !== '' ? `@${plugin.version}` : ''}
                              </div>
                            </div>
                          </div>
                          {plugin.description !== undefined && plugin.description !== '' && (
                            <p className="dsh_wb_cardDesc">{plugin.description}</p>
                          )}
                          <div className="dsh_wb_cardFoot">
                            <span className={`dsh_wb_badge ${statusTone}`}>{statusLabel}</span>
                            {!plugin.satisfied && onInstallPlugin !== undefined && (
                              <button
                                type="button"
                                className="dsh_wb_btn"
                                disabled={busyKey !== null || batchBusy}
                                onClick={() => { void handleInstallPluginQuick(plugin) }}
                              >
                                {busyKey === `plugin:${plugin.name}`
                                  ? t('wb.plugins.installingBtn')
                                  : plugin.lastError !== undefined
                                    ? t('wb.plugins.retryBtn')
                                    : isDisabledOnly
                                      ? t('wb.plugins.enableBtn')
                                      : t('wb.plugins.installBtn')}
                              </button>
                            )}
                          </div>
                        </section>
                      )
                    })}
                  </div>
                </section>
              )}
            </div>
          )}
        </>
      )}

      {subTab === 'skills' && (
        <SkillsTab
          mode={mode}
          skills={skills}
          submissions={skillSubmissions}
          loading={skillsLoading}
          error={skillsError}
          t={t}
          embedded
          externalQuery={query}
          openSubmitEpoch={openSubmitEpoch}
          onRefresh={onRefreshSkills}
          onToggleSkill={onToggleSkill}
          onSubmitSkill={onSubmitSkill}
          onWithdrawSkillSubmission={onWithdrawSkillSubmission}
          onOpenSkillChat={onOpenSkillChat}
        />
      )}

      {subTab === 'mcps' && (
        <McpsTab
          mode={mode}
          mcps={mcps}
          loading={mcpsLoading}
          error={mcpsError}
          t={t}
          embedded
          externalQuery={query}
          onRefresh={onRefreshMcps}
          onToggleMcp={onToggleMcp}
        />
      )}

      {subTab === 'plugins' && (
        <PluginsTab
          mode={mode}
          plugins={plugins}
          loading={pluginsLoading}
          error={pluginsError}
          t={t}
          embedded
          externalQuery={query}
          onRefresh={onRefreshPlugins}
          onInstallPlugin={onInstallPlugin}
          onRemovePlugin={onRemovePlugin}
          onInstallAllPending={onInstallAllPlugins}
        />
      )}
      </div>
    </div>
  )
}
