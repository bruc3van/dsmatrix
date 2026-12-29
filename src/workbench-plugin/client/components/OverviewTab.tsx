import { useEffect, useMemo, useRef, useState } from 'react'
import { describeAgentRuntime } from '../shared/agent-runtime-copy.ts'
import { formatSessionDisplayTitle } from '../shared/exec-format.ts'
import { formatQuotaRuleLine } from '../shared/quota-format.ts'
import { formatDeniedTools } from '../shared/tool-labels.ts'
import type { ExecutionDispatchDraft, SettingsSectionId, WorkbenchTabId } from '../bridge.ts'
import {
  AccountOrgIcon,
  ChevronRightIcon,
  RefreshIcon,
  ShieldIcon,
  TerminalBoxIcon,
} from '../icons.tsx'
import type {
  CompanyPluginItemView,
  CompanyQuotaItem,
  ConnectionStatus,
  CrossDeviceSessionItem,
  DesktopBridge,
  EnterpriseAccountOverview,
  MemberWorkspaceSummaryView,
  SecurityGuardStateView,
  TranslateFn,
} from '../types.ts'
import { isPluginActionRequired } from './PluginsTab.tsx'
import { Tooltip } from './Tooltip.tsx'

export interface OverviewTabProps {
  status: ConnectionStatus
  plugins?: CompanyPluginItemView[]
  quotas: CompanyQuotaItem[]
  quotasLoading?: boolean
  quotasError?: string | null
  quotasTimeZone: string
  quotaHighlightEpoch?: number
  account: EnterpriseAccountOverview | null
  accountLoading: boolean
  accountError?: string | null
  workspaceSummary?: MemberWorkspaceSummaryView | null
  sessionsCatalog?: CrossDeviceSessionItem[]
  chinese: boolean
  t: TranslateFn
  onSelectTab: (tab: WorkbenchTabId) => void
  onSelectSettingsSection?: (section: SettingsSectionId) => void
  onDispatchSession?: (draft: ExecutionDispatchDraft) => void
  onRefreshQuotas?: () => Promise<void>
  onRefreshSessions?: () => Promise<void>
  onClearQuotaHighlight?: (epoch?: number) => void
  bridge?: DesktopBridge
}

function formatTime(value: number | string | undefined, chinese: boolean): string {
  if (value === undefined) return '—'
  try {
    return new Date(value).toLocaleString(chinese ? 'zh-CN' : 'en-US')
  } catch {
    return String(value)
  }
}

function quotaRatio(q: CompanyQuotaItem): number {
  if (q.amount <= 0) return q.spent ? 100 : 0
  return Math.min(100, Math.round((q.used / q.amount) * 100))
}

function tierLabel(tier: 'relaxed' | 'standard' | 'strict' | undefined, t: TranslateFn): string {
  if (tier === 'strict') return t('sec.tier.strict')
  if (tier === 'relaxed') return t('sec.tier.relaxed')
  return t('sec.tier.standard')
}

function dlpActionLabel(action: 'audit' | 'redact' | 'block' | undefined, t: TranslateFn): string {
  if (action === 'block') return t('sec.action.block')
  if (action === 'redact') return t('sec.action.redact')
  return t('sec.action.audit')
}

