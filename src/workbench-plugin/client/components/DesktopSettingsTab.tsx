import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { describeAgentRuntime } from '../shared/agent-runtime-copy.ts'
import { formatMarketInstallationStatus } from '../shared/market-status-copy.ts'
import { renderReleaseNotes } from '../shared/release-notes.ts'
import { shouldShowImSection } from '../shared/workbench-helpers.ts'
import {
  resolveSettingsSectionFromTab,
  type SettingsSectionId,
  type WorkbenchTabId,
} from '../bridge.ts'
import {
  PinIcon,
  type UseWorkbenchHook,
} from '../icons.tsx'
import type { ConnectionStatus, DesktopBridge, TranslateFn, UpdateState } from '../types.ts'
import { EnterpriseAccountOrgSection, PersonalOrgSection } from './AccountOrgSection.tsx'
import { AgentRuntimeSection } from './AgentRuntimeSection.tsx'
import { ConfirmModal } from './ConfirmModal.tsx'
import { DiagnosticsSection } from './DiagnosticsSection.tsx'
import { PersonalImSection } from './PersonalImSection.tsx'
import { SecurityGuardrailsSection } from './SecurityGuardrailsSection.tsx'
import { SettingsShell, type SettingsNavItem } from './SettingsShell.tsx'

export interface DesktopSettingsTabProps {
  useWorkbench: UseWorkbenchHook
  t: TranslateFn
  isChinese: () => boolean
  close?: () => void
  onOpenWorkbench: () => void
  onRefreshStatus: () => Promise<void>
  bridge: DesktopBridge
}

export interface EnterpriseClientSettingsTabProps {
  useWorkbench: UseWorkbenchHook
  t: TranslateFn
  isChinese: () => boolean
  activeSection?: SettingsSectionId
  onSelectSection?: (section: SettingsSectionId) => void
  onAction: (action: 'use-personal' | 'sign-out' | 'sign-out-confirmed') => Promise<void>
  onRefreshStatus: () => Promise<void>
  onRevokeDevice?: (id: string) => Promise<{ ok: boolean; error?: string }>
  onChangePassword?: (payload: { currentPassword: string; newPassword: string }) => Promise<{ ok: boolean; error?: string }>
  actionBusy: boolean
  bridge: DesktopBridge
}

export interface PersonalDesktopPageProps {
  useWorkbench: UseWorkbenchHook
  t: TranslateFn
  isChinese: () => boolean
  activeTab: WorkbenchTabId
  settingsSection?: SettingsSectionId
  onSelectTab: (tab: WorkbenchTabId) => void
  onSelectSection?: (section: SettingsSectionId) => void
  onRefreshStatus: () => Promise<void>
  onRepinToSidebar: () => void
  bridge: DesktopBridge
}

