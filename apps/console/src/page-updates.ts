import { t, tf } from './i18n.ts'
import { api, apiBinary, errorMessage, guardDownload, isAbortError, isApiError, verifiedDownload } from './api.ts'
import { full, percent, shareBar } from './format.ts'
import { renderMarkdown } from './markdown.ts'
import {
  absolute, badge, busy, button, callout, checkboxCard, confirmAction, copyButton, deviceNavTabs, empty, field, h, icon, openDialog,
  pageHead, panel, saveBar, segmentedControl, select, setFieldError, settingRow, skeletonList, switchControl, table,
  timeCell, toast, type Child,
} from './ui.ts'
import type { ConsoleContext } from './types.ts'

type ClientUpdateMode = 'hosted' | 'official'
type HostedFeedTransportState = 'https' | 'loopback-http' | 'intranet-http'
type RouteQuery = URLSearchParams | string

interface Crumb {
  label: string
  href?: string
}

export interface UpdatesPageContext extends Omit<ConsoleContext, 'query' | 'signal' | 'refresh'> {
  query?: RouteQuery
  signal?: AbortSignal
  replaceHash: (nextHash: string) => void
  render: (crumbs: readonly Crumb[], content: Child) => void
  refresh: () => Promise<void> | undefined
}

export interface ClientPlatformDef {
  key: string
  label: string
  ext: string
}

export interface ParsedInstallerFilename {
  version: string
  platform: string
}

export interface FleetPlatformBucket {
  os: string
  arch: string
  count: number
}

export interface FleetVersionBucket {
  version: string
  count: number
}

export interface ClientReleaseAsset {
  platform: string
  filename: string
  sizeBytes: number
  sha256: string
  uploadedAt: number
  filePresent?: boolean
}

export interface MissingFleetPlatform {
  label: string
  count: number
}

interface ClientReleaseRecord {
  version: string
  status: string
  notes?: string
  publishedAt?: number | null
  assets: ClientReleaseAsset[]
}

interface ClientUpdatePolicy {
  mode?: ClientUpdateMode
  autoCheck?: boolean
  force?: boolean
  minVersion?: string | null
}

interface ClientDownloadPortalDefaults {
  maxConcurrent: number
  rateLimitMbPerSec: number
  totalRateLimitMbPerSec: number
}

interface ClientDownloadPortalState {
  enabled: boolean
  showJoinAddress: boolean
  url: string
  maxConcurrent: number
  rateLimitMbPerSec: number
  totalRateLimitMbPerSec: number
  customMaxConcurrent?: number | null
  customRateLimitMbPerSec?: number | null
  customTotalRateLimitMbPerSec?: number | null
  defaults: ClientDownloadPortalDefaults
}

interface ClientUpdatesResponse {
  serverVersion: string
  hostedFeedUrl: string
  hostedFeedSecure?: boolean
  hostedFeedLoopback?: boolean
  maxBytes: number
  policy: ClientUpdatePolicy
  portal?: ClientDownloadPortalState | null
  releases: ClientReleaseRecord[]
  fleet: {
    total: number
    legacyProtocolCount: number
    byVersion: FleetVersionBucket[]
    byPlatform: FleetPlatformBucket[]
  }
}

interface RuntimePackRecord {
  platform: string
  runtimeVersion: string
  pythonVersion: string
  sizeBytes: number
  signed: boolean
  filePresent: boolean
  sha256: string
  downloadUrl: string
}

interface RuntimePacksResponse {
  maxBytes?: number
  packages?: RuntimePackRecord[]
}

interface RevisionResponse {
  revision?: number
}

interface UploadedAssetResponse {
  version: string
  platform: string
}

