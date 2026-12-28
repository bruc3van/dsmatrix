import { useMemo, useState } from 'react'
import { SearchIcon } from '../icons.tsx'
import type { CompanyPluginItemView, TranslateFn } from '../types.ts'

type PluginFilter = 'all' | 'policy' | 'optional' | 'installed' | 'pending'

export interface PluginsTabProps {
  mode: 'file' | 'server' | 'invalid'
  plugins: CompanyPluginItemView[]
  loading: boolean
  error: string | null
  t: TranslateFn
  embedded?: boolean
  externalQuery?: string
  onRefresh: () => Promise<void>
  onInstallPlugin?: (plugin: CompanyPluginItemView) => Promise<{ installed: boolean; error?: string }>
  onRemovePlugin?: (plugin: CompanyPluginItemView) => Promise<{ removed: boolean; error?: string }>
  onInstallAllPending?: () => Promise<{ ok?: boolean; attempted: number; succeeded: number; failed: number; errors: string[] }>
}

export function isPluginActionRequired(
  plugin: Pick<CompanyPluginItemView, 'distribution' | 'satisfied' | 'actionRequired'>,
): boolean {
  if (typeof plugin.actionRequired === 'boolean') return plugin.actionRequired
  return (plugin.distribution === 'exact' || plugin.distribution === 'min' || plugin.distribution === 'seed') && !plugin.satisfied
}

function policyBadgeKey(distribution: CompanyPluginItemView['distribution']): string {
  switch (distribution) {
    case 'exact':
      return 'wb.plugins.policyExact'
    case 'min':
      return 'wb.plugins.policyMin'
    case 'seed':
      return 'wb.plugins.policySeed'
    case 'manual':
      return 'wb.plugins.policyManual'
    default:
      return 'wb.plugins.policyOptional'
  }
}