function TrayIconSection({
  status,
  t,
  bridge,
  onRefreshStatus,
}: {
  status: ConnectionStatus
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  if (typeof bridge.connection.setTrayIconEnabled !== 'function') return null
  const enabled = status.trayIconEnabled !== false

  const toggle = async (): Promise<void> => {
    if (busy || typeof bridge.connection.setTrayIconEnabled !== 'function') return
    setBusy(true)
    try {
      await bridge.connection.setTrayIconEnabled(!enabled)
      await onRefreshStatus()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dsh_wb_group">
      <h2 className="dsh_wb_groupTitle">{t('set.desktop.title')}</h2>
      <div className="dsh_wb_groupCard">
        <div className="dsh_wb_groupRow">
          <div className="dsh_wb_groupMain">
            <div id="dsh_wb_tray_label" className="dsh_wb_groupLabel">{t('set.tray.label')}</div>
            <div className="dsh_wb_groupHint">{t('set.tray.hint')}</div>
          </div>
          <div className="dsh_wb_groupControl">
            <button
              type="button"
              role="switch"
              aria-labelledby="dsh_wb_tray_label"
              aria-checked={enabled ? 'true' : 'false'}
              className="dsh_wb_toggle"
              disabled={busy}
              onClick={() => { void toggle() }}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

function updateSummaryText(state: UpdateState | null, t: TranslateFn): string {
  if (state === null) return ''
  switch (state.phase) {
    case 'checking':
      return t('set.update.checking')
    case 'available':
      return t('set.update.available', { ver: state.info?.availableVersion ?? '' })
    case 'downloading':
      return t('set.update.downloading', { pct: Math.round(state.progress?.percent ?? 0) })
    case 'downloaded':
      return t('set.update.downloaded', { ver: state.info?.availableVersion ?? '' })
    case 'installing':
      return t('set.update.installing')
    case 'restartRequired':
      return state.manualInstallReason === 'mac-permission'
        ? t('set.update.macPermissionHint')
        : t('set.update.manualReady')
    case 'upToDate':
      return t('set.update.upToDate')
    case 'error':
      return state.error ?? 'Update failed'
    case 'idle':
    case 'unsupportedPlatform':
      return ''
  }
}

export function updateActionText(state: UpdateState | null, t: TranslateFn): string {
  if (state?.phase === 'restartRequired') {
    return state.manualInstallReason === 'mac-permission'
      ? t('set.update.revealDmg')
      : t('set.update.revealInstaller')
  }
  if (state?.phase === 'downloaded') {
    return t('set.update.restartInstall')
  }
  if (state?.phase === 'error' && state.failure === 'install') {
    return t('set.update.retryInstall')
  }
  if (state?.mandatory === true) {
    return t('set.update.install')
  }
  return t('set.update.download')
}

function NetworkProxySection({
  status,
  t,
  bridge,
  onRefreshStatus,
}: {
  status: ConnectionStatus
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
}) {
  const baselineMode = status.networkProxyMode ?? 'system'
  const baselineUrl = status.networkProxyUrl ?? ''
  const [mode, setMode] = useState<'system' | 'direct' | 'custom'>(baselineMode)
  const [url, setUrl] = useState(baselineUrl)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; isError: boolean } | null>(null)
  const prevModeRef = useRef(baselineMode)
  const prevUrlRef = useRef(baselineUrl)

  useEffect(() => {
    if (prevModeRef.current !== baselineMode) {
      prevModeRef.current = baselineMode
      setMode(baselineMode)
    }
  }, [baselineMode])

  useEffect(() => {
    if (prevUrlRef.current !== baselineUrl) {
      prevUrlRef.current = baselineUrl
      setUrl(baselineUrl)
    }
  }, [baselineUrl])

  if (typeof bridge.connection.setNetworkProxy !== 'function') return null

  const save = async (nextMode: 'system' | 'direct' | 'custom', nextUrl?: string): Promise<void> => {
    if (busy || typeof bridge.connection.setNetworkProxy !== 'function') return
    setBusy(true)
    setNote(null)
    try {
      const res = await bridge.connection.setNetworkProxy({ mode: nextMode, ...nextUrl !== undefined && { url: nextUrl } })
      if (!res.saved) throw new Error(res.error ?? 'Failed to save proxy')
      setNote({ text: res.restartRequired === true ? t('set.proxy.savedRestart') : t('set.proxy.saved'), isError: false })
      await onRefreshStatus()
    } catch (error) {
      setMode(prevModeRef.current ?? baselineMode)
      setUrl(prevUrlRef.current ?? baselineUrl)
      setNote({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dsh_wb_group">
      <h2 className="dsh_wb_groupTitle">{t('set.proxy.title')}</h2>
      <div className="dsh_wb_groupCard">
        <div className="dsh_wb_cardSection">
          <p className="dsh_wb_caption dsh_wb_captionLead">{t('set.proxy.hint')}</p>
          <div className="dsh_wb_seg" role="radiogroup" aria-label={t('set.proxy.title')}>
            {([
              ['system', 'set.proxy.system'],
              ['direct', 'set.proxy.direct'],
              ['custom', 'set.proxy.custom'],
            ] as const).map(([value, labelKey]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={mode === value ? 'true' : 'false'}
                className={`dsh_wb_segBtn ${mode === value ? 'is-selected' : ''}`}
                disabled={busy}
                onClick={() => {
                  setMode(value)
                  if (value !== 'custom') void save(value)
                }}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
          {mode === 'system' && (
            <p className="dsh_wb_caption">
              {status.resolvedSystemProxy !== undefined && status.resolvedSystemProxy !== ''
                ? t('set.proxy.systemDetected', { url: status.resolvedSystemProxy })
                : t('set.proxy.systemDirect')}
            </p>
          )}
          {mode === 'custom' && (
            <div className="dsh_wb_fieldRow">
              <input
                type="text"
                spellCheck={false}
                className="dsh_wb_input"
                value={url}
                placeholder={t('set.proxy.customPlaceholder')}
                onChange={(event) => { setUrl(event.target.value) }}
              />
              <button
                type="button"
                className="dsh_wb_btn is-primary"
                disabled={busy}
                onClick={() => { void save('custom', url.trim()) }}
              >
                {t('set.proxy.save')}
              </button>
            </div>
          )}
          {note !== null && (note.isError || status.networkProxyRestartRequired !== true) && (
            <p className={`dsh_wb_caption ${note.isError ? 'is-err' : ''}`} role="status">
              {note.text}
            </p>
          )}
          {status.networkProxyRestartRequired === true && (
            <div className="dsh_wb_fieldRow">
              <span className="dsh_wb_caption">{t('set.proxy.savedRestart')}</span>
              <button
                type="button"
                className="dsh_wb_btn"
                disabled={busy}
                onClick={() => { void bridge.connection.restart() }}
              >
                {t('set.restartNow')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function PluginSourcesSection({
  status,
  chinese,
  t,
  bridge,
  onRefreshStatus,
}: {
  status: ConnectionStatus
  chinese: boolean
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
}) {
  const [marketBusy, setMarketBusy] = useState(false)
  const [marketChanged, setMarketChanged] = useState(false)
  const [marketError, setMarketError] = useState<string | null>(null)

  const baselineMode = status.pluginRegistryMode ?? 'auto'
  const baselineUrl = status.pluginRegistryUrl ?? ''
  const [mode, setMode] = useState<'auto' | 'npmmirror' | 'official' | 'custom'>(baselineMode)
  const [url, setUrl] = useState(baselineUrl)
  const [regBusy, setRegBusy] = useState(false)
  const [regNote, setRegNote] = useState<{ text: string; isError: boolean } | null>(null)
  const prevModeRef = useRef(baselineMode)
  const prevUrlRef = useRef(baselineUrl)

  useEffect(() => {
    if (prevModeRef.current !== baselineMode) {
      prevModeRef.current = baselineMode
      setMode(baselineMode)
    }
  }, [baselineMode])

  useEffect(() => {
    if (prevUrlRef.current !== baselineUrl) {
      prevUrlRef.current = baselineUrl
      setUrl(baselineUrl)
    }
  }, [baselineUrl])

  const handleToggleMarket = async (): Promise<void> => {
    setMarketBusy(true)
    setMarketError(null)
    try {
      const next = !(status.bundledMarketEnabled !== false)
      await bridge.connection.setBundledMarketEnabled(next)
      setMarketChanged(true)
      await onRefreshStatus()
    } catch (err) {
      setMarketError(err instanceof Error ? err.message : String(err))
    } finally {
      setMarketBusy(false)
    }
  }

  const saveRegistry = async (nextMode: 'auto' | 'npmmirror' | 'official' | 'custom', nextUrl?: string): Promise<void> => {
    if (regBusy || typeof bridge.connection.setPluginRegistry !== 'function') return
    setRegBusy(true)
    setRegNote(null)
    try {
      const res = await bridge.connection.setPluginRegistry({ mode: nextMode, ...nextUrl !== undefined && { url: nextUrl } })
      if (!res.saved) throw new Error(res.error ?? 'Failed to save plugin registry')
      setRegNote({ text: res.restartRequired === true ? t('set.registry.savedRestart') : t('set.registry.saved'), isError: false })
      await onRefreshStatus()
    } catch (error) {
      setMode(prevModeRef.current ?? baselineMode)
      setUrl(prevUrlRef.current ?? baselineUrl)
      setRegNote({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      setRegBusy(false)
    }
  }

  const hasRegistry = typeof bridge.connection.setPluginRegistry === 'function'

  return (
    <div className="dsh_wb_group">
      <h2 className="dsh_wb_groupTitle">{t('set.extensions.title')}</h2>
      <div className="dsh_wb_groupCard">
        <div className="dsh_wb_groupRow is-col">
          <div className="dsh_wb_flatRow">
            <div className="dsh_wb_groupMain">
              <div id="dsh_wb_market_label" className="dsh_wb_groupLabel">{t('set.market.label')}</div>
              <div className="dsh_wb_groupHint" aria-live="polite">
                {formatMarketInstallationStatus(status, chinese)}
              </div>
            </div>
            <div className="dsh_wb_groupControl">
              {marketChanged && status.marketRestartAvailable === true && (
                <button
                  type="button"
                  className="dsh_wb_btn is-primary"
                  onClick={() => { void bridge.connection.restart() }}
                >
                  {t('set.market.restartShort')}
                </button>
              )}
              <button
                type="button"
                role="switch"
                aria-labelledby="dsh_wb_market_label"
                aria-checked={status.bundledMarketEnabled !== false ? 'true' : 'false'}
                className="dsh_wb_toggle"
                disabled={marketBusy}
                onClick={() => { void handleToggleMarket() }}
              />
            </div>
          </div>
          {(marketError !== null || marketChanged) && (
            <p className={`dsh_wb_caption dsh_wb_captionFlat ${marketError !== null ? 'is-err' : ''}`} aria-live="polite">
              {marketError ?? (t('set.market.savedNote') + (status.marketRestartAvailable === true ? t('set.market.savedRestartHint') : ''))}
            </p>
          )}
        </div>

        {hasRegistry && (
          <div className="dsh_wb_groupRow is-col">
            <div className="dsh_wb_groupMain">
              <div className="dsh_wb_groupLabel">{t('set.registry.title')}</div>
              <div className="dsh_wb_groupHint">{t('set.registry.hint')}</div>
            </div>
            <div className="dsh_wb_seg" role="radiogroup" aria-label={t('set.registry.title')}>
              {([
                ['auto', 'set.registry.auto'],
                ['npmmirror', 'set.registry.npmmirror'],
                ['official', 'set.registry.official'],
                ['custom', 'set.registry.custom'],
              ] as const).map(([value, labelKey]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={mode === value ? 'true' : 'false'}
                  className={`dsh_wb_segBtn ${mode === value ? 'is-selected' : ''}`}
                  disabled={regBusy}
                  onClick={() => {
                    setMode(value)
                    if (value !== 'custom') void saveRegistry(value)
                  }}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
            {mode === 'custom' && (
              <div className="dsh_wb_fieldRow">
                <input
                  type="text"
                  spellCheck={false}
                  className="dsh_wb_input"
                  value={url}
                  placeholder={t('set.registry.customPlaceholder')}
                  onChange={(event) => { setUrl(event.target.value) }}
                />
                <button
                  type="button"
                  className="dsh_wb_btn is-primary"
                  disabled={regBusy}
                  onClick={() => { void saveRegistry('custom', url.trim()) }}
                >
                  {t('set.registry.save')}
                </button>
              </div>
            )}
            {regNote !== null && (regNote.isError || status.pluginRegistryRestartRequired !== true) && (
              <p className={`dsh_wb_caption dsh_wb_captionFlat ${regNote.isError ? 'is-err' : ''}`} role="status">
                {regNote.text}
              </p>
            )}
            {status.pluginRegistryRestartRequired === true && (
              <div className="dsh_wb_fieldRow">
                <span className="dsh_wb_caption">{t('set.registry.savedRestart')}</span>
                <button
                  type="button"
                  className="dsh_wb_btn"
                  disabled={regBusy}
                  onClick={() => { void bridge.connection.restart() }}
                >
                  {t('set.restartNow')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function RuntimeStatusFactsCard({
  status,
  chinese,
  t,
}: {
  status: ConnectionStatus
  chinese: boolean
  t: TranslateFn
}) {
  const ent = status.enterprise
  const isEnterprise = ent !== undefined && ent.mode !== 'personal'
  const target = status.targetUrl.replace(/[?#].*$/, '') || (chinese ? '（未就绪）' : '(not ready)')
  const runtimeLabel = isEnterprise
    ? (chinese ? '官方内置运行时（企业托管）' : 'Official bundled runtime (organisation managed)')
    : (chinese ? '官方内置运行时' : 'Official bundled runtime')
  const rawVer = status.installedDshVersion ?? status.dshVersion
  const runtimeVersionSuffix = rawVer !== undefined && rawVer !== null && rawVer !== ''
    ? ` · v${rawVer}`
    : ` · ${t('set.update.unavailable')}`

  return (
    <div className="dsh_wb_group">
      <h2 className="dsh_wb_groupTitle">{t('set.diag.runtimeTitle')}</h2>
      <div className="dsh_wb_groupCard">
        <div className="dsh_wb_cardSection">
          <dl className="dsh_wb_facts">
            <dt>{t('set.diag.runtimeLabel')}</dt>
            <dd>{runtimeLabel}{runtimeVersionSuffix}</dd>
            <dt>{t('set.diag.serviceAddr')}</dt>
            <dd className="dsh_wb_mono">
              {target}{status.childPid !== undefined ? ` · PID ${status.childPid}` : ''}
            </dd>
            {status.dshDataHome !== undefined && (
              <>
                <dt>{t('set.data.path')}</dt>
                <dd className="dsh_wb_mono">{status.dshDataHome}</dd>
              </>
            )}
            {isEnterprise && ent.revision !== undefined && (
              <>
                <dt>{t('wb.overview.policyCard')}</dt>
                <dd>{t('wb.rev', { n: ent.revision })}</dd>
              </>
            )}
            {status.lastError !== undefined && status.lastError !== '' && (
              <>
                <dt>{t('set.diag.lastError')}</dt>
                <dd className="is-err">{status.lastError}</dd>
              </>
            )}
          </dl>
        </div>
      </div>
    </div>
  )
}

const REPO_URL = 'https://github.com/bruc3van/dsmatrix'

function licenseUrlForLocale(chinese: boolean): string {
  return `${REPO_URL}/blob/main/${chinese ? 'LICENSE.zh.md' : 'LICENSE'}`
}

const ABOUT_LINKS = [
  { url: 'https://dsmatrix.app', title: 'set.about.siteTitle', label: 'set.about.siteLink' },
  { url: REPO_URL, title: 'set.about.repoTitle', label: 'set.about.repoLink' },
]

export function WorkbenchFooter({
  version,
  chinese,
  t,
  onOpenAbout,
}: {
  version: string
  chinese: boolean
  t: TranslateFn
  onOpenAbout?: () => void
}) {
  const licenseUrl = licenseUrlForLocale(chinese)
  return (
    <footer className="dsh_wb_pageFooter">
      {onOpenAbout !== undefined ? (
        <button
          type="button"
          className="dsh_wb_footerLink"
          aria-label={t('set.about.footerAboutTitle')}
          onClick={onOpenAbout}
        >
          DSMatrix v{version}
        </button>
      ) : (
        <span className="dsh_wb_footerText">DSMatrix v{version}</span>
      )}
      <div className="dsh_wb_footerRight">
        <span>{t('set.about.copyrightText')}</span>
        <span className="dsh_wb_metaSep" aria-hidden="true">·</span>
        <button
          type="button"
          className="dsh_wb_footerLink"
          onClick={() => { window.open(licenseUrl, '_blank', 'noopener,noreferrer') }}
        >
          {t('set.about.footerLicense')}
        </button>
      </div>
    </footer>
  )
}

function AboutProSection({ chinese, t }: { chinese: boolean; t: TranslateFn }) {
  const licenseUrl = licenseUrlForLocale(chinese)
  return (
    <div className="dsh_wb_group">
      <h2 className="dsh_wb_groupTitle">{t('set.about.title')}</h2>
      <div className="dsh_wb_groupCard">
        <div className="dsh_wb_groupRow is-col">
          <div className="dsh_wb_groupMain">
            <div className="dsh_wb_groupLabel">DSMatrix</div>
            <div className="dsh_wb_groupHint">{t('set.about.summary')}</div>
          </div>
        </div>
        <div className="dsh_wb_groupRow">
          <div className="dsh_wb_groupMain">
            <div className="dsh_wb_groupLabel">{t('set.about.licenseTitle')}</div>
            <div className="dsh_wb_groupHint">{t('set.about.licenseHint')}</div>
          </div>
          <div className="dsh_wb_groupControl">
            <button
              type="button"
              className="dsh_wb_btn"
              onClick={() => { window.open(licenseUrl, '_blank', 'noopener,noreferrer') }}
            >
              {t('set.about.licenseLink')}
            </button>
          </div>
        </div>
        <div className="dsh_wb_groupRow is-col">
          <div className="dsh_wb_groupMain">
            <div className="dsh_wb_groupLabel">{t('set.about.copyrightTitle')}</div>
            <div className="dsh_wb_groupHint">{t('set.about.copyrightText')}</div>
          </div>
        </div>
        {ABOUT_LINKS.map(({ url, title, label }) => (
          <div key={url} className="dsh_wb_groupRow">
            <div className="dsh_wb_groupMain">
              <div className="dsh_wb_groupLabel">{t(title)}</div>
              <div className="dsh_wb_groupHint">{url}</div>
            </div>
            <div className="dsh_wb_groupControl">
              <button
                type="button"
                className="dsh_wb_btn"
                onClick={() => { window.open(url, '_blank', 'noopener,noreferrer') }}
              >
                {t(label)}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function SoftwareUpdateSection({
  status,
  update,
  enterprise,
  t,
  bridge,
}: {
  status: ConnectionStatus
  update: UpdateState | null
  enterprise: boolean
  t: TranslateFn
  bridge: DesktopBridge
}) {
  const [updateBusy, setUpdateBusy] = useState(false)
  const releaseNotes = update?.info?.notes ?? ''
  const releaseNotesMarkup = useMemo(() => ({ __html: renderReleaseNotes(releaseNotes, 3) }), [releaseNotes])
  const ent = status.enterprise
  const updateText = updateSummaryText(update, t)
  const canInstallUpdate = update?.phase === 'available'
    || update?.phase === 'downloaded'
    || update?.phase === 'restartRequired'
    || (update?.phase === 'error' && update.info !== null)
  const updateActionLabel = updateActionText(update, t)
  const versionLine = t('set.update.versions', {
    desktop: status.desktopVersion,
    bundled: status.dshVersion ?? t('set.update.unavailable'),
  }) + (status.installedDshVersion && status.installedDshVersion !== status.dshVersion
    ? t('set.update.installedDsh', { ver: status.installedDshVersion })
    : '')

  return (
    <div className="dsh_wb_group">
      <h2 className="dsh_wb_groupTitle">{t('set.update.title')}</h2>
      <div className="dsh_wb_groupCard">
        <div className="dsh_wb_groupRow is-col">
          <div className="dsh_wb_groupRowInner">
            <div className="dsh_wb_groupMain">
              <div className="dsh_wb_groupLabel">
                {enterprise
                  ? t('set.update.current', { ver: update?.currentVersion ?? status.desktopVersion })
                  : 'DSMatrix'}
              </div>
              {!enterprise && <div className="dsh_wb_groupHint">{versionLine}</div>}
              {enterprise && ent?.updates?.feedManaged === true && (
                <div className="dsh_wb_groupHint">{t('set.update.managedNote')}</div>
              )}
              {enterprise && ent?.updates?.force === true && (
                <div className="dsh_wb_groupHint">
                  {ent.updates.minVersion
                    ? t('set.update.forceMinNote', { ver: ent.updates.minVersion })
                    : t('set.update.forceNote')}
                </div>
              )}
            </div>
            <div className="dsh_wb_groupControl">
              <button
                type="button"
                className="dsh_wb_btn"
                disabled={updateBusy || update?.phase === 'checking' || update?.phase === 'downloading' || update?.phase === 'installing'}
                onClick={() => {
                  setUpdateBusy(true)
                  void bridge.update.check().catch(() => undefined).finally(() => { setUpdateBusy(false) })
                }}
              >
                {t('set.update.check')}
              </button>
              {canInstallUpdate && (
                <button
                  type="button"
                  className="dsh_wb_btn is-primary"
                  disabled={updateBusy || update?.phase === 'downloading' || update?.phase === 'installing'}
                  onClick={() => {
                    setUpdateBusy(true)
                    void bridge.update.install().catch(() => undefined).finally(() => { setUpdateBusy(false) })
                  }}
                >
                  {updateActionLabel}
                </button>
              )}
            </div>
          </div>
          {update?.phase === 'downloading' && (
            <div className="dsh_wb_progressTrack">
              <div
                className="dsh_wb_progressFill"
                style={{ width: `${Math.max(4, Math.min(100, Math.round(update.progress?.percent ?? 0)))}%` }}
              />
            </div>
          )}
          {updateText !== '' && (
            <div className={`dsh_wb_notice ${update?.phase === 'error' ? 'is-err' : ''}`}>{updateText}</div>
          )}
          {releaseNotesMarkup.__html !== '' && (
            <section>
              <h3 className="dsh_wb_groupLabel dsh_wb_updateNotesTitle" id="dsh-wb-update-notes-title">
                {t('set.update.notes')}
              </h3>
              <div
                className="dsh_wb_updateNotes"
                role="region"
                aria-labelledby="dsh-wb-update-notes-title"
                tabIndex={0}
                dangerouslySetInnerHTML={releaseNotesMarkup}
              />
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

function formatLegacyBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

type LegacyInfo = Awaited<ReturnType<NonNullable<DesktopBridge['connection']['getLegacyImportInfo']>>>

function LegacyDataImportSection({ status, t, bridge, onRefreshStatus }: {
  status: ConnectionStatus
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
}) {
  const [info, setInfo] = useState<LegacyInfo | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const enterprise = status.mode === 'enterprise'
  useEffect(() => {
    let cancelled = false
    void bridge.connection.getLegacyImportInfo?.().then(result => {
      if (!cancelled) setInfo(result)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [bridge, enterprise])

  const handleCancelLegacy = useCallback(() => {
    setOpen(false)
  }, [])
  const handleConfirmLegacy = useCallback(() => {
    if (busy || !bridge.connection.requestLegacyImport) return
    setBusy(true)
    void bridge.connection.requestLegacyImport({ sourceDataDir: selected }).then(
      (result) => {
        if (!result.started) {
          setBusy(false)
          setOpen(false)
          setError(result.error ?? t('set.legacy.error'))
        }
      },
      (err: unknown) => {
        setBusy(false)
        setOpen(false)
        setError(err instanceof Error ? err.message : String(err))
      },
    )
  }, [bridge, busy, selected, t])

  const detection = info ? info.detection : status.legacyImport
  const backups = info?.backupDirs ?? status.legacyBackupDirs ?? []
  const removed = status.legacyImportRemovedPluginDetails ?? info?.removedPlugins
    ?? status.legacyImportRemovedPlugins?.map(name => ({ name, reason: 'install_failed' as const })) ?? []
  const pendingPlugins = status.legacyImportPendingPlugins ?? []
  if (!detection && !backups.length && !removed.length && !pendingPlugins.length) return null

  const dismiss = async (): Promise<void> => {
    await bridge.connection.dismissRemovedPlugins?.()
    setInfo(prev => prev && { ...prev, removedPlugins: [] })
    await onRefreshStatus()
  }

  const content = (
    <>
      {detection && (
        <>
          <div className="dsh_wb_flatRow">
            <div className="dsh_wb_groupMain">
              <div className="dsh_wb_groupLabel">{t('set.legacy.title')}</div>
              <div className="dsh_wb_groupHint">{t(enterprise ? 'set.legacy.enterprise' : detection.settingsOnly ? 'set.legacy.settings' : 'set.legacy.desc')}</div>
            </div>
            <div className="dsh_wb_groupControl">
              <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => {
                setError('')
                setSelected(detection.sourceDataDir ?? undefined)
                setOpen(true)
              }}>{t('set.legacy.btn')}</button>
            </div>
          </div>
          {error && <p className="dsh_wb_caption is-err" role="alert">{error}</p>}
          <ConfirmModal
            open={open}
            eyebrow={t('modal.legacy.eyebrow')}
            title={t(enterprise ? 'modal.legacy.enterpriseTitle' : 'modal.legacy.title')}
            detail={t(detection.settingsOnly ? 'modal.legacy.settings' : enterprise ? 'modal.legacy.enterprise' : 'modal.legacy.detail')}
            confirmLabel={t('modal.legacy.confirm')}
            cancelLabel={t('modal.cancel')}
            busy={busy}
            onCancel={handleCancelLegacy}
            onConfirm={handleConfirmLegacy}
          >
            {detection.settingsOnly && <div className="dsh_wb_mono">{detection.settingsPath}</div>}
            {detection.candidates.length === 1 && (
              <div>
                <div className="dsh_wb_groupLabel">{t('modal.legacy.' + detection.sourceMode)} · {formatLegacyBytes(detection.estimatedBytes)}</div>
                <div className="dsh_wb_mono">{detection.sourceDataDir}</div>
              </div>
            )}
            {detection.candidates.length > 1 && (
              <div className="dsh_wb_legacySources" role="radiogroup" aria-label={t('modal.legacy.choose')}>
                <div className="dsh_wb_groupLabel">{t('modal.legacy.choose')}</div>
                {detection.candidates.map(source => {
                  const isChecked = selected === source.sourceDataDir
                  return (
                    <label key={source.sourceDataDir} className={`dsh_wb_legacySource ${isChecked ? 'is-selected' : ''}`}>
                      <input type="radio" className="dsh_wb_radioInput" name="legacySource" value={source.sourceDataDir} checked={isChecked}
                        disabled={busy} onChange={() => setSelected(source.sourceDataDir)} />
                      <span className="dsh_wb_groupLabel">
                        {t('modal.legacy.' + source.kind)} · {formatLegacyBytes(source.estimatedBytes)}
                        <span className="dsh_wb_mono">{source.sourceDataDir}</span>
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
            {busy && <p role="status" className="dsh_wb_caption">{t('set.legacy.restarting')}</p>}
          </ConfirmModal>
        </>
      )}
      {backups.length > 0 && (
        <>
          {detection && <div className="dsh_wb_sectionDivider" />}
          <div className="dsh_wb_subhead">{t('set.legacy.backupsTitle')}</div>
          {backups.map(dir => <div key={dir} className="dsh_wb_mono dsh_wb_monoItem">{dir}</div>)}
        </>
      )}
      {removed.length > 0 && (
        <>
          {(detection || backups.length > 0) && <div className="dsh_wb_sectionDivider" />}
          <div className="dsh_wb_flatRow">
            <div className="dsh_wb_groupMain">
              <div className="dsh_wb_groupLabel">{t('set.legacy.removedTitle')}</div>
              {removed.map(entry => (
                <div key={entry.name} className="dsh_wb_groupHint">{entry.name} · {t('set.legacy.' + entry.reason)}</div>
              ))}
            </div>
            <button type="button" className="dsh_wb_btn" onClick={() => { void dismiss() }}>{t('set.legacy.dismissBtn')}</button>
          </div>
        </>
      )}
      {pendingPlugins.length > 0 && (
        <>
          {(detection || backups.length > 0 || removed.length > 0) && <div className="dsh_wb_sectionDivider" />}
          <div className="dsh_wb_flatRow">
            <div className="dsh_wb_groupMain">
              <div className="dsh_wb_groupLabel">{t('set.legacy.pendingTitle')}</div>
              <div className="dsh_wb_groupHint">{t('set.legacy.pendingHint')}</div>
              <div className="dsh_wb_mono dsh_wb_monoItem">{pendingPlugins.join(', ')}</div>
            </div>
          </div>
        </>
      )}
    </>
  )
  if (!enterprise) return <><div className="dsh_wb_sectionDivider" />{content}</>
  return (
    <div className="dsh_wb_group">
      <h2 className="dsh_wb_groupTitle">{t('set.legacy.sectionTitle')}</h2>
      <div className="dsh_wb_groupCard"><div className="dsh_wb_cardSection">{content}</div></div>
    </div>
  )
}

export function hasGeneralAttention(status: ConnectionStatus): boolean {
  return status.networkProxyRestartRequired === true
    || status.pluginRegistryRestartRequired === true
    || (status.legacyImport !== undefined && status.legacyImport !== null)
    || (status.legacyImportRemovedPluginDetails?.length ?? 0) > 0
    || (status.legacyImportPendingPlugins?.length ?? 0) > 0
}

export function hasAccountAttention(status: ConnectionStatus): boolean {
  return status.nodeModeRestartRequired === true
}

export function hasUpdateAttention(update: UpdateState | null): boolean {
  return update?.phase === 'available'
    || update?.phase === 'downloaded'
    || update?.phase === 'restartRequired'
}

export function EnterpriseClientSettingsTab({
  useWorkbench,
  t,
  isChinese,
  activeSection,
  onSelectSection,
  onAction,
  onRefreshStatus,
  onRevokeDevice,
  onChangePassword,
  actionBusy,
  bridge,
}: EnterpriseClientSettingsTabProps) {
  const status = useWorkbench(s => s.status)
  const update = useWorkbench(s => s.update)
  const account = useWorkbench(s => s.account)
  const accountLoading = useWorkbench(s => s.accountLoading)
  const accountError = useWorkbench(s => s.accountError)
  const personalIm = useWorkbench(s => s.personalIm) ?? null
  const personalImLoaded = useWorkbench(s => s.personalImLoaded) === true
  const storeSection = useWorkbench(s => s.settingsSection)
  const [localSection, setLocalSection] = useState<SettingsSectionId>(activeSection ?? storeSection ?? 'general')
  const chinese = isChinese()

  const currentSection = activeSection ?? storeSection ?? localSection
  const handleSelectSection = useCallback((next: SettingsSectionId) => {
    setLocalSection(next)
    onSelectSection?.(next)
  }, [onSelectSection])

  if (status === null) {
    return <div className="dsh_wb_settingsInner"><div className="dsh_wb_empty">Loading…</div></div>
  }

  const ent = status.enterprise
  const isDesktop = status.runtimeEnvironment === undefined || status.runtimeEnvironment === 'desktop'
  const runtimeAttention = isDesktop && status.agentRuntime !== undefined
    && describeAgentRuntime(status.agentRuntime, chinese).attention
  const showIm = shouldShowImSection({
    mode: ent?.mode,
    signedIn: ent?.user !== undefined,
    cloudExecutionEnabled: ent?.workspace?.cloudExecutionEnabled,
    personalIm,
    personalImLoaded,
  })
  const navItems: SettingsNavItem[] = isDesktop
    ? [
        { id: 'account', label: t('set.nav.account'), ...(hasAccountAttention(status) ? { attention: 'info' as const } : {}) },
        ...(showIm ? [{ id: 'im' as const, label: t('set.nav.im') }] : []),
        { id: 'general', label: t('set.nav.general'), ...(hasGeneralAttention(status) ? { attention: 'info' as const } : {}) },
        { id: 'security', label: t('set.nav.security') },
        { id: 'runtime', label: t('set.nav.runtime'), ...(runtimeAttention ? { attention: 'warn' as const } : {}) },
        { id: 'diagnostics', label: t('set.nav.diagnostics') },
        { id: 'updates', label: t('set.nav.updates'), ...(hasUpdateAttention(update) ? { attention: 'info' as const } : {}) },
      ]
    : [
        { id: 'account', label: t('set.nav.account') },
        ...(showIm ? [{ id: 'im' as const, label: t('set.nav.im') }] : []),
        { id: 'security', label: t('set.nav.security') },
      ]

  const effectiveSection: SettingsSectionId = navItems.some(item => item.id === currentSection)
    ? currentSection
    : (navItems[0]?.id ?? 'account')

  return (
    <div className="dsh_wb_inner">
      <SettingsShell
        variant="underline"
        navLabel={t('set.client.sectionNav')}
        items={navItems}
        activeSection={effectiveSection}
        onSelectSection={handleSelectSection}
      >
      {isDesktop && effectiveSection === 'general' && (
        <div className="dsh_wb_settingsInner">
          <TrayIconSection status={status} t={t} bridge={bridge} onRefreshStatus={onRefreshStatus} />
          <NetworkProxySection status={status} t={t} bridge={bridge} onRefreshStatus={onRefreshStatus} />
          {(ent?.mode === 'file' || ent?.mode === 'server') && (
            <LegacyDataImportSection status={status} t={t} bridge={bridge} onRefreshStatus={onRefreshStatus} />
          )}
        </div>
      )}

      {effectiveSection === 'im' && showIm && (
        <div className="dsh_wb_settingsInner">
          <PersonalImSection bridge={bridge} t={t} />
        </div>
      )}

      {effectiveSection === 'security' && (
        <div className="dsh_wb_settingsInner">
          <SecurityGuardrailsSection mode="enterprise" chinese={chinese} t={t} bridge={bridge} />
        </div>
      )}

      {isDesktop && effectiveSection === 'runtime' && (
        <div className="dsh_wb_settingsInner">
          <AgentRuntimeSection
            agentRuntime={status.agentRuntime}
            connectionMode={status.mode}
            legacyRuntimePresent={status.legacyAgentRuntimePresent}
            legacyRuntimeDir={status.legacyAgentRuntimeDir}
            chinese={chinese}
            t={t}
            bridge={bridge}
            onRefreshStatus={onRefreshStatus}
          />
        </div>
      )}

      {effectiveSection === 'account' && (
        <div className="dsh_wb_settingsInner">
          <EnterpriseAccountOrgSection
            status={status}
            account={account}
            accountLoading={accountLoading}
            accountError={accountError}
            chinese={chinese}
            t={t}
            actionBusy={actionBusy}
            bridge={bridge}
            onRefreshStatus={onRefreshStatus}
            onAction={onAction}
            onRevokeDevice={onRevokeDevice}
            onChangePassword={onChangePassword}
          />
        </div>
      )}

      {isDesktop && effectiveSection === 'diagnostics' && (
        <div className="dsh_wb_settingsInner">
          <RuntimeStatusFactsCard status={status} chinese={chinese} t={t} />
          <DiagnosticsSection mode={status.mode} t={t} bridge={bridge} />
        </div>
      )}

      {isDesktop && effectiveSection === 'updates' && (
        <div className="dsh_wb_settingsInner">
          <SoftwareUpdateSection status={status} update={update} enterprise t={t} bridge={bridge} />
          <AboutProSection chinese={chinese} t={t} />
        </div>
      )}
      </SettingsShell>
    </div>
  )
}

export function PersonalDesktopPage({
  useWorkbench,
  t,
  isChinese,
  activeTab,
  settingsSection,
  onSelectTab,
  onSelectSection,
  onRefreshStatus,
  onRepinToSidebar,
  bridge,
}: PersonalDesktopPageProps) {
  const status = useWorkbench(s => s.status)
  const update = useWorkbench(s => s.update)
  const sidebarPinned = useWorkbench(s => s.sidebarPinned)
  const storeSection = useWorkbench(s => s.settingsSection)
  const [localSection, setLocalSection] = useState<SettingsSectionId>(() =>
    resolveSettingsSectionFromTab(activeTab, settingsSection ?? storeSection ?? 'general'),
  )
  const [returnOrgBusy, setReturnOrgBusy] = useState(false)
  const [returnOrgError, setReturnOrgError] = useState<string | null>(null)
  const chinese = isChinese()

  const handleReturnToOrganisation = useCallback(async (): Promise<void> => {
    if (returnOrgBusy) return
    setReturnOrgBusy(true)
    setReturnOrgError(null)
    try {
      const res = await bridge.connection.enterpriseAction('use-organisation')
      if (!res.ok) {
        setReturnOrgError(res.error ?? 'Operation failed')
      }
    } catch (error) {
      setReturnOrgError(error instanceof Error ? error.message : String(error))
    } finally {
      setReturnOrgBusy(false)
    }
  }, [bridge, returnOrgBusy])

  const candidateSection = onSelectSection === undefined && onSelectTab === undefined
    ? localSection
    : resolveSettingsSectionFromTab(activeTab, settingsSection ?? storeSection ?? localSection)

  const handleSelectSection = useCallback((next: SettingsSectionId) => {
    setLocalSection(next)
    if (onSelectSection !== undefined) {
      onSelectSection(next)
    } else {
      onSelectTab?.(next)
    }
  }, [onSelectSection, onSelectTab])

  const handleOpenAbout = useCallback(() => {
    handleSelectSection('updates')
  }, [handleSelectSection])

  if (status === null) {
    return (
      <div className="dsh_wb_page">
        <div className="dsh_wb_scroll">
          <div className="dsh_wb_container">
            <div className="dsh_wb_content">
              <div className="dsh_wb_empty">Loading…</div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const runtimeAttention = status.agentRuntime !== undefined
    && describeAgentRuntime(status.agentRuntime, chinese).attention
  const ent = status.enterprise
  const offerOrg = ent !== undefined && ent.mode === 'personal' && ent.available !== undefined
  const dataDescription = status.dshHomeOverridden === true
    ? t('set.data.dshHomeNote')
    : t('set.data.isolatedNote')

  const navItems: SettingsNavItem[] = [
    { id: 'general', label: t('set.nav.general'), ...(hasGeneralAttention(status) ? { attention: 'info' as const } : {}) },
    { id: 'security', label: t('set.nav.security') },
    { id: 'runtime', label: t('set.nav.runtime'), ...(runtimeAttention ? { attention: 'warn' as const } : {}) },
    { id: 'account', label: t('set.nav.organization') },
    { id: 'diagnostics', label: t('set.nav.diagnostics') },
    { id: 'updates', label: t('set.nav.updates'), ...(hasUpdateAttention(update) ? { attention: 'info' as const } : {}) },
  ]
  const resolvedSection: SettingsSectionId = navItems.some(item => item.id === candidateSection)
    ? candidateSection
    : 'general'

  return (
    <div className="dsh_wb_page">
      <div className="dsh_wb_scroll">
        <div className="dsh_wb_container">
          <header className="dsh_wb_header" data-window-drag>
            <div className="dsh_wb_heading">
              <h1 className="dsh_wb_title">{t('nav.settings')}</h1>
              <div className="dsh_wb_meta">
                <span>{t('set.page.subtitle')}</span>
                <span className="dsh_wb_metaSep" aria-hidden="true">·</span>
                <span>v{status.desktopVersion}</span>
              </div>
            </div>
            <div className="dsh_wb_headerActions">
              {offerOrg && resolvedSection !== 'account' && (
                <button
                  type="button"
                  className="dsh_wb_btn"
                  disabled={returnOrgBusy}
                  onClick={() => { void handleReturnToOrganisation() }}
                >
                  {t('set.org.returnQuickBtn', { org: ent.available ?? '' })}
                </button>
              )}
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
              <button
                type="button"
                className="dsh_wb_btn"
                onClick={() => { void bridge.connection.restart() }}
              >
                {t('set.page.restart')}
              </button>
            </div>
          </header>

          <SettingsShell
            variant="tabs"
            navLabel={t('nav.settings')}
            items={navItems}
            activeSection={resolvedSection}
            onSelectSection={handleSelectSection}
          >
            {returnOrgError !== null && (
              <div className="dsh_wb_notice is-err" role="alert">
                {returnOrgError}
              </div>
            )}
              {resolvedSection === 'general' && (
                <div className="dsh_wb_settingsInner">
                  <TrayIconSection status={status} t={t} bridge={bridge} onRefreshStatus={onRefreshStatus} />

                  <NetworkProxySection status={status} t={t} bridge={bridge} onRefreshStatus={onRefreshStatus} />

                  <PluginSourcesSection status={status} chinese={chinese} t={t} bridge={bridge} onRefreshStatus={onRefreshStatus} />

                  <div className="dsh_wb_group">
                    <h2 className="dsh_wb_groupTitle">
                      {t('set.data.title')}
                      {status.dshHomeOverridden === true && <span className="dsh_wb_tag">DSH_HOME</span>}
                    </h2>
                    <div className="dsh_wb_groupCard">
                      <div className="dsh_wb_cardSection">
                        {status.dshDataHome !== undefined && (
                          <div className="dsh_wb_mono">{status.dshDataHome}</div>
                        )}
                        <p className={`dsh_wb_caption ${status.dshDataHome === undefined ? 'dsh_wb_captionFlat' : ''}`} aria-live="polite">
                          {dataDescription}
                        </p>
                        <LegacyDataImportSection status={status} t={t} bridge={bridge} onRefreshStatus={onRefreshStatus} />
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {resolvedSection === 'security' && (
                <div className="dsh_wb_settingsInner">
                  <SecurityGuardrailsSection mode="personal" chinese={chinese} t={t} bridge={bridge} restartRequired={status.localSecurityRestartRequired === true} />
                </div>
              )}

              {resolvedSection === 'runtime' && (
                <div className="dsh_wb_settingsInner">
                  <AgentRuntimeSection
                    agentRuntime={status.agentRuntime}
                    connectionMode={status.mode}
                    legacyRuntimePresent={status.legacyAgentRuntimePresent}
                    legacyRuntimeDir={status.legacyAgentRuntimeDir}
                    chinese={chinese}
                    t={t}
                    bridge={bridge}
                    onRefreshStatus={onRefreshStatus}
                  />
                </div>
              )}

              {resolvedSection === 'account' && (
                <div className="dsh_wb_settingsInner">
                  <PersonalOrgSection status={status} t={t} bridge={bridge} />
                </div>
              )}

              {resolvedSection === 'diagnostics' && (
                <div className="dsh_wb_settingsInner">
                  <RuntimeStatusFactsCard status={status} chinese={chinese} t={t} />
                  <DiagnosticsSection mode={status.mode} t={t} bridge={bridge} />
                </div>
              )}

              {resolvedSection === 'updates' && (
                <div className="dsh_wb_settingsInner">
                  <SoftwareUpdateSection status={status} update={update} enterprise={false} t={t} bridge={bridge} />
                  <AboutProSection chinese={chinese} t={t} />
                </div>
              )}
          </SettingsShell>
          <WorkbenchFooter
            version={status.desktopVersion}
            chinese={chinese}
            t={t}
            onOpenAbout={handleOpenAbout}
          />
        </div>
      </div>
    </div>
  )
}