interface UploadedRuntimePackResponse {
  platform: string
  runtimeVersion: string
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/
let notesFieldSerial = 0

export const CLIENT_PLATFORMS: readonly ClientPlatformDef[] = [
  { key: 'win-x64', label: 'Windows x64 (.exe)', ext: '.exe' },
  { key: 'win-arm64', label: 'Windows ARM64 (.exe)', ext: '.exe' },
  { key: 'mac-arm64', label: 'macOS Apple Silicon (.dmg)', ext: '.dmg' },
  { key: 'mac-x64', label: 'macOS Intel (.dmg)', ext: '.dmg' },
  { key: 'linux-deb-x64', label: 'Linux Ubuntu/Debian x64 (.deb)', ext: '.deb' },
  { key: 'linux-deb-arm64', label: 'Linux Ubuntu/Debian ARM64 (.deb)', ext: '.deb' },
  { key: 'linux-x64', label: 'Linux x64 (.AppImage)', ext: '.AppImage' },
  { key: 'linux-arm64', label: 'Linux ARM64 (.AppImage)', ext: '.AppImage' },
]

const PLATFORM_LABEL = new Map(CLIENT_PLATFORMS.map(item => [item.key, item.label]))
const PLATFORM_EXT = new Map(CLIENT_PLATFORMS.map(item => [item.key, item.ext]))

const FILENAME_MATCHERS: ReadonlyArray<{ platform: string; suffixes: readonly string[] }> = [
  { platform: 'mac-arm64', suffixes: ['-mac-arm64.dmg'] },
  { platform: 'mac-x64', suffixes: ['-mac-x64.dmg'] },
  { platform: 'win-arm64', suffixes: ['-win-arm64.exe'] },
  { platform: 'win-x64', suffixes: ['-win-x64.exe'] },
  { platform: 'linux-deb-arm64', suffixes: ['-linux-arm64.deb'] },
  { platform: 'linux-deb-x64', suffixes: ['-linux-amd64.deb', '-linux-x64.deb'] },
  { platform: 'linux-arm64', suffixes: ['-linux-arm64.appimage'] },
  { platform: 'linux-x64', suffixes: ['-linux-x86_64.appimage', '-linux-x64.appimage'] },
]

/** Detect `{ version, platform }` from standard build/GitHub installer filenames. */
export function parseInstallerFilename(filename: string | null | undefined): ParsedInstallerFilename | undefined {
  const name = String(filename ?? '').trim().split(/[\\/]/).pop() ?? ''
  const lower = name.toLowerCase()
  const prefix = ['dsmatrix-'].find(item => lower.startsWith(item))
  if (prefix) {
    for (const matcher of FILENAME_MATCHERS) {
      for (const suffix of matcher.suffixes) {
        if (!lower.endsWith(suffix)) continue
        const version = name.slice(prefix.length, name.length - suffix.length)
        if (VERSION_RE.test(version)) return { version, platform: matcher.platform }
      }
    }
  }
  // Fallback: guess platform by extension only so renamed custom builds still pre-select a sensible target.
  if (lower.endsWith('.exe')) return { version: '', platform: lower.includes('arm64') ? 'win-arm64' : 'win-x64' }
  if (lower.endsWith('.dmg')) return { version: '', platform: lower.includes('x64') ? 'mac-x64' : 'mac-arm64' }
  if (lower.endsWith('.deb')) return { version: '', platform: lower.includes('arm64') ? 'linux-deb-arm64' : 'linux-deb-x64' }
  if (lower.endsWith('.appimage')) return { version: '', platform: lower.includes('arm64') ? 'linux-arm64' : 'linux-x64' }
  return undefined
}

/** Active fleet (os, arch) buckets not covered by a release's present assets. */
export function missingFleetPlatforms(
  fleetByPlatform: readonly FleetPlatformBucket[] | null | undefined,
  assets: ReadonlyArray<Pick<ClientReleaseAsset, 'platform' | 'filePresent'>> | null | undefined,
): MissingFleetPlatform[] {
  const present = new Set((assets ?? []).filter(asset => asset.filePresent !== false).map(asset => asset.platform))
  const missing: MissingFleetPlatform[] = []
  for (const bucket of fleetByPlatform ?? []) {
    if (bucket.os === 'darwin') {
      const key = bucket.arch === 'arm64' ? 'mac-arm64' : 'mac-x64'
      if (!present.has(key)) missing.push({ label: PLATFORM_LABEL.get(key) ?? key, count: bucket.count })
    } else if (bucket.os === 'win32') {
      const key = bucket.arch === 'arm64' ? 'win-arm64' : 'win-x64'
      if (!present.has(key)) missing.push({ label: PLATFORM_LABEL.get(key) ?? key, count: bucket.count })
    } else if (bucket.os === 'linux') {
      const covered = bucket.arch === 'arm64'
        ? (present.has('linux-deb-arm64') || present.has('linux-arm64'))
        : (present.has('linux-deb-x64') || present.has('linux-x64'))
      if (!covered) missing.push({ label: bucket.arch === 'arm64' ? 'Linux ARM64' : 'Linux x64', count: bucket.count })
    }
  }
  return missing
}

export function hostedFeedTransportState(rawUrl: string | null | undefined): HostedFeedTransportState {
  let parsed: URL
  try {
    parsed = new URL(String(rawUrl ?? ''))
  } catch (_invalidUrl) {
    // Unparseable feed URL is treated conservatively as intranet HTTP.
    return 'intranet-http'
  }
  if (parsed.protocol === 'https:') return 'https'
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '::1'
    || (() => {
      const parts = host.split('.')
      return parts.length === 4 && Number(parts[0]) === 127 && parts.every(p => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)
    })()
  return isLoopback ? 'loopback-http' : 'intranet-http'
}

function compareSimpleSemver(a: string, b: string): number | undefined {
  const parse = (v: string) => {
    const withoutBuild = String(v).trim().replace(/^v/i, '').split('+', 1)[0] ?? ''
    const dashIndex = withoutBuild.indexOf('-')
    const core = dashIndex === -1 ? withoutBuild : withoutBuild.slice(0, dashIndex)
    const pre = dashIndex === -1 ? '' : withoutBuild.slice(dashIndex + 1)
    const parts = core.split('.').map(n => Number(n))
    if (parts.length !== 3 || parts.some(n => !Number.isInteger(n) || n < 0)) return undefined
    return { parts, pre }
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return undefined
  for (let i = 0; i < 3; i += 1) {
    const partA = pa.parts[i] ?? 0
    const partB = pb.parts[i] ?? 0
    if (partA !== partB) return partA < partB ? -1 : 1
  }
  if (pa.pre === pb.pre) return 0
  if (pa.pre === '') return 1
  if (pb.pre === '') return -1
  return pa.pre.localeCompare(pb.pre)
}

export function isLegacyHttpBlockedClientVersion(version: string | null | undefined): boolean {
  const clean = String(version ?? '').trim()
  if (clean === '' || clean === 'unknown') return false
  const cmp = compareSimpleSemver(clean, '2.0.6')
  return cmp !== undefined && cmp < 0
}

function formatMb(bytes: number): string {
  return (Number(bytes) / 1024 / 1024).toFixed(1) + ' MB'
}

function releaseStatusBadge(status: string): HTMLSpanElement {
  if (status === 'published') return badge(t('当前发布'), 'ok')
  if (status === 'draft') return badge(t('草稿'), 'warn')
  return badge(t('历史版本'), 'plain')
}

function readQueryParam(query: RouteQuery | undefined, key: string): string | null {
  if (query instanceof URLSearchParams) return query.get(key)
  if (typeof query === 'string') return new URLSearchParams(query).get(key)
  return null
}

function extractProfileName(entry: unknown): string {
  if (entry !== null && typeof entry === 'object' && 'name' in entry) {
    const name = (entry as { name?: unknown }).name
    if (typeof name === 'string') return name
  }
  return ''
}

export async function render(ctx: UpdatesPageContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const data = await api<ClientUpdatesResponse>('GET', '/admin/api/client-updates', undefined, reqOpts)
  const writable = ctx.canWrite()
  const published = data.releases.find(item => item.status === 'published') ?? null
  const feedTransport = hostedFeedTransportState(data.hostedFeedUrl)
  const isIntranetHttpFeed = data.hostedFeedSecure === false && data.hostedFeedLoopback === false
    ? true
    : feedTransport === 'intranet-http'
  const legacyHttpBlockedCount = (data.fleet?.byVersion ?? [])
    .filter(row => isLegacyHttpBlockedClientVersion(row.version))
    .reduce((sum, row) => sum + Number(row.count ?? 0), 0)

  const initialDraft: {
    mode: ClientUpdateMode
    autoCheck: string
    force: boolean
    minVersion: string
  } = {
    mode: data.policy.mode ?? 'official',
    autoCheck: data.policy.autoCheck === undefined ? '' : (data.policy.autoCheck ? 'on' : 'off'),
    force: data.policy.force === true,
    minVersion: data.policy.minVersion ?? '',
  }
  const draft = { ...initialDraft }
  const isPolicyDirty = () => draft.mode !== initialDraft.mode
    || draft.autoCheck !== initialDraft.autoCheck
    || draft.force !== initialDraft.force
    || draft.minVersion !== initialDraft.minVersion

  const MODES: ReadonlyArray<[ClientUpdateMode, string, string]> = [
    ['hosted', t('跟随服务端托管（推荐 · 企业内网）'), t('客户端仅从本服务端获取已发布的版本，不访问 GitHub；服务端未发布新版时客户端保持当前版本不升级')],
    ['official', t('官方 GitHub 更新源'), t('使用官方 GitHub Releases 自动检查更新，适用于可直连公网的环境')],
  ]

  const policyHost = h('div')
  const saveBarHost = h('div')
  const minVerError = h('div', { class: 'error', role: 'alert' })
  let currentMinVerInput: HTMLInputElement | null = null
  let ensureInstallersView = () => {}

  const syncPolicyDirty = () => {
    const dirty = writable && isPolicyDirty()
    ctx.setDirty(dirty)
    if (!dirty) {
      saveBarHost.replaceChildren()
      return
    }
    saveBarHost.replaceChildren(saveBar({
      message: t('客户端升级策略有未保存的修改'),
      saveLabel: t('保存升级策略'),
      onDiscard: () => {
        Object.assign(draft, initialDraft)
        setFieldError(null, minVerError, '')
        drawPolicy()
        syncPolicyDirty()
      },
      onSave: (btn) => { void savePolicy(btn) },
    }))
  }

  const savePolicy = (btn: HTMLButtonElement) => busy(btn, async () => {
    setFieldError(currentMinVerInput, minVerError, '')
    const cleanMinVer = draft.minVersion.trim().replace(/^v/i, '')
    if (draft.force && cleanMinVer !== '' && !VERSION_RE.test(cleanMinVer)) {
      ensureInstallersView()
      setFieldError(currentMinVerInput, minVerError, t('版本号格式须为 x.y.z，例如 0.11.0'))
      currentMinVerInput?.focus()
      return
    }
    const payload = {
      mode: draft.mode,
      autoCheck: draft.autoCheck === '' ? null : draft.autoCheck === 'on',
      force: draft.force,
      minVersion: (!draft.force || cleanMinVer === '') ? null : cleanMinVer,
    }
    const res = await api<RevisionResponse>('PATCH', '/admin/api/client-updates/policy', payload)
    if (ctx.me.organization && res.revision !== undefined) ctx.me.organization.revision = res.revision
    ctx.setDirty(false)
    toast(t('已保存客户端升级策略，在线设备将自动同步'))
    void ctx.refresh()
  })

  const drawPolicy = () => {
    const modeCards = h('div', { class: 'checks two' }, MODES.map(([id, title, desc]) =>
      h('label', { class: 'check' + (draft.mode === id ? ' on' : '') },
        h('input', {
          type: 'radio',
          name: 'client-update-mode',
          checked: draft.mode === id,
          disabled: !writable,
          onchange: () => {
            draft.mode = id
            setFieldError(null, minVerError, '')
            drawPolicy()
            syncPolicyDirty()
          },
        }),
        h('div', {}, h('div', { class: 'check-title' }, title), h('div', { class: 'check-desc' }, desc)))))

    const minVerInput = h('input', {
      value: draft.minVersion,
      disabled: !writable,
      placeholder: draft.mode === 'hosted' ? t('留空则自动跟随当前发布版本') : t('留空则强制升级到更新源最新版本'),
      oninput: (event: Event) => { draft.minVersion = (event.target as HTMLInputElement).value; setFieldError(minVerInput, minVerError, ''); syncPolicyDirty() },
    })

    currentMinVerInput = draft.force ? minVerInput : null

    const policyNodes: Node[] = [
      h('dl', { class: 'props' },
        h('dt', {}, t('服务端版本')), h('dd', { class: 'mono' }, 'v' + data.serverVersion),
        h('dt', {}, t('当前发布客户端')),
        h('dd', {}, published
          ? h('span', { class: 'title-line' }, h('span', { class: 'mono' }, 'v' + published.version), badge(tf('{n} 个平台包', { n: published.assets.filter(a => a.filePresent === true).length }), 'ok'))
          : h('span', { class: 'faint' }, t('未发布（托管模式下客户端不会升级）'))),
        h('dt', {}, t('托管更新源地址')),
        h('dd', {}, h('div', { class: 'title-line' }, h('code', { class: 'mono' }, data.hostedFeedUrl), copyButton(data.hostedFeedUrl)))),
      h('div', { class: 'field' }, h('div', { class: 'label' }, t('更新源模式')), modeCards),
      h('div', { class: 'field-row' },
        field(
          t('强制升级'),
          checkboxCard({
            checked: draft.force,
            disabled: !writable,
            title: t('开启强制升级'),
            description: t('低于目标版本的在线设备将立即收到不可忽略的强制更新弹窗'),
            onchange: (checked) => {
              draft.force = checked
              setFieldError(null, minVerError, '')
              drawPolicy()
              syncPolicyDirty()
            },
          }),
        ),
        draft.force && field(
          t('最低要求版本（可选）'),
          minVerInput,
          draft.mode === 'hosted'
            ? t('留空时自动跟随下方「当前发布」的客户端版本；每次发布新版本后，在线设备将自动触发强制升级')
            : t('留空时只要更新源存在更高版本即强制升级'),
          minVerError,
        ),
        field(
          t('自动检查更新'),
          select([['', t('默认（开启）')], ['on', t('开启')], ['off', t('关闭')]], draft.autoCheck, (value) => {
            draft.autoCheck = value
            syncPolicyDirty()
          }, t('自动检查更新')),
          t('开启强制升级时，客户端收到新策略会立即检查，不受 12 小时自动检查间隔限制'),
        ),
      ),
    ]
    if (draft.mode === 'hosted' && isIntranetHttpFeed) {
      policyNodes.push(callout('warn', legacyHttpBlockedCount > 0
        ? tf('当前托管更新源使用内网 HTTP（服务端已对清单启用 Ed25519 签名）。v2.0.6 及以上客户端可直接通过内网 HTTP 自动更新与强制升级；当前有 {n} 台在用设备运行 v2.0.5 及更早版本，这些设备仍强制要求 HTTPS，须先手动覆盖升级一次或为服务端配置 HTTPS 反向代理。', { n: legacyHttpBlockedCount })
        : t('当前托管更新源使用内网 HTTP（服务端已对清单启用 Ed25519 签名）。v2.0.6 及以上客户端可直接通过内网 HTTP 自动更新与强制升级；v2.0.5 及更早版本客户端仍强制要求 HTTPS，须先手动覆盖升级一次或为服务端配置 HTTPS 反向代理。')))
    }
    if (draft.mode === 'hosted' && !published) {
      policyNodes.push(callout('info', t('当前尚未发布任何客户端版本。客户端切换到服务端托管模式后将保持现有版本不升级，待您上传并发布新版本后才会一起升级。')))
    }
    if (draft.force && data.fleet.legacyProtocolCount > 0) {
      policyNodes.push(callout('warn', tf('当前有 {n} 台在用设备运行旧版客户端（协议低于 v7）。这些设备会先通过已下发的内网更新源升级到新版，升级完成后即可全程受强制升级策略管控。', { n: data.fleet.legacyProtocolCount })))
    }
    policyHost.replaceChildren(...policyNodes)
    if (!writable) {
      for (const el of policyHost.querySelectorAll('select')) el.disabled = true
    }
  }
  drawPolicy()

  const portalState: ClientDownloadPortalState = data.portal ?? {
    enabled: false,
    showJoinAddress: true,
    url: new URL('/download', data.hostedFeedUrl).href,
    maxConcurrent: 16,
    rateLimitMbPerSec: 0,
    totalRateLimitMbPerSec: 0,
    customMaxConcurrent: null,
    customRateLimitMbPerSec: null,
    customTotalRateLimitMbPerSec: null,
    defaults: { maxConcurrent: 16, rateLimitMbPerSec: 0, totalRateLimitMbPerSec: 0 },
  }
  const portalDraft = {
    enabled: portalState.enabled === true,
    showJoinAddress: portalState.showJoinAddress !== false,
    maxConcurrent: portalState.customMaxConcurrent === null || portalState.customMaxConcurrent === undefined ? '' : String(portalState.customMaxConcurrent),
    rateLimitMbPerSec: portalState.customRateLimitMbPerSec === null || portalState.customRateLimitMbPerSec === undefined ? '' : String(portalState.customRateLimitMbPerSec),
    totalRateLimitMbPerSec: portalState.customTotalRateLimitMbPerSec === null || portalState.customTotalRateLimitMbPerSec === undefined ? '' : String(portalState.customTotalRateLimitMbPerSec),
  }
  const portalHost = h('div')
  const portalBadgeHost = h('span')
  const portalActionHost = h('div', { class: 'title-line' })
  const portalErrMaxConn = h('div', { class: 'error', role: 'alert' })
  const portalErrPerConn = h('div', { class: 'error', role: 'alert' })
  const portalErrTotal = h('div', { class: 'error', role: 'alert' })

  const savePortal = (
    patch: Record<string, unknown>,
    btn: HTMLButtonElement | null | undefined,
    message: string,
    onCommitted?: () => void,
  ) => busy(btn, async () => {
    const res = await api<RevisionResponse>('PATCH', '/admin/api/client-updates/portal', patch)
    if (ctx.me.organization && res.revision !== undefined) ctx.me.organization.revision = res.revision
    onCommitted?.()
    toast(message)
    await ctx.refresh()
  })

  const parseOptionalBoundedInt = (
    raw: string,
    min: number,
    max: number,
    label: string,
  ): { ok: true; value: number | null } | { ok: false; error: string } => {
    const trimmed = String(raw).trim()
    if (trimmed === '') return { ok: true, value: null }
    if (!/^\d+$/.test(trimmed)) return { ok: false, error: tf('{label}须为 {min}–{max} 的整数（留空使用默认值，0 表示不限）', { label, min, max }) }
    const num = Number(trimmed)
    if (!Number.isSafeInteger(num) || num < min || num > max) {
      return { ok: false, error: tf('{label}须为 {min}–{max} 的整数（留空使用默认值，0 表示不限）', { label, min, max }) }
    }
    return { ok: true, value: num }
  }

  const drawPortal = () => {
    portalBadgeHost.replaceChildren(badge(portalDraft.enabled ? t('已开启') : t('已关闭'), portalDraft.enabled ? 'ok' : 'plain'))
    const toggleSwitch = writable
      ? switchControl({
          checked: portalDraft.enabled,
          label: t('开启客户端下载门户'),
          tooltip: portalDraft.enabled ? t('关闭下载门户') : t('开启下载门户'),
          onchange: (next, event, setChecked) => {
            void savePortal(
              { enabled: next },
              event.currentTarget as HTMLButtonElement,
              next ? t('已开启客户端下载门户') : t('已关闭客户端下载门户'),
              () => { portalDraft.enabled = next; setChecked(next) },
            )
          },
        })
      : null
    const actionNodes: Node[] = [portalBadgeHost]
    if (portalDraft.enabled) {
      actionNodes.push(h('a', { class: 'btn small', href: portalState.url, target: '_blank', rel: 'noreferrer' }, icon('externalLink'), t('打开门户')))
    }
    if (toggleSwitch) actionNodes.push(toggleSwitch)
    portalActionHost.replaceChildren(...actionNodes)

    const maxConnInput = h('input', {
      type: 'number',
      min: 0,
      max: 1000,
      value: portalDraft.maxConcurrent,
      disabled: !writable,
      placeholder: tf('默认 {n}', { n: portalState.defaults.maxConcurrent }),
      oninput: (event: Event) => { portalDraft.maxConcurrent = (event.target as HTMLInputElement).value; setFieldError(maxConnInput, portalErrMaxConn, '') },
    })
    const perConnInput = h('input', {
      type: 'number',
      min: 0,
      max: 10000,
      value: portalDraft.rateLimitMbPerSec,
      disabled: !writable,
      placeholder: tf('默认 {n}（0 不限）', { n: portalState.defaults.rateLimitMbPerSec }),
      oninput: (event: Event) => { portalDraft.rateLimitMbPerSec = (event.target as HTMLInputElement).value; setFieldError(perConnInput, portalErrPerConn, '') },
    })
    const totalInput = h('input', {
      type: 'number',
      min: 0,
      max: 10000,
      value: portalDraft.totalRateLimitMbPerSec,
      disabled: !writable,
      placeholder: tf('默认 {n}（0 不限）', { n: portalState.defaults.totalRateLimitMbPerSec }),
      oninput: (event: Event) => { portalDraft.totalRateLimitMbPerSec = (event.target as HTMLInputElement).value; setFieldError(totalInput, portalErrTotal, '') },
    })
    const saveLimitsBtn = writable ? button(t('保存流控设置'), {
      kind: 'small',
      onclick: () => {
        setFieldError(maxConnInput, portalErrMaxConn, '')
        setFieldError(perConnInput, portalErrPerConn, '')
        setFieldError(totalInput, portalErrTotal, '')
        const pMax = parseOptionalBoundedInt(portalDraft.maxConcurrent, 0, 1000, t('最大并发下载数'))
        const pPer = parseOptionalBoundedInt(portalDraft.rateLimitMbPerSec, 0, 10000, t('单连接限速'))
        const pTotal = parseOptionalBoundedInt(portalDraft.totalRateLimitMbPerSec, 0, 10000, t('总带宽上限'))
        let bad = false
        if (!pMax.ok) { setFieldError(maxConnInput, portalErrMaxConn, pMax.error); bad = true }
        if (!pPer.ok) { setFieldError(perConnInput, portalErrPerConn, pPer.error); bad = true }
        if (!pTotal.ok) { setFieldError(totalInput, portalErrTotal, pTotal.error); bad = true }
        if (bad || !pMax.ok || !pPer.ok || !pTotal.ok) return
        void savePortal(
          {
            maxConcurrent: pMax.value,
            rateLimitMbPerSec: pPer.value,
            totalRateLimitMbPerSec: pTotal.value,
          },
          saveLimitsBtn,
          t('已保存下载流控设置，实时生效'),
        )
      },
    }) : null

    const limitsSection = h('details', { class: 'details-box' },
      h('summary', {}, tf('下载并发与限速（当前：并发 {c} · 单连接 {p} · 总带宽 {tot}）', {
        c: portalState.maxConcurrent === 0 ? t('不限') : String(portalState.maxConcurrent),
        p: portalState.rateLimitMbPerSec === 0 ? t('不限') : String(portalState.rateLimitMbPerSec) + ' MB/s',
        tot: portalState.totalRateLimitMbPerSec === 0 ? t('不限') : String(portalState.totalRateLimitMbPerSec) + ' MB/s',
      })),
      h('p', { class: 'muted' }, t('流控策略实时生效，无需重启服务；同时作用于下载门户与应用内自动更新。设为 0 表示不限制，留空则跟随服务端环境变量默认值。')),
      h('div', { class: 'field-row' },
        field(t('最大并发下载数'), maxConnInput, tf('默认值：{n}（0 表示不限）', { n: portalState.defaults.maxConcurrent }), portalErrMaxConn),
        field(t('单连接限速（MB/s）'), perConnInput, tf('默认值：{n}（0 表示不限）', { n: portalState.defaults.rateLimitMbPerSec }), portalErrPerConn),
        field(t('总带宽上限（MB/s）'), totalInput, tf('默认值：{n}（0 表示不限）', { n: portalState.defaults.totalRateLimitMbPerSec }), portalErrTotal),
      ),
      saveLimitsBtn && h('div', { class: 'inline-add' }, saveLimitsBtn),
    )

    const portalNodes: Node[] = []
    if (portalDraft.enabled) {
      portalNodes.push(
        h('dl', { class: 'props' },
          h('dt', {}, t('门户访问地址')),
          h('dd', {}, h('div', { class: 'title-line' }, h('code', { class: 'mono' }, portalState.url), copyButton(portalState.url)))),
        settingRow({
          title: t('在下载门户展示加入地址'),
          description: t('关闭后门户仅提供安装包下载，不包含组织加入地址'),
          controlText: portalDraft.showJoinAddress ? t('已展示') : t('已隐藏'),
          control: switchControl({
            checked: portalDraft.showJoinAddress,
            disabled: !writable,
            label: t('在下载门户展示加入地址'),
            onchange: (next, event, setChecked) => {
              void savePortal(
                { showJoinAddress: next },
                event.currentTarget as HTMLButtonElement,
                next ? t('已在下载门户展示首次接入指引') : t('已隐藏下载门户内的加入地址'),
                () => { portalDraft.showJoinAddress = next; setChecked(next) },
              )
            },
          }),
        }),
      )
      if (portalDraft.showJoinAddress && isIntranetHttpFeed) {
        portalNodes.push(callout('warn', t('当前下载门户通过内网 HTTP 访问。如对页面篡改有安全要求，请关闭「展示加入地址」，并通过企业 IM 或邮件单独发送带校验码的加入地址。')))
      }
      if (!published) {
        portalNodes.push(callout('info', t('当前尚未发布任何客户端版本，门户将显示空态提示。发布版本后门户会自动展示对应平台下载链接。')))
      }
    } else {
      portalNodes.push(h('p', { class: 'muted' }, t('默认关闭。需要进行首次冷安装分发或处理手动覆盖升级时按需开启，用完可随时关闭，不影响已安装设备的应用内自动更新。')))
    }
    portalNodes.push(limitsSection)
    portalHost.replaceChildren(...portalNodes)
  }
  drawPortal()

  const markdownNotesField = ({ label, input, hint }: { label: string; input: HTMLTextAreaElement; hint?: string }) => {
    if (input.id === '') input.id = 'updates-md-' + String(notesFieldSerial += 1)
    const preview = h('div', { class: 'md-content release-notes-preview hidden' })
    const editBtn = h('button', { type: 'button', class: 'active', 'aria-pressed': 'true' }, t('编辑'))
    const previewBtn = h('button', { type: 'button', 'aria-pressed': 'false' }, t('预览'))
    const setMode = (mode: 'edit' | 'preview') => {
      const isPreview = mode === 'preview'
      editBtn.classList.toggle('active', !isPreview)
      editBtn.setAttribute('aria-pressed', isPreview ? 'false' : 'true')
      previewBtn.classList.toggle('active', isPreview)
      previewBtn.setAttribute('aria-pressed', isPreview ? 'true' : 'false')
      input.classList.toggle('hidden', isPreview)
      preview.classList.toggle('hidden', !isPreview)
      if (isPreview) {
        if (input.value.trim() === '') {
          preview.replaceChildren(h('p', { class: 'muted' }, t('尚未填写更新说明')))
        } else {
          preview.replaceChildren(renderMarkdown(input.value, { className: 'md-content' }))
        }
      }
    }
    editBtn.addEventListener('click', () => setMode('edit'))
    previewBtn.addEventListener('click', () => setMode('preview'))
    return h('div', { class: 'field' },
      h('div', { class: 'md-editor-head' },
        h('label', { class: 'field-label', for: input.id }, label),
        h('div', { class: 'segmented small' }, editBtn, previewBtn)),
      input,
      preview,
      hint && h('div', { class: 'help' }, hint))
  }

  const openUploadDialog = (initialVersion = '', initialNotes = '') => {
    let chosenFile: File | null = null
    const verError = h('div', { class: 'error', role: 'alert' })
    const fileError = h('div', { class: 'error', role: 'alert' })
    const verInput = h('input', {
      value: initialVersion,
      autocomplete: 'off',
      placeholder: '0.11.0',
      oninput: () => { setFieldError(verInput, verError, '') },
    })
    let selectedPlatform = 'win-x64'
    const platformSelect = select(
      CLIENT_PLATFORMS.map((item): [string, string] => [item.key, item.label]),
      selectedPlatform,
      (value) => { selectedPlatform = value },
      t('目标平台'),
    )
    const notesInput = h('textarea', {
      rows: '3',
      value: initialNotes,
      placeholder: t('选填：展示在员工更新弹窗中的本次更新说明（支持 Markdown）'),
    })
    const fileLabel = h('span', { class: 'muted' }, t('尚未选择文件'))
    const fileInput = h('input', { type: 'file', accept: '.exe,.dmg,.deb,.AppImage,.appimage', hidden: true })
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0] ?? null
      chosenFile = file
      setFieldError(null, fileError, '')
      if (!file) { fileLabel.textContent = t('尚未选择文件'); return }
      fileLabel.textContent = file.name + ' (' + formatMb(file.size) + ')'
      const parsed = parseInstallerFilename(file.name)
      if (parsed) {
        if (!verInput.value.trim() && parsed.version) verInput.value = parsed.version
        selectedPlatform = parsed.platform
        platformSelect.value = parsed.platform
      }
    })
    return openDialog<boolean>({
      title: initialVersion ? tf('为 v{ver} 上传平台安装包', { ver: initialVersion }) : t('上传客户端安装包'),
      wide: true,
      isDirty: () => chosenFile !== null || verInput.value.trim() !== initialVersion || notesInput.value !== initialNotes,
      build: (close) => {
        const uploadBtn = button(t('上传安装包'), {
          kind: 'primary',
          iconName: 'upload',
          onclick: () => {
            void busy(uploadBtn, async () => {
              const cleanVer = verInput.value.trim().replace(/^v/i, '')
              const file = chosenFile
              let invalid = false
              if (setFieldError(verInput, verError, !VERSION_RE.test(cleanVer) ? t('请填写有效版本号，例如 0.11.0') : '')) invalid = true
              if (setFieldError(null, fileError, !file ? t('请选择要上传的客户端安装包') : '')) invalid = true
              if (invalid || !file) return
              const expectedExt = PLATFORM_EXT.get(selectedPlatform) ?? ''
              if (expectedExt && !file.name.toLowerCase().endsWith(expectedExt.toLowerCase())) {
                setFieldError(null, fileError, tf('所选平台需要 {ext} 格式的安装包', { ext: expectedExt }))
                return
              }
              if (file.size > data.maxBytes) {
                setFieldError(null, fileError, tf('文件体积 ({size}) 超过服务端允许上限 ({max})', { size: formatMb(file.size), max: formatMb(data.maxBytes) }))
                return
              }
              const qs = new URLSearchParams({ platform: selectedPlatform, filename: file.name })
              const uploaded = await apiBinary<UploadedAssetResponse>(
                'POST',
                '/admin/api/client-updates/releases/' + encodeURIComponent(cleanVer) + '/assets?' + qs.toString(),
                file,
                'application/octet-stream',
              )
              // Send release notes via JSON body instead of query string so large changelogs never exceed HTTP header limits.
              let notesFailed = false
              if (notesInput.value !== initialNotes && (notesInput.value.trim() !== '' || initialNotes !== '')) {
                try {
                  await api('POST', '/admin/api/client-updates/releases', { version: cleanVer, notes: notesInput.value })
                } catch (_notesSaveFailed) {
                  // Asset upload already succeeded; notify user via warning toast below.
                  notesFailed = true
                }
              }
              toast(
                notesFailed
                  ? tf('已上传 v{ver} ({plat}) 安装包，但保存更新说明失败', { ver: uploaded.version, plat: uploaded.platform })
                  : tf('已上传 v{ver} ({plat}) 安装包', { ver: uploaded.version, plat: uploaded.platform }),
                notesFailed ? 'warn' : '',
              )
              close(true)
              void ctx.refresh()
            })
          },
        })
        return {
          body: [
            callout('info', t('支持直接上传企业自行打包的产物（npm run dist）或从 GitHub Releases 下载的官方安装包。上传后默认为草稿，待所有需要的平台包上传齐全后再点击「设为当前发布版本」。')),
            field(
              t('安装包文件'),
              h('div', { class: 'title-line' },
                button(t('选择安装包'), { iconName: 'upload', onclick: () => { fileInput.click() } }),
                fileLabel,
                fileInput),
              tf('支持 .exe、.dmg、.deb、.AppImage，单文件上限 {max}', { max: formatMb(data.maxBytes) }),
              fileError,
            ),
            h('div', { class: 'field-row' },
              field(t('客户端版本号'), verInput, t('选择标准命名的安装包后会自动识别，也可手动填写'), verError),
              field(t('目标平台'), platformSelect, t('须与安装包格式一致'))),
            markdownNotesField({ label: t('更新说明（可选）'), input: notesInput }),
          ],
          actions: [button(t('取消'), { onclick: () => close() }), uploadBtn],
        }
      },
    })
  }

  const openNotesDialog = (release: ClientReleaseRecord) => {
    const notesInput = h('textarea', { rows: '6', value: release.notes ?? '' })
    return openDialog<boolean>({
      title: tf('编辑 v{ver} 更新说明', { ver: release.version }),
      wide: true,
      isDirty: () => notesInput.value !== (release.notes ?? ''),
      build: (close) => {
        const save = button(t('保存'), {
          kind: 'primary',
          onclick: () => {
            void busy(save, async () => {
              await api('POST', '/admin/api/client-updates/releases', { version: release.version, notes: notesInput.value })
              toast(t('已更新发布说明'))
              close(true)
              void ctx.refresh()
            })
          },
        })
        return {
          body: markdownNotesField({ label: t('更新说明（Markdown）'), input: notesInput, hint: t('展示在员工端更新提示窗口中') }),
          actions: [button(t('取消'), { onclick: () => close() }), save],
        }
      },
    })
  }

  const releasePanels: HTMLElement[] = data.releases.length === 0
    ? [panel({
      title: t('服务端托管客户端版本'),
      description: t('上传自行打包或从 GitHub 下载的安装包，由服务端自动生成 dsmatrix-latest.json 并校验 SHA-256'),
      body: empty({
        iconName: 'upload',
        title: t('暂无托管的客户端版本'),
        text: t('上传各平台客户端安装包后点击发布，企业内网设备即可直接从本服务端安全升级'),
        action: writable ? button(t('上传首个安装包'), { kind: 'primary', iconName: 'upload', onclick: () => { void openUploadDialog() } }) : null,
      }),
    })]
    : [
      panel({
        title: t('服务端托管客户端版本'),
        description: t('上传自行打包或从 GitHub 下载的安装包，按版本管理多平台包并一键发布或回滚'),
        actions: [
          h('a', { class: 'btn small', href: '/v1/client-updates/dsmatrix-latest.json', target: '_blank', rel: 'noreferrer' }, icon('book'), t('查看 dsmatrix-latest.json')),
          ...(writable ? [button(t('上传安装包'), { kind: 'primary small', iconName: 'upload', onclick: () => { void openUploadDialog() } })] : []),
        ],
        body: data.releases.map((release) => {
          const missing = missingFleetPlatforms(data.fleet.byPlatform, release.assets)
          const presentCount = release.assets.filter(asset => asset.filePresent === true).length
          const publishBtn = writable && release.status !== 'published' ? button(t('设为当前发布版本'), {
            kind: 'small',
            disabled: presentCount === 0,
            onclick: (event) => {
              const triggerBtn = event.currentTarget as HTMLButtonElement
              void (async () => {
                const warnings: string[] = []
                if (missing.length > 0) {
                  warnings.push(tf('当前在用设备包含以下尚未上传安装包的平台：{list}。', { list: missing.map(item => item.label + ' (' + String(item.count) + ')').join('、') }))
                }
                if (data.policy.force) {
                  warnings.push(t('当前已开启强制升级，发布后低于该版本的在线客户端将立即弹出强制升级提示。'))
                }
                if (data.policy.mode === 'hosted' && isIntranetHttpFeed && legacyHttpBlockedCount > 0) {
                  warnings.push(tf('当前为内网 HTTP 更新源，{n} 台 v2.0.5 及更早版本客户端无法直接拉取更新，需先手动覆盖升级一次或启用 HTTPS。', { n: legacyHttpBlockedCount }))
                }
                if (!await confirmAction({
                  title: tf('发布客户端 v{ver}？', { ver: release.version }),
                  text: warnings.length > 0
                    ? warnings.join(' ')
                    : t('将把服务端托管更新源 dsmatrix-latest.json 切换为此版本，并通知在线设备同步。'),
                  confirmLabel: t('确认发布'),
                  danger: missing.length > 0,
                })) return
                await busy(triggerBtn, async () => {
                  await api('POST', '/admin/api/client-updates/releases/' + encodeURIComponent(release.version) + '/publish')
                  toast(tf('已发布客户端 v{ver}，在线设备将自动同步', { ver: release.version }))
                  void ctx.refresh()
                })
              })()
            },
          }) : null
          const unpublishBtn = writable && release.status === 'published' ? button(t('取消发布'), {
            kind: 'small',
            onclick: (event) => {
              const triggerBtn = event.currentTarget as HTMLButtonElement
              void (async () => {
                if (!await confirmAction({
                  title: tf('取消发布 v{ver}？', { ver: release.version }),
                  text: t('取消发布后，dsmatrix-latest.json 将返回空清单，托管模式下的客户端将停止收到新版本升级提示。已上传的安装包会保留在列表中。'),
                  confirmLabel: t('取消发布'),
                })) return
                await busy(triggerBtn, async () => {
                  await api('POST', '/admin/api/client-updates/unpublish')
                  toast(t('已取消当前发布版本'))
                  void ctx.refresh()
                })
              })()
            },
          }) : null
          const deleteReleaseBtn = writable && release.status !== 'published' ? button(t('删除版本'), {
            kind: 'small danger ghost',
            onclick: (event) => {
              const triggerBtn = event.currentTarget as HTMLButtonElement
              void (async () => {
                if (!await confirmAction({
                  title: tf('删除版本 v{ver}？', { ver: release.version }),
                  text: t('将删除该版本记录及其托管的安装包文件，此操作不可撤销。'),
                  confirmLabel: t('删除'),
                })) return
                await busy(triggerBtn, async () => {
                  await api('DELETE', '/admin/api/client-updates/releases/' + encodeURIComponent(release.version))
                  toast(tf('已删除版本 v{ver}', { ver: release.version }))
                  void ctx.refresh()
                })
              })()
            },
          }) : null

          return h('div', { class: 'subsection' },
            h('div', { class: 'toolbar' },
              h('div', { class: 'title-line' },
                h('strong', { class: 'mono' }, 'v' + release.version),
                releaseStatusBadge(release.status),
                release.publishedAt && h('span', { class: 'faint' }, tf('发布于 {time}', { time: absolute(release.publishedAt) }))),
              h('span', { class: 'spacer' }),
              writable && button(t('继续上传平台包'), { kind: 'small', iconName: 'upload', onclick: () => { void openUploadDialog(release.version, release.notes ?? '') } }),
              writable && button(t('更新说明'), { kind: 'small ghost', iconName: 'edit', onclick: () => { void openNotesDialog(release) } }),
              publishBtn,
              unpublishBtn,
              deleteReleaseBtn),
            missing.length > 0 && callout(
              release.status === 'published' ? 'warn' : 'info',
              tf('以下在用设备平台尚未上传此版本的安装包：{list}', { list: missing.map(item => item.label + ' (' + String(item.count) + ' ' + t('台') + ')').join('、') }),
            ),
            release.notes && release.notes.trim() !== '' && renderMarkdown(release.notes, { className: 'md-content release-notes-box' }),
            table<ClientReleaseAsset>([
              { label: t('平台'), cell: asset => PLATFORM_LABEL.get(asset.platform) ?? asset.platform },
              {
                label: t('文件名'),
                cell: asset => h('div', {},
                  h('div', { class: 'cell-title mono' }, asset.filename),
                  asset.filePresent !== true && h('div', { class: 'cell-sub' }, badge(t('文件缺失'), 'bad'))),
              },
              { label: t('大小'), className: 'num', cell: asset => formatMb(asset.sizeBytes) },
              { label: 'SHA-256', cell: asset => h('div', { class: 'title-line' }, h('code', { class: 'mono', 'data-tooltip': asset.sha256 }, asset.sha256.slice(0, 12) + '…'), copyButton(asset.sha256, { iconOnly: true })) },
              { label: t('上传时间'), cell: asset => timeCell(asset.uploadedAt) },
              {
                label: '',
                className: 'right',
                cell: asset => h('div', { class: 'row-actions' },
                  asset.filePresent === true && h('a', {
                    class: 'btn small ghost',
                    href: '/admin/api/client-updates/releases/' + encodeURIComponent(release.version) + '/assets/' + encodeURIComponent(asset.platform) + '/download',
                    download: asset.filename,
                    onclick: (event: MouseEvent) => {
                      event.preventDefault()
                      const url = '/admin/api/client-updates/releases/' + encodeURIComponent(release.version) + '/assets/' + encodeURIComponent(asset.platform) + '/download'
                      void guardDownload(event.currentTarget as HTMLElement, () => verifiedDownload(url, asset.filename)).catch((error: unknown) => {
                        if (!isApiError(error) || error.status !== 401) toast(errorMessage(error) || t('下载失败'), 'bad')
                      })
                    },
                  }, icon('download'), t('下载')),
                  writable && button(t('删除'), {
                    kind: 'small danger ghost',
                    onclick: (event) => {
                      const btn = event.currentTarget as HTMLButtonElement
                      void (async () => {
                        if (!await confirmAction({
                          title: tf('删除 {file}？', { file: asset.filename }),
                          text: t('删除后该平台设备将无法从本版本下载此安装包。'),
                          confirmLabel: t('删除'),
                        })) return
                        await busy(btn, async () => {
                          await api('DELETE', '/admin/api/client-updates/releases/' + encodeURIComponent(release.version) + '/assets/' + encodeURIComponent(asset.platform))
                          toast(t('已删除安装包'))
                          void ctx.refresh()
                        })
                      })()
                    },
                  })),
              },
            ], release.assets, { emptyState: empty({ iconName: 'upload', title: t('该版本尚未上传安装包') }) }))
        }),
      }),
    ]

  const fleetPanel: HTMLElement | null = data.fleet.total > 0 ? panel({
    title: t('在用设备版本分布'),
    description: tf('共 {n} 台企业模式在用设备', { n: full(data.fleet.total) }),
    actions: [h('a', { class: 'btn small', href: '#/devices' }, t('查看设备列表'))],
    flush: true,
    body: table<FleetVersionBucket>([
      {
        label: t('客户端版本'),
        cell: row => h('div', { class: 'title-line' },
          h('span', { class: 'mono' }, row.version === 'unknown' ? t('未知') : 'v' + row.version),
          published && row.version === published.version && badge(t('已对齐发布版本'), 'ok')),
      },
      { label: t('设备数'), className: 'num', cell: row => full(row.count) },
      { label: t('占比'), cell: row => shareBar(row.count, data.fleet.total, percent(row.count, data.fleet.total)) },
    ], data.fleet.byVersion),
  }) : null

  let artifactView = readQueryParam(ctx.query, 'view') === 'runtime' ? 'runtime' : 'installers'
  const artifactSwitchHost = h('div', { class: 'filters' })
  const artifactBodyHost = h('div')

  const runtimePacksHost = h('div', {}, skeletonList(2))
  let hostedRuntimeMaxBytes: number | null = null
  const refreshRuntimePacks = async (): Promise<void> => {
    try {
      const res = await api<RuntimePacksResponse>('GET', '/admin/api/runtime-packs', undefined, reqOpts)
      if (ctx.signal?.aborted) return
      if (typeof res.maxBytes === 'number' && res.maxBytes > 0) hostedRuntimeMaxBytes = res.maxBytes
      const list = res.packages ?? []
      if (list.length === 0) {
        runtimePacksHost.replaceChildren(empty({
          iconName: 'upload',
          title: t('暂无托管的 Agent 运行时包'),
          text: t('上传官方或企业构建的 Python 运行时 zip 包后，可在各场景包「版本与高级」中直接选用'),
          action: writable ? button(t('上传运行时包 (.zip)'), { kind: 'primary', iconName: 'upload', onclick: () => { runtimeFileInput.click() } }) : null,
        }))
        return
      }
      const runtimeTable = table<RuntimePackRecord>([
        {
          label: t('平台与版本'),
          cell: p => h('div', {},
            h('div', { class: 'cell-title' }, `${p.platform} · ${p.runtimeVersion}`),
            h('div', { class: 'cell-sub' }, `Python ${p.pythonVersion} · ${formatMb(p.sizeBytes)}`)),
        },
        {
          label: t('来源与校验'),
          cell: p => h('div', {},
            badge(p.signed ? t('官方签名') : t('企业自建（需固定哈希）'), p.signed ? 'ok' : 'plain'),
            !p.filePresent && ' ',
            !p.filePresent && badge(t('文件缺失'), 'bad'),
            h('div', { class: 'cell-sub mono', 'data-tooltip': p.sha256 }, p.sha256.slice(0, 12) + '…')),
        },
        {
          label: t('内网下载地址'),
          cell: p => h('div', { class: 'title-line' },
            h('code', { class: 'mono cell-clip', 'data-tooltip': p.downloadUrl }, p.downloadUrl),
            copyButton(p.downloadUrl, { iconOnly: true })),
        },
        {
          label: '',
          className: 'right',
          cell: p => (writable ? button(t('删除'), {
            kind: 'small danger ghost',
            onclick: (event) => {
              void busy(event.currentTarget as HTMLButtonElement, async () => {
                if (!await confirmAction({
                  title: t('确认删除托管运行时包？'),
                  text: tf('将删除版本 {version}（{platform}）的托管运行时包文件。', { version: p.runtimeVersion, platform: p.platform }),
                  confirmLabel: t('删除'),
                })) return
                try {
                  await api('DELETE', '/admin/api/runtime-packs/' + p.sha256)
                  toast(t('已删除托管运行时包'))
                  await refreshRuntimePacks()
                } catch (err) {
                  if (isApiError(err) && err.code === 'runtime_pack_in_use') {
                    const names = (err.profiles ?? []).map(extractProfileName).filter(Boolean).join('、')
                    if (await confirmAction({
                      title: t('确认强制删除正在使用的运行时包？'),
                      text: tf('以下场景包仍引用该哈希：{profiles}。删除后客户端将无法从本服务端下载它。', { profiles: names }),
                      confirmLabel: t('强制删除'),
                    })) {
                      await api('DELETE', '/admin/api/runtime-packs/' + p.sha256 + '?force=1')
                      toast(t('已强制删除托管运行时包'))
                      await refreshRuntimePacks()
                    }
                  } else {
                    toast(errorMessage(err), 'bad')
                  }
                }
              })
            },
          }) : null),
        },
      ], list)
      if (runtimeTable instanceof Node) runtimePacksHost.replaceChildren(runtimeTable)
      else runtimePacksHost.replaceChildren()
    } catch (err) {
      if (isAbortError(err) || ctx.signal?.aborted) return
      runtimePacksHost.replaceChildren(callout('bad', errorMessage(err)))
    }
  }

  const runtimeFileInput = h('input', { type: 'file', accept: '.zip', hidden: true })
  const runtimeUploadBtn = writable ? button(t('上传运行时包 (.zip)'), {
    kind: 'small',
    iconName: 'upload',
    onclick: () => { runtimeFileInput.click() },
  }) : null
  if (writable) {
    runtimeFileInput.addEventListener('change', () => {
      void (async () => {
        const file = runtimeFileInput.files?.[0]
        runtimeFileInput.value = ''
        if (!file) return
        if (hostedRuntimeMaxBytes !== null && file.size > hostedRuntimeMaxBytes) {
          toast(tf('文件体积 ({size}) 超过服务端允许上限 ({max})', {
            size: formatMb(file.size),
            max: formatMb(hostedRuntimeMaxBytes),
          }), 'bad')
          return
        }
        await busy(runtimeUploadBtn, async () => {
          const uploaded = await apiBinary<UploadedRuntimePackResponse>(
            'POST',
            '/admin/api/runtime-packs?filename=' + encodeURIComponent(file.name),
            file,
            'application/zip',
          )
          toast(tf('已上传 {plat} {ver}', { plat: uploaded.platform, ver: uploaded.runtimeVersion }))
          await refreshRuntimePacks()
        })
      })()
    })
  }

  const runtimePanel = panel({
    title: t('服务端托管 Agent 运行时包'),
    description: t('集中托管离线 Python 运行时 zip 包；上传后可在任意场景包的「版本与高级」中直接引用'),
    actions: [runtimeUploadBtn, runtimeFileInput].filter(Boolean),
    body: runtimePacksHost,
  })

  const drawArtifactView = () => {
    artifactSwitchHost.replaceChildren(segmentedControl([
      { id: 'installers', label: t('客户端安装包与升级') },
      { id: 'runtime', label: t('Agent 运行时包') },
    ], artifactView, {
      ariaLabel: t('托管内容切换'),
      onchange: (next) => {
        artifactView = next
        ctx.replaceHash(next === 'runtime' ? '#/updates?view=runtime' : '#/updates')
        drawArtifactView()
        if (next === 'runtime') void refreshRuntimePacks()
      },
    }))
    if (artifactView === 'runtime') {
      artifactBodyHost.replaceChildren(runtimePanel)
    } else {
      artifactBodyHost.replaceChildren(
        panel({
          title: t('客户端升级策略'),
          description: t('统一控制企业设备的更新源与强制升级策略，实现客户端版本跟随服务端同步迭代'),
          body: policyHost,
        }),
        panel({
          title: t('客户端下载门户'),
          description: t('供员工免登录下载当前发布版本的安装包，用于首次冷安装或手动覆盖升级'),
          actions: [portalActionHost],
          body: portalHost,
        }),
        ...releasePanels,
        ...(fleetPanel ? [fleetPanel] : []),
      )
    }
  }
  ensureInstallersView = () => {
    if (artifactView === 'installers') return
    artifactView = 'installers'
    ctx.replaceHash('#/updates')
    drawArtifactView()
  }
  drawArtifactView()
  if (artifactView === 'runtime') void refreshRuntimePacks()

  ctx.render([{ label: t('设备与分发') }], [
    pageHead({ title: t('设备与分发') }),
    deviceNavTabs('updates'),
    artifactSwitchHost,
    artifactBodyHost,
    saveBarHost,
  ].filter(Boolean))
}