export function PluginsTab({
  mode,
  plugins,
  loading,
  error,
  t,
  embedded = false,
  externalQuery,
  onRefresh,
  onInstallPlugin,
  onRemovePlugin,
  onInstallAllPending,
}: PluginsTabProps) {
  const [localQuery, setLocalQuery] = useState('')
  const query = externalQuery ?? localQuery
  const [filter, setFilter] = useState<PluginFilter>('all')
  const [busyName, setBusyName] = useState<string | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(null)

  const pendingPolicyPlugins = useMemo(
    () => plugins.filter(isPluginActionRequired),
    [plugins],
  )
  const hasOptionalPlugins = useMemo(() => plugins.some(item => item.distribution === 'optional'), [plugins])
  const hasPendingOrErrored = useMemo(
    () => plugins.some(item => isPluginActionRequired(item) || item.lastError !== undefined),
    [plugins],
  )
  const effectiveFilter: PluginFilter = (filter === 'pending' && !hasPendingOrErrored) || (filter === 'optional' && !hasOptionalPlugins)
    ? 'all'
    : filter

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return plugins.filter((item) => {
      if (effectiveFilter === 'policy' && item.distribution === 'optional') return false
      if (effectiveFilter === 'optional' && item.distribution !== 'optional') return false
      if (effectiveFilter === 'installed' && !item.installed) return false
      if (effectiveFilter === 'pending' && !isPluginActionRequired(item) && item.lastError === undefined) return false
      if (q !== '') {
        const hay = `${item.title} ${item.name} ${item.description ?? ''} ${(item.sourceProfiles ?? []).join(' ')}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [plugins, query, effectiveFilter])

  const handleInstall = async (plugin: CompanyPluginItemView): Promise<void> => {
    if (onInstallPlugin === undefined) return
    setBusyName(plugin.name)
    setFeedback({ text: t('wb.plugins.installing', { name: plugin.title }), isError: false })
    try {
      const res = await onInstallPlugin(plugin)
      if (!res.installed) throw new Error(res.error ?? 'Operation failed')
      setFeedback({ text: t('wb.plugins.installedOk', { name: plugin.title }), isError: false })
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setBusyName(null)
    }
  }

  const handleRemove = async (plugin: CompanyPluginItemView): Promise<void> => {
    if (onRemovePlugin === undefined) return
    setBusyName(plugin.name)
    setFeedback({ text: t('wb.plugins.removing', { name: plugin.title }), isError: false })
    try {
      const res = await onRemovePlugin(plugin)
      if (!res.removed) throw new Error(res.error ?? 'Operation failed')
      setFeedback({ text: t('wb.plugins.removedOk', { name: plugin.title }), isError: false })
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setBusyName(null)
    }
  }

  const handleInstallAll = async (): Promise<void> => {
    if (onInstallAllPending === undefined) return
    setBatchBusy(true)
    setFeedback({ text: t('wb.plugins.installingAll'), isError: false })
    try {
      const res = await onInstallAllPending()
      if (res.ok === false || (res.failed === 0 && res.errors.length > 0)) {
        setFeedback({
          text: res.errors[0] ?? 'Operation failed',
          isError: true,
        })
      } else if (res.failed > 0) {
        setFeedback({
          text: t('wb.plugins.installAllPartial', { ok: res.succeeded, fail: res.failed, err: res.errors[0] ?? '' }),
          isError: true,
        })
      } else {
        setFeedback({
          text: t('wb.plugins.installAllOk', { count: res.succeeded }),
          isError: false,
        })
      }
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      setBatchBusy(false)
    }
  }

  const anyBusy = batchBusy || busyName !== null

  return (
    <div className="dsh_wb_inner">
      {!embedded && mode === 'file' && (
        <div className="dsh_wb_notice">{t('wb.plugins.fileModeNote')}</div>
      )}
      <div className="dsh_wb_toolbar">
        <div className="dsh_wb_toolbarLeft">
          {!embedded && (
            <div className="dsh_wb_searchWrap">
              <span className="dsh_wb_searchIcon"><SearchIcon /></span>
              <input
                type="search"
                className="dsh_wb_input has-icon"
                value={query}
                placeholder={t('wb.searchPlaceholder')}
                onChange={(event) => { setLocalQuery(event.target.value) }}
              />
            </div>
          )}
          <div className="dsh_wb_filters">
            {([
              ['all', 'wb.filter.all'],
              ['policy', 'wb.plugins.filterPolicy'],
              ...(hasOptionalPlugins ? [['optional', 'wb.filter.optional'] as const] : []),
              ['installed', 'wb.filter.installed'],
              ...(hasPendingOrErrored ? [['pending', 'wb.filter.pending'] as const] : []),
            ] as const).map(([key, labelKey]) => (
              <button
                key={key}
                type="button"
                aria-pressed={effectiveFilter === key ? 'true' : 'false'}
                className={`dsh_wb_filterPill ${effectiveFilter === key ? 'is-active' : ''}`}
                onClick={() => { setFilter(key) }}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
        </div>
        <div className="dsh_wb_toolbarActions">
          {pendingPolicyPlugins.length > 0 && onInstallAllPending !== undefined && (
            <button
              type="button"
              className="dsh_wb_btn is-primary"
              disabled={loading || anyBusy}
              onClick={() => { void handleInstallAll() }}
            >
              {batchBusy
                ? t('wb.plugins.installingAll')
                : t('wb.plugins.installAllBtn', { count: pendingPolicyPlugins.length })}
            </button>
          )}
          {!embedded && (
            <button
              type="button"
              className="dsh_wb_btn"
              disabled={loading || anyBusy}
              onClick={() => { void onRefresh() }}
            >
              {t('wb.refresh')}
            </button>
          )}
        </div>
      </div>

      {error !== null && <div className="dsh_wb_notice is-err" role="alert">{error}</div>}
      {feedback !== null && (
        <div className={`dsh_wb_notice ${feedback.isError ? 'is-err' : 'is-ok'}`} role={feedback.isError ? 'alert' : 'status'}>
          {feedback.text}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="dsh_wb_empty">
          {plugins.length === 0 ? t('wb.plugins.empty') : t('wb.plugins.noMatch')}
        </div>
      ) : (
        <div className="dsh_wb_grid">
          {filtered.map((plugin) => {
            const busy = busyName === plugin.name || batchBusy
            const isRequired = plugin.distribution === 'exact' || plugin.distribution === 'min'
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
                ? (isRequired ? t('wb.plugins.statusRequiredActive') : t('wb.plugins.statusInstalled'))
                : isDisabled
                  ? t('wb.plugins.statusDisabled')
                  : plugin.installed
                    ? t('wb.plugins.statusNeedsUpdate', { current: plugin.installedVersion ?? '?' })
                    : t('wb.plugins.statusNotInstalled')
            return (
              <section key={plugin.name} className="dsh_wb_card">
                <div className="dsh_wb_cardHead">
                  <div>
                    <h3 className="dsh_wb_cardTitle">
                      {plugin.title}
                      {plugin.featured === true && (
                        <span className="dsh_wb_featuredNote"> · {t('wb.plugins.featured')}</span>
                      )}
                    </h3>
                    <div className="dsh_wb_mono">
                      {plugin.name}{plugin.version !== '' ? `@${plugin.version}` : ''}
                    </div>
                  </div>
                  <span className="dsh_wb_badge">{t(policyBadgeKey(plugin.distribution))}</span>
                </div>
                {plugin.description !== undefined && plugin.description !== '' && (
                  <p className="dsh_wb_cardDesc">{plugin.description}</p>
                )}
                {plugin.sourceProfiles !== undefined && plugin.sourceProfiles.length > 0 && (
                  <p className="dsh_wb_cardDesc">
                    {t('wb.plugins.fromProfile', { names: plugin.sourceProfiles.join(' / ') })}
                  </p>
                )}
                {plugin.installedVersion !== undefined && plugin.installedVersion !== plugin.version && (
                  <p className="dsh_wb_cardDesc">
                    {t('wb.plugins.installedVersion', { version: plugin.installedVersion })}
                  </p>
                )}
                {plugin.lastError !== undefined && (
                  <div className="dsh_wb_notice is-err is-compact">
                    {plugin.lastError}
                  </div>
                )}
                <div className="dsh_wb_cardFoot">
                  <span className={`dsh_wb_badge ${statusTone}`}>{statusLabel}</span>
                  <div className="dsh_wb_row">
                    {!plugin.satisfied && onInstallPlugin !== undefined && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        disabled={loading || busy || anyBusy}
                        onClick={() => { void handleInstall(plugin) }}
                      >
                        {busyName === plugin.name
                          ? t('wb.plugins.installingBtn')
                          : plugin.lastError !== undefined
                            ? t('wb.plugins.retryBtn')
                            : isDisabledOnly
                              ? t('wb.plugins.enableBtn')
                              : t('wb.plugins.installBtn')}
                      </button>
                    )}
                    {plugin.installed && plugin.canUninstall && onRemovePlugin !== undefined && (
                      <button
                        type="button"
                        className="dsh_wb_btn is-danger"
                        disabled={loading || busy || anyBusy}
                        onClick={() => { void handleRemove(plugin) }}
                      >
                        {t('wb.plugins.removeBtn')}
                      </button>
                    )}
                  </div>
                </div>
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