export function OverviewTab({
  status,
  plugins = [],
  quotas,
  quotasLoading = false,
  quotasError = null,
  quotasTimeZone,
  quotaHighlightEpoch = 0,
  account,
  accountLoading,
  accountError = null,
  workspaceSummary = null,
  sessionsCatalog = [],
  chinese,
  t,
  onSelectTab,
  onSelectSettingsSection,
  onDispatchSession,
  onRefreshQuotas,
  onRefreshSessions,
  onClearQuotaHighlight,
  bridge,
}: OverviewTabProps) {
  const [quotaFilter, setQuotaFilter] = useState<'all' | 'llm' | 'mcp'>('all')
  const [quotasExpanded, setQuotasExpanded] = useState(false)
  const [sessionsExpanded, setSessionsExpanded] = useState(false)
  const [quotaHighlighted, setQuotaHighlighted] = useState(false)
  const [secState, setSecState] = useState<SecurityGuardStateView | null>(null)
  const quotaCardRef = useRef<HTMLElement | null>(null)
  const handledEpochRef = useRef(0)
  const onClearQuotaHighlightRef = useRef(onClearQuotaHighlight)
  onClearQuotaHighlightRef.current = onClearQuotaHighlight

  const ent = status.enterprise
  const entMode = ent?.mode
  const entRevision = ent?.revision
  const entLastCheckedAt = ent?.lastCheckedAt
  const securityBridge = bridge?.security
  useEffect(() => {
    if (securityBridge === undefined) return
    let cancelled = false
    void securityBridge.getState().then((next) => {
      if (!cancelled) setSecState(next)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [securityBridge, entMode, entRevision, entLastCheckedAt])

  useEffect(() => {
    if (quotaHighlightEpoch <= 0) {
      handledEpochRef.current = 0
      setQuotaHighlighted(false)
      return
    }
    if (quotaHighlightEpoch === handledEpochRef.current) return
    handledEpochRef.current = quotaHighlightEpoch
    setQuotaHighlighted(true)
    quotaCardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    const activeEpoch = quotaHighlightEpoch
    const timer = window.setTimeout(() => {
      setQuotaHighlighted(false)
      onClearQuotaHighlightRef.current?.(activeEpoch)
    }, 2200)
    return () => {
      window.clearTimeout(timer)
      onClearQuotaHighlightRef.current?.(activeEpoch)
    }
  }, [quotaHighlightEpoch])

  const safeQuotas = useMemo(() => (Array.isArray(quotas) ? quotas : []), [quotas])
  const pendingPlugins = useMemo(
    () => (Array.isArray(plugins) ? plugins.filter(isPluginActionRequired) : []),
    [plugins],
  )
  const hasMultipleQuotaTypes = safeQuotas.some(q => q.targetType === 'llm') && safeQuotas.some(q => q.targetType === 'mcp')
  const showQuotaFilters = entMode === 'server' && safeQuotas.length > 4 && hasMultipleQuotaTypes
  const effectiveQuotaFilter: 'all' | 'llm' | 'mcp' = showQuotaFilters ? quotaFilter : 'all'

  const filteredQuotas = useMemo(() => {
    if (effectiveQuotaFilter === 'all') return safeQuotas
    return safeQuotas.filter(q => q.targetType === effectiveQuotaFilter)
  }, [safeQuotas, effectiveQuotaFilter])

  if (ent === undefined || ent.mode === 'personal') return null

  const problems = ent.problems ?? []
  const policy = ent.policy
  const models = Array.isArray(policy?.models) ? policy.models : []
  const deniedTools = Array.isArray(policy?.deniedTools) ? policy.deniedTools : []
  const deniedLabel = deniedTools.length > 0 ? formatDeniedTools(deniedTools, chinese) : ''
  const showQuotaExpand = filteredQuotas.length > 4
  const visibleQuotas = quotasExpanded ? filteredQuotas : filteredQuotas.slice(0, 4)

  const openSettings = (section: SettingsSectionId): void => {
    if (onSelectSettingsSection !== undefined) {
      onSelectSettingsSection(section)
    } else {
      onSelectTab(section)
    }
  }

  const runtimeModel = status.agentRuntime !== undefined
    ? describeAgentRuntime(status.agentRuntime, chinese)
    : null
  const recentBlocked = (secState?.recentEvents ?? []).filter(e => e.action === 'security.blocked').length
  const recentTotal = secState?.recentEvents.length ?? 0
  const gwEnabled = secState?.gatewayDlpSummary?.enabled === true
  const secCloudText = gwEnabled
    ? t('wb.overview.secCloudOn', { action: dlpActionLabel(secState.gatewayDlpSummary?.action, t) })
    : t('wb.overview.secCloudOff')
  const secSummaryLine = secState === null
    ? t('sec.enterpriseShortFallback')
    : t('wb.overview.secSummary', { cloud: secCloudText, tier: tierLabel(secState.effectivePolicy?.profile, t) })
  const secMetaLine = recentBlocked > 0
    ? t('wb.overview.secBlockedCount', { n: recentBlocked })
    : recentTotal > 0
      ? t('wb.overview.secEventCount', { n: recentTotal })
      : t('wb.overview.secNoEvents')

  const currentDevice = account?.devices.find(d => d.current)
  const desktopDeviceCount = account !== null
    ? account.devices.filter(d => d.deviceKind === undefined || d.deviceKind === 'desktop').length
    : 0
  const deviceSummaryLine = account !== null
    ? (account.deviceLimit.max > 0
        ? t('wb.overview.devicesLimit', { count: desktopDeviceCount, max: account.deviceLimit.max })
        : t('wb.overview.devicesUnlimited', { count: account.devices.length }))
    : accountLoading
      ? t('wb.kpi.loading')
      : ent.user ?? t('wb.defaultOrg')
  const deviceMetaLine = currentDevice?.hostname ?? (ent.mode === 'file' ? t('wb.overview.modeFile') : t('wb.overview.manageAccount'))

  return (
    <div className="dsh_wb_inner">
      {problems.length > 0 && (
        <div className="dsh_wb_notice is-err" role="alert">
          {problems.join(chinese ? '；' : '; ')}
        </div>
      )}

      {pendingPlugins.length > 0 && (
        <div className="dsh_wb_actionBanner is-warn" role="status">
          <div className="dsh_wb_actionBannerMain">
            <span className="dsh_wb_pillDot" aria-hidden="true" />
            <span>{t('wb.cap.pendingPluginsBanner', { count: pendingPlugins.length })}</span>
          </div>
          <button
            type="button"
            className="dsh_wb_btn"
            onClick={() => { onSelectTab('plugins') }}
          >
            {t('wb.overview.goHandle')}
          </button>
        </div>
      )}

      <div className="dsh_wb_splitGrid">
        <section className="dsh_wb_card">
          <div className="dsh_wb_cardHead">
            <h2 className="dsh_wb_cardTitle">{t('wb.overview.policyConnCard')}</h2>
            <span className="dsh_wb_badge">{ent.organization ?? t('wb.defaultOrg')}</span>
          </div>
          <dl className="dsh_wb_facts">
            {ent.mode === 'server' && (
              <>
                <dt>{t('wb.overview.profiles')}</dt>
                <dd>
                  {account !== null && account.profiles.length > 0 ? (
                    <div className="dsh_wb_chips">
                      {account.profiles.map(p => (
                        <span key={p.id} className="dsh_wb_chip">{p.name}</span>
                      ))}
                    </div>
                  ) : accountLoading
                    ? t('wb.kpi.loading')
                    : accountError !== null
                      ? <span className="is-err">{t('wb.overview.accountLoadFailed', { error: accountError })}</span>
                      : t('wb.overview.noProfiles')}
                </dd>
              </>
            )}
            {status.runtimeEnvironment === 'web_managed' && workspaceSummary !== null && (
              <>
                <dt>{t('wb.overview.workspaceTier')}</dt>
                <dd>
                  <div className="dsh_wb_chips">
                    <span className="dsh_wb_tag">
                      {workspaceSummary.workspaceKind === 'virtual_desktop'
                        ? t('wb.overview.workspaceKind.virtual_desktop')
                        : t('wb.overview.workspaceKind.web')}
                    </span>
                    {workspaceSummary.pendingWorkspaceKind === 'virtual_desktop' && (
                      <span className="dsh_wb_tag is-warn">{t('wb.overview.workspaceEscalating')}</span>
                    )}
                    {workspaceSummary.lockedByAdmin && (
                      <span className="dsh_wb_tag is-warn">{t('wb.overview.workspaceLockedByAdmin')}</span>
                    )}
                  </div>
                </dd>
              </>
            )}
            <dt>{t('wb.overview.models')}</dt>
            <dd>
              {models.length > 0 ? (
                <div className="dsh_wb_modelsCol">
                  <div className="dsh_wb_chips">
                    {models.map((m) => {
                      const isDefault = policy?.defaultModel === m
                      return (
                        <span key={m} className={`dsh_wb_chip ${isDefault ? 'is-default' : ''}`}>
                          {m}
                        </span>
                      )
                    })}
                  </div>
                  <div className="dsh_wb_groupHint">
                    {policy?.defaultModel !== undefined
                      ? t('wb.kpi.modelsSub', { model: policy.defaultModel })
                      : t('wb.kpi.noDefaultModel')}
                  </div>
                </div>
              ) : t('wb.overview.noModels')}
            </dd>
            {deniedLabel !== '' && (
              <>
                <dt>{t('wb.overview.deniedTools')}</dt>
                <dd>
                  <div className="dsh_wb_chips">
                    <span className="dsh_wb_chip is-warn">{deniedLabel}</span>
                  </div>
                </dd>
              </>
            )}
          </dl>

          <details className="dsh_wb_details">
            <summary className="dsh_wb_detailsSummary">
              {t('wb.overview.techDetails')}
            </summary>
            <dl className="dsh_wb_facts">
              <dt>{t('wb.overview.mode')}</dt>
              <dd>{ent.mode === 'file' ? t('wb.overview.modeFile') : t('wb.overview.modeServer')}</dd>
              {ent.revision !== undefined && (
                <>
                  <dt>{t('wb.overview.policyCard')}</dt>
                  <dd>{t('wb.rev', { n: ent.revision })}</dd>
                </>
              )}
              {ent.lastCheckedAt !== undefined && (
                <>
                  <dt>{t('wb.overview.lastCheck')}</dt>
                  <dd>{formatTime(ent.lastCheckedAt, chinese)}</dd>
                </>
              )}
              {status.runtimeEnvironment === 'web_managed' && workspaceSummary !== null && (
                <>
                  <dt>{t('wb.overview.workspaceCapabilities')}</dt>
                  <dd>
                    <div className="dsh_wb_chips">
                      {workspaceSummary.browserPoolEnabled && (
                        <span className="dsh_wb_tag is-ok">{t('wb.overview.workspaceBrowserPoolOn')}</span>
                      )}
                      {workspaceSummary.autoEscalate && !workspaceSummary.lockedByAdmin && (
                        <span className="dsh_wb_tag">{t('wb.overview.workspaceAutoEscalateOn')}</span>
                      )}
                      {!workspaceSummary.browserPoolEnabled && (!workspaceSummary.autoEscalate || workspaceSummary.lockedByAdmin) && (
                        <span>{t('wb.overview.none')}</span>
                      )}
                    </div>
                  </dd>
                </>
              )}
              <dt>{t('wb.overview.webSearch')}</dt>
              <dd>{t('wb.overview.webSearchUnavailable')}</dd>
              {deniedLabel === '' && (
                <>
                  <dt>{t('wb.overview.deniedTools')}</dt>
                  <dd>{t('wb.overview.none')}</dd>
                </>
              )}
              {ent.managedFile !== undefined && (
                <>
                  <dt>{t('wb.overview.managedFile')}</dt>
                  <dd className="dsh_wb_mono">{ent.managedFile}</dd>
                </>
              )}
            </dl>
          </details>
        </section>

        <section
          ref={quotaCardRef}
          className={`dsh_wb_card ${quotaHighlighted ? 'is-highlighted' : ''}`}
        >
          <div className="dsh_wb_cardHead">
            <h2 className="dsh_wb_cardTitle">{t('wb.overview.quotaCard')}</h2>
            <div className="dsh_wb_groupControl">
              {showQuotaFilters && (
                <div className="dsh_wb_filters">
                  {([
                    ['all', 'wb.filter.all'],
                    ['llm', 'wb.quotas.filterLlm'],
                    ['mcp', 'wb.quotas.filterMcp'],
                  ] as const).map(([key, labelKey]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={effectiveQuotaFilter === key ? 'true' : 'false'}
                      className={`dsh_wb_filterPill ${effectiveQuotaFilter === key ? 'is-active' : ''}`}
                      onClick={() => { setQuotaFilter(key) }}
                    >
                      {t(labelKey)}
                    </button>
                  ))}
                </div>
              )}
              {ent.mode === 'server' && onRefreshQuotas !== undefined && (
                <Tooltip label={t('wb.refresh')}>
                  <button
                    type="button"
                    className="dsh_wb_iconBtn"
                    aria-label={t('wb.refresh')}
                    disabled={quotasLoading}
                    onClick={() => { void onRefreshQuotas() }}
                  >
                    <RefreshIcon size={15} />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          {quotasError !== null && (
            <div className="dsh_wb_notice is-err is-compact" role="alert">{quotasError}</div>
          )}

          {visibleQuotas.length === 0 ? (
            <div className="dsh_wb_quotaEmptyInline">
              <div className="dsh_wb_groupLabel">{t('wb.quotas.emptyTitle')}</div>
              <p className="dsh_wb_cardDesc">{t('wb.quotas.emptyDesc')}</p>
            </div>
          ) : (
            <div className="dsh_wb_quotaList">
              {visibleQuotas.map((q) => {
                const pct = quotaRatio(q)
                const line = formatQuotaRuleLine(q, quotasTimeZone, !chinese)
                const fillTone = q.spent || pct >= 100 ? 'is-err' : pct >= 80 ? 'is-warn' : ''
                return (
                  <div key={q.id} className="dsh_wb_quotaItem">
                    <div className="dsh_wb_cardHead">
                      <span className="dsh_wb_quotaTitle">{line.title}</span>
                      <span className="dsh_wb_quotaPct">{pct}%</span>
                    </div>
                    <div className="dsh_wb_progressTrack">
                      <div className={`dsh_wb_progressFill ${fillTone}`} style={{ width: `${String(pct)}%` }} />
                    </div>
                    <div className="dsh_wb_quotaFoot">
                      <span className="dsh_wb_groupHint">{line.detail}</span>
                      <span className={`dsh_wb_badge ${q.spent ? 'is-err' : ''}`}>
                        {q.spent
                          ? t('wb.quotas.exhausted')
                          : q.action === 'fallback' && q.fallbackModel !== null
                            ? t('wb.quotas.fallback', { model: q.fallbackModel })
                            : t('wb.quotas.block')}
                      </span>
                    </div>
                  </div>
                )
              })}
              {showQuotaExpand && (
                <div>
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    onClick={() => { setQuotasExpanded(prev => !prev) }}
                  >
                    {quotasExpanded
                      ? t('wb.quotas.collapse')
                      : t('wb.quotas.expandAll', { n: filteredQuotas.length })}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      <div className="dsh_wb_statusGrid">
        {securityBridge !== undefined && (
          <button
            type="button"
            className="dsh_wb_statusCard"
            onClick={() => { openSettings('security') }}
          >
            <div className="dsh_wb_statusCardHead">
              <span className="dsh_wb_statusCardIcon"><ShieldIcon size={16} /></span>
              <span className="dsh_wb_statusCardTitle">{t('set.nav.security')}</span>
              <span className="dsh_wb_statusCardArrow"><ChevronRightIcon size={14} /></span>
            </div>
            <div className="dsh_wb_statusCardVal">{secSummaryLine}</div>
            <div className="dsh_wb_groupHint">{secMetaLine}</div>
          </button>
        )}

        {runtimeModel !== null && (
          <button
            type="button"
            className="dsh_wb_statusCard"
            onClick={() => { openSettings('runtime') }}
          >
            <div className="dsh_wb_statusCardHead">
              <span className="dsh_wb_statusCardIcon"><TerminalBoxIcon size={16} /></span>
              <span className="dsh_wb_statusCardTitle">{t('set.nav.runtime')}</span>
              {runtimeModel.attention && <span className="dsh_wb_navDot is-warn" aria-hidden="true" />}
              <span className="dsh_wb_statusCardArrow"><ChevronRightIcon size={14} /></span>
            </div>
            <div className="dsh_wb_statusCardVal">{runtimeModel.pythonLabel} · {runtimeModel.officeLabel}</div>
            <div className="dsh_wb_groupHint">{runtimeModel.heroTitle}</div>
          </button>
        )}

        <button
          type="button"
          className="dsh_wb_statusCard"
          onClick={() => { openSettings('account') }}
        >
          <div className="dsh_wb_statusCardHead">
            <span className="dsh_wb_statusCardIcon"><AccountOrgIcon size={16} /></span>
            <span className="dsh_wb_statusCardTitle">{t('set.nav.account')}</span>
            <span className="dsh_wb_statusCardArrow"><ChevronRightIcon size={14} /></span>
          </div>
          <div className="dsh_wb_statusCardVal">{deviceSummaryLine}</div>
          <div className="dsh_wb_groupHint">{deviceMetaLine}</div>
        </button>
      </div>

      {ent.mode === 'server' && (
        <section className="dsh_wb_card">
          <div className="dsh_wb_cardHead">
            <h2 className="dsh_wb_cardTitle">{t('wb.overview.sessionsCard')}</h2>
            <div className="dsh_wb_groupControl">
              <span className="dsh_wb_badge">{sessionsCatalog.length}</span>
              {onRefreshSessions !== undefined && (
                <Tooltip label={t('wb.refresh')}>
                  <button
                    type="button"
                    className="dsh_wb_iconBtn"
                    aria-label={t('wb.refresh')}
                    onClick={() => { void onRefreshSessions() }}
                  >
                    <RefreshIcon size={15} />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
          {sessionsCatalog.length === 0 ? (
            <div className="dsh_wb_quotaEmptyInline">
              <p className="dsh_wb_cardDesc">{t('wb.overview.sessionsEmpty')}</p>
            </div>
          ) : (
            <div className="dsh_wb_subList dsh_wb_fullWidth">
              {(sessionsExpanded ? sessionsCatalog : sessionsCatalog.slice(0, 8)).map((item) => {
                const sid = item.dshSessionId ?? item.sessionId ?? ''
                const host = item.deviceHostname ?? item.deviceName ?? item.deviceId
                const kind = item.deviceKind ?? 'desktop'
                const wsLabel = item.workspaceLabel ?? ''
                return (
                  <div key={`${item.deviceId}:${sid}`} className="dsh_wb_subRow">
                    <div className="dsh_wb_subRowMain">
                      <div className="dsh_wb_subRowTitle">
                        <span>{formatSessionDisplayTitle(item.title, sid, t)}</span>
                        <span className="dsh_wb_badge">
                          {t(`wb.overview.deviceKind.${kind}`)}
                        </span>
                      </div>
                      <div className="dsh_wb_groupHint">
                        {host}
                        {wsLabel !== '' ? ` · ${wsLabel}` : ''}
                        {' · '}
                        {formatTime(item.updatedAt, chinese)}
                      </div>
                    </div>
                    {onDispatchSession !== undefined && sid !== '' && kind !== 'headless_runner' && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => { onDispatchSession({ deviceId: item.deviceId, sessionId: sid }) }}
                      >
                        {t('wb.overview.sessionContinueBtn')}
                      </button>
                    )}
                  </div>
                )
              })}
              {sessionsCatalog.length > 8 && (
                <div className="dsh_wb_actionRow">
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    onClick={() => { setSessionsExpanded((prev) => !prev) }}
                  >
                    {sessionsExpanded
                      ? t('wb.overview.sessionsCollapse')
                      : t('wb.overview.sessionsExpand', { count: sessionsCatalog.length })}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
