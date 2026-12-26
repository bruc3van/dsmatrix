import { useMemo, useState } from 'react'
import { SearchIcon } from '../icons.tsx'
import type { CompanyMcpItem, TranslateFn } from '../types.ts'

type McpFilter = 'all' | 'profile' | 'stdio' | 'streamable-http' | 'enabled'

export interface McpsTabProps {
  mode: 'file' | 'server' | 'invalid'
  mcps: CompanyMcpItem[]
  loading: boolean
  error: string | null
  t: TranslateFn
  embedded?: boolean
  externalQuery?: string
  onRefresh: () => Promise<void>
  onToggleMcp: (mcp: CompanyMcpItem, installed: boolean) => Promise<{ saved: boolean; synced?: boolean; error?: string }>
}

export function McpsTab({
  mode,
  mcps,
  loading,
  error,
  t,
  embedded = false,
  externalQuery,
  onRefresh,
  onToggleMcp,
}: McpsTabProps) {
  const [localQuery, setLocalQuery] = useState('')
  const query = externalQuery ?? localQuery
  const [filter, setFilter] = useState<McpFilter>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(null)

  const hasProfileMcps = useMemo(() => mcps.some(item => item.distribution === 'profile'), [mcps])
  const readOnly = mode !== 'server'
  const effectiveFilter: McpFilter =
    (readOnly && (filter === 'profile' || filter === 'enabled')) || (!hasProfileMcps && filter === 'profile')
      ? 'all'
      : filter

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return mcps.filter((item) => {
      if (effectiveFilter === 'profile' && item.distribution !== 'profile') return false
      if (effectiveFilter === 'stdio' && item.transport !== 'stdio') return false
      if (effectiveFilter === 'streamable-http' && item.transport !== 'streamable-http') return false
      if (effectiveFilter === 'enabled' && !item.installed) return false
      if (q !== '') {
        const hay = `${item.title} ${item.description ?? ''} ${item.id} ${(item.sourceProfiles ?? []).join(' ')}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [mcps, query, effectiveFilter])

  const handleToggle = async (mcp: CompanyMcpItem, nextInstalled: boolean): Promise<void> => {
    if (busyId !== null) return
    setBusyId(mcp.id)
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
      setBusyId(null)
    }
  }

  return (
    <div className="dsh_wb_inner">
      {!embedded && mode === 'file' && (
        <div className="dsh_wb_notice">{t('wb.mcps.fileModeNote')}</div>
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
              ...(!readOnly && hasProfileMcps ? [['profile', 'wb.filter.profile'] as const] : []),
              ['stdio', 'wb.filter.stdio'],
              ['streamable-http', 'wb.filter.http'],
              ...(!readOnly ? [['enabled', 'wb.filter.enabled'] as const] : []),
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
        {!embedded && (
          <div className="dsh_wb_toolbarActions">
            <button
              type="button"
              className="dsh_wb_btn"
              disabled={loading}
              onClick={() => { void onRefresh() }}
            >
              {t('wb.refresh')}
            </button>
          </div>
        )}
      </div>

      {error !== null && <div className="dsh_wb_notice is-err" role="alert">{error}</div>}
      {feedback !== null && (
        <div className={`dsh_wb_notice ${feedback.isError ? 'is-err' : 'is-ok'}`} role={feedback.isError ? 'alert' : 'status'}>
          {feedback.text}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="dsh_wb_empty">
          {mcps.length === 0 ? t('wb.mcps.empty') : t('wb.mcps.noMatch')}
        </div>
      ) : (
        <div className="dsh_wb_grid">
          {filtered.map((mcp) => {
            const busy = busyId === mcp.id
            return (
              <section key={mcp.id} className="dsh_wb_card">
                <div className="dsh_wb_cardHead">
                  <h3 className="dsh_wb_cardTitle">{mcp.title}</h3>
                  <div className="dsh_wb_row">
                    <span className="dsh_wb_badge">
                      {mcp.transport === 'stdio' ? t('wb.filter.stdio') : t('wb.filter.http')}
                    </span>
                    <span className="dsh_wb_badge">v{mcp.version}</span>
                  </div>
                </div>
                {mcp.description !== undefined && mcp.description !== '' && (
                  <p className="dsh_wb_cardDesc">{mcp.description}</p>
                )}
                {mcp.sourceProfiles !== undefined && mcp.sourceProfiles.length > 0 && (
                  <p className="dsh_wb_cardDesc">
                    {t('wb.mcps.fromProfile', { names: mcp.sourceProfiles.join(' / ') })}
                  </p>
                )}
                <div className="dsh_wb_cardFoot">
                  {mcp.distribution === 'profile' ? (
                    <span className="dsh_wb_badge is-ok">{t('wb.mcps.profileBadge')}</span>
                  ) : mcp.distribution === 'everyone' || readOnly ? (
                    <span className="dsh_wb_badge is-ok">{t('wb.mcps.everyoneBadge')}</span>
                  ) : (
                    <>
                      {mcp.installed ? (
                        <span className="dsh_wb_badge is-ok">{t('wb.mcps.enabledBadge')}</span>
                      ) : (
                        <span className="dsh_wb_badge">{t('wb.filter.optional')}</span>
                      )}
                      <button
                        type="button"
                        className={`dsh_wb_btn ${mcp.installed ? 'is-danger' : ''}`}
                        disabled={busy || busyId !== null}
                        onClick={() => { void handleToggle(mcp, !mcp.installed) }}
                      >
                        {mcp.installed ? t('wb.mcps.disable') : t('wb.mcps.enable')}
                      </button>
                    </>
                  )}
                </div>
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
