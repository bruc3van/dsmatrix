import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { app, dialog, net, shell } from 'electron'
import parseSemver from 'semver/functions/parse.js'
import { verifyClientUpdateFeed, type PublicKeyRecord } from '@dsmatrix/protocol'
import { writeAtomicFile } from '../atomic-file.ts'
import { readJsonCapped, readTextCapped } from '../enterprise/bounded-fetch.ts'
import {
  DEFAULT_ALLOWED_UPDATE_HOSTS,
  buildMacInstallScript,
  compareVersions,
  fallbackReleaseAssetName,
  isMandatoryUpdate,
  isPlainHttpNonLoopback,
  isValidSha256,
  parseSha256Sums,
  platformFeedKey,
  safeDownloadFileName,
  toDesktopUpdatePresentation,
  validateUpdateUrl,
  type DesktopUpdatePresentation,
  type ManagedUpdatePolicy,
  type UpdaterPhase,
} from './feed.ts'

export {
  DEFAULT_ALLOWED_UPDATE_HOSTS,
  buildMacInstallScript,
  compareVersions,
  fallbackReleaseAssetName,
  isMandatoryUpdate,
  isPlainHttpNonLoopback,
  isValidSha256,
  parseSha256Sums,
  platformFeedKey,
  safeDownloadFileName,
  toDesktopUpdatePresentation,
  validateUpdateUrl,
  type DesktopUpdatePresentation,
  type ManagedUpdatePolicy,
  type UpdaterPhase,
}

const runExec = promisify(execFile)

export interface UpdateInfo {
  currentVersion: string
  availableVersion: string
  notes?: string
  pubDate?: string
  downloadUrl: string
  fallbackDownloadUrl?: string
  sha256?: string
  fileName: string
  verifiedByOrgSignature?: boolean
}

export interface UpdateProgress {
  total: number
  downloaded: number
  percent: number
}

export interface UpdateState {
  phase: UpdaterPhase
  currentVersion: string
  info: UpdateInfo | null
  progress: UpdateProgress | null
  error: string | null
  failure?: 'check' | 'download' | 'install'
  manualInstallReason?: 'linux' | 'mac-permission'
  dismissed: boolean
  mandatory?: boolean
}

export interface PendingInstallRecord {
  readonly targetVersion: string
  readonly fromVersion: string
  readonly installerFile: string
  readonly fileName: string
  readonly startedAt: number
}

export const PENDING_INSTALL_FILENAME = 'pending-install.json'
const PENDING_INSTALL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const base = process.platform === 'win32' ? resolve(parentDir).toLowerCase() : resolve(parentDir)
  const target = process.platform === 'win32' ? resolve(candidatePath).toLowerCase() : resolve(candidatePath)
  const rel = relative(base, target)
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function writePendingInstall(downloadDir: string, record: PendingInstallRecord): void {
  const target = join(downloadDir, PENDING_INSTALL_FILENAME)
  writeAtomicFile(target, JSON.stringify(record, null, 2) + '\n')
}

export function readPendingInstall(downloadDir: string): PendingInstallRecord | undefined {
  const target = join(downloadDir, PENDING_INSTALL_FILENAME)
  if (!existsSync(target)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(target, 'utf8'))
  } catch (_corruptPendingInstall) {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  if (
    typeof rec['targetVersion'] !== 'string' || rec['targetVersion'].trim() === ''
    || parseSemver(rec['targetVersion'].trim().replace(/^v/iu, '')) === null
    || typeof rec['fromVersion'] !== 'string'
    || typeof rec['installerFile'] !== 'string' || rec['installerFile'].trim() === ''
    || typeof rec['fileName'] !== 'string' || rec['fileName'].trim() === ''
    || typeof rec['startedAt'] !== 'number' || !Number.isFinite(rec['startedAt'])
  ) {
    return undefined
  }
  return {
    targetVersion: rec['targetVersion'],
    fromVersion: rec['fromVersion'],
    installerFile: rec['installerFile'],
    fileName: rec['fileName'],
    startedAt: rec['startedAt'],
  }
}

export function clearPendingInstall(downloadDir: string): void {
  const target = join(downloadDir, PENDING_INSTALL_FILENAME)
  try { rmSync(target, { force: true }) } catch (_clearPendingFailed) { /* Best-effort cleanup of pending-install marker. */ }
}

export type PendingInstallEvaluation =
  | { readonly kind: 'none' }
  | { readonly kind: 'cleared'; readonly reason: 'completed' | 'invalid' | 'expired' | 'missing-installer' }
  | { readonly kind: 'stuck'; readonly record: PendingInstallRecord }

export function evaluatePendingInstall(options: {
  readonly downloadDir: string
  readonly currentVersion: string
  readonly now?: number
}): PendingInstallEvaluation {
  const target = join(options.downloadDir, PENDING_INSTALL_FILENAME)
  if (!existsSync(target)) return { kind: 'none' }
  const record = readPendingInstall(options.downloadDir)
  if (record === undefined) {
    clearPendingInstall(options.downloadDir)
    return { kind: 'cleared', reason: 'invalid' }
  }
  const now = options.now ?? Date.now()
  if (compareVersions(options.currentVersion, record.targetVersion) >= 0) {
    clearPendingInstall(options.downloadDir)
    return { kind: 'cleared', reason: 'completed' }
  }
  if (now - record.startedAt > PENDING_INSTALL_MAX_AGE_MS || record.startedAt > now + 24 * 60 * 60 * 1000) {
    clearPendingInstall(options.downloadDir)
    return { kind: 'cleared', reason: 'expired' }
  }
  if (!isPathInsideDir(options.downloadDir, record.installerFile)) {
    clearPendingInstall(options.downloadDir)
    return { kind: 'cleared', reason: 'missing-installer' }
  }
  let validInstallerFile = false
  try {
    const linkStat = lstatSync(record.installerFile)
    if (!linkStat.isSymbolicLink() && linkStat.isFile()) {
      const realDownloadDir = realpathSync(options.downloadDir)
      const realInstaller = realpathSync(record.installerFile)
      validInstallerFile = isPathInsideDir(realDownloadDir, realInstaller)
    }
  } catch {
    validInstallerFile = false
  }
  if (!validInstallerFile) {
    clearPendingInstall(options.downloadDir)
    return { kind: 'cleared', reason: 'missing-installer' }
  }
  return { kind: 'stuck', record }
}

export type MacTargetWritableResult =
  | { readonly ok: true; readonly targetApp: string }
  | { readonly ok: false; readonly reason: 'not-app-bundle' | 'read-only-volume' | 'no-write-permission'; readonly targetApp: string }

export function checkMacTargetWritable(execPath: string = process.execPath): MacTargetWritableResult {
  const targetApp = dirname(dirname(dirname(execPath)))
  if (!targetApp.endsWith('.app')) {
    return { ok: false, reason: 'not-app-bundle', targetApp }
  }
  if (targetApp.startsWith('/Volumes/')) {
    return { ok: false, reason: 'read-only-volume', targetApp }
  }
  try {
    accessSync(dirname(targetApp), constants.W_OK)
    return { ok: true, targetApp }
  } catch (_noWriteAccess) {
    return { ok: false, reason: 'no-write-permission', targetApp }
  }
}

export interface HostUpdateControl {
  updateTasks?: (action: 'inspect' | 'lock' | 'unlock') => Promise<boolean>
  inspectQuit?: () => Promise<{ activeTasks: boolean; scheduledTasks: boolean }>
}

const MIRROR_FEED_URL = 'https://downloads.dsmatrix.app/desktop/dsmatrix-latest.json'
const MIRROR_FEED_TIMEOUT_MS = 8_000
const DEFAULT_FEED_TIMEOUT_MS = 20_000
const DEFAULT_FEED_URL = 'https://github.com/bruc3van/dsmatrix/releases/latest/download/dsmatrix-latest.json'
const DEFAULT_GITHUB_API_URL = 'https://api.github.com/repos/bruc3van/dsmatrix/releases/latest'
const RELEASES_PAGE_URL = 'https://github.com/bruc3van/dsmatrix/releases/latest'
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(filePath), hash)
  return hash.digest('hex')
}

async function defaultFetch(input: string, init?: RequestInit): Promise<Response> {
  if (typeof net?.fetch === 'function') {
    return await net.fetch(input, { credentials: 'omit', ...init })
  }
  return await fetch(input, { credentials: 'omit', ...init })
}

export interface ManagedUpdateTrust {
  serverOrigin: string
  organizationId?: string
  keys: readonly PublicKeyRecord[]
  minRevision?: number
}

export interface ProUpdaterOptions {
  currentVersion: string
  downloadDir: string
  loadPersistence: () => { dismissedVersion?: string; lastCheckedAt?: number }
  savePersistence: (next: { dismissedVersion?: string; lastCheckedAt?: number }) => void
  managedPolicy?: () => ManagedUpdatePolicy | undefined
  managedUpdateTrust?: () => ManagedUpdateTrust | undefined
  hostControl?: () => HostUpdateControl | undefined
  stopRuntimeForUpdate: () => Promise<void>
  recoverRuntimeAfterUpdateFailure?: () => Promise<void>
  quitForUpdate?: () => void
  chinese: () => boolean
  resourcesPath?: string
  onStateChange?: (state: UpdateState, presentation: DesktopUpdatePresentation) => void
  fetchImpl?: typeof fetch
}

interface RedirectValidationOptions {
  allowHttpLoopback: boolean
  allowHttpOrigins?: ReadonlySet<string>
  allowedHosts?: ReadonlySet<string>
  lockOrigin?: string
  forbidHttpsDowngrade: boolean
  maxRedirects?: number
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

function assertLockedUpdateOrigin(candidate: string, lockOrigin: string | undefined): void {
  if (lockOrigin !== undefined && new URL(candidate).origin !== lockOrigin) {
    throw new Error(`intranet update refused cross-origin redirect or URL: ${new URL(candidate).origin}`)
  }
}

function validateRedirectHop(
  currentUrl: string,
  rawLocation: string | null | undefined,
  statusCode: number,
  options: RedirectValidationOptions,
): string {
  if (!rawLocation) {
    throw new Error(`update redirect missing Location header (HTTP ${String(statusCode)})`)
  }
  let nextRaw: string
  try {
    nextRaw = new URL(rawLocation, currentUrl).toString()
  } catch {
    throw new Error(`invalid update redirect URL: ${rawLocation}`)
  }
  if (options.forbidHttpsDowngrade && currentUrl.startsWith('https:') && nextRaw.startsWith('http:')) {
    throw new Error(`update redirect downgraded from HTTPS to HTTP: ${nextRaw}`)
  }
  const nextUrl = validateUpdateUrl(nextRaw, {
    allowHttpLoopback: options.allowHttpLoopback,
    ...(options.allowHttpOrigins !== undefined ? { allowHttpOrigins: options.allowHttpOrigins } : {}),
    ...(options.allowedHosts !== undefined ? { allowedHosts: options.allowedHosts } : {}),
  })
  assertLockedUpdateOrigin(nextUrl, options.lockOrigin)
  return nextUrl
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('update request aborted')
}

type UpdaterMachineState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'checking'; readonly info: UpdateInfo | null; readonly dismissed: boolean; readonly downloadedFile: string | undefined }
  | { readonly phase: 'upToDate' }
  | { readonly phase: 'unsupportedPlatform' }
  | { readonly phase: 'available'; readonly info: UpdateInfo; readonly dismissed: boolean }
  | { readonly phase: 'downloading'; readonly info: UpdateInfo; readonly dismissed: boolean; readonly progress: UpdateProgress }
  | { readonly phase: 'downloaded'; readonly info: UpdateInfo; readonly dismissed: boolean; readonly downloadedFile: string }
  | { readonly phase: 'confirmingInstall'; readonly info: UpdateInfo; readonly dismissed: boolean; readonly downloadedFile: string }
  | { readonly phase: 'installing'; readonly info: UpdateInfo; readonly dismissed: boolean; readonly downloadedFile: string }
  | { readonly phase: 'restartRequired'; readonly info: UpdateInfo; readonly dismissed: boolean; readonly downloadedFile: string; readonly manualInstallReason?: 'linux' | 'mac-permission' }
  | {
    readonly phase: 'error'
    readonly failure: 'check' | 'download' | 'install'
    readonly error: string
    readonly info: UpdateInfo | null
    readonly dismissed: boolean
    readonly downloadedFile: string | undefined
  }

function assertNeverUpdaterState(value: never): never {
  throw new Error(`unexpected updater state: ${JSON.stringify(value)}`)
}

function stateInfo(state: UpdaterMachineState): UpdateInfo | null {
  switch (state.phase) {
    case 'idle':
    case 'upToDate':
    case 'unsupportedPlatform':
      return null
    case 'checking':
    case 'error':
      return state.info
    case 'available':
    case 'downloading':
    case 'downloaded':
    case 'confirmingInstall':
    case 'installing':
    case 'restartRequired':
      return state.info
    default:
      return assertNeverUpdaterState(state)
  }
}

function stateDismissed(state: UpdaterMachineState): boolean {
  switch (state.phase) {
    case 'idle':
    case 'upToDate':
    case 'unsupportedPlatform':
      return false
    case 'checking':
    case 'available':
    case 'downloading':
    case 'downloaded':
    case 'confirmingInstall':
    case 'installing':
    case 'restartRequired':
    case 'error':
      return state.dismissed
    default:
      return assertNeverUpdaterState(state)
  }
}

function stateDownloadedFile(state: UpdaterMachineState): string | undefined {
  switch (state.phase) {
    case 'idle':
    case 'upToDate':
    case 'unsupportedPlatform':
    case 'available':
    case 'downloading':
      return undefined
    case 'checking':
    case 'error':
      return state.downloadedFile
    case 'downloaded':
    case 'confirmingInstall':
    case 'installing':
    case 'restartRequired':
      return state.downloadedFile
    default:
      return assertNeverUpdaterState(state)
  }
}

function isUpdaterBusy(state: UpdaterMachineState): boolean {
  return state.phase === 'downloading' || state.phase === 'confirmingInstall' || state.phase === 'installing'
}

export class ProUpdater {
  private machine: UpdaterMachineState = { phase: 'idle' }
  private transitionEpoch = 0
  private lastVerifiedFeedRevision: number | undefined
  private checkInFlight: Promise<UpdateState> | undefined
  private checkManualRequested = false
  private readonly fetchImpl: typeof fetch
  private readonly useElectronNetRequest: boolean

  constructor(private readonly options: ProUpdaterOptions) {
    this.useElectronNetRequest = options.fetchImpl === undefined && typeof net?.request === 'function'
    this.fetchImpl = options.fetchImpl ?? ((input, init) => defaultFetch(String(input), init))
  }

  getState(): UpdateState {
    const info = stateInfo(this.machine)
    const publicPhase: UpdaterPhase = this.machine.phase === 'confirmingInstall' ? 'downloaded' : this.machine.phase
    return {
      phase: publicPhase,
      currentVersion: this.options.currentVersion,
      info,
      progress: this.machine.phase === 'downloading' ? this.machine.progress : null,
      error: this.machine.phase === 'error' ? this.machine.error : null,
      ...(this.machine.phase === 'error' ? { failure: this.machine.failure } : {}),
      ...(this.machine.phase === 'restartRequired' && this.machine.manualInstallReason !== undefined
        ? { manualInstallReason: this.machine.manualInstallReason }
        : {}),
      dismissed: stateDismissed(this.machine),
      mandatory: isMandatoryUpdate(this.options.managedPolicy?.(), this.options.currentVersion, info?.availableVersion),
    }
  }

  private emit(): void {
    const state = this.getState()
    this.options.onStateChange?.(state, toDesktopUpdatePresentation(state))
  }

  private transition(next: UpdaterMachineState): void {
    this.transitionEpoch += 1
    this.machine = next
    this.emit()
  }

  dismiss(): void {
    if (this.getState().mandatory === true) return
    const info = stateInfo(this.machine)
    if (info === null) return
    const current = this.options.loadPersistence()
    this.options.savePersistence({ ...current, dismissedVersion: info.availableVersion })
    switch (this.machine.phase) {
      case 'idle':
      case 'upToDate':
      case 'unsupportedPlatform':
        return
      case 'checking':
      case 'available':
      case 'downloading':
      case 'downloaded':
      case 'confirmingInstall':
      case 'installing':
      case 'restartRequired':
      case 'error':
        this.machine = { ...this.machine, dismissed: true }
        this.emit()
        return
      default:
        assertNeverUpdaterState(this.machine)
    }
  }

  async checkForUpdates(manual = false): Promise<UpdateState> {
    if (isUpdaterBusy(this.machine)) return this.getState()
    if (this.checkInFlight !== undefined) {
      if (manual) this.checkManualRequested = true
      return this.checkInFlight
    }
    this.checkManualRequested = manual
    const task = this.runCheckForUpdates().finally(() => {
      this.checkInFlight = undefined
    })
    this.checkInFlight = task
    return task
  }

  private async runCheckForUpdates(): Promise<UpdateState> {
    const prevInfo = stateInfo(this.machine)
    const prevDismissed = stateDismissed(this.machine)
    const prevDownloadedFile = this.getDownloadedFile()
    const alreadyDownloadedVersion = this.machine.phase === 'downloaded' && prevDownloadedFile !== undefined
      ? prevInfo?.availableVersion
      : undefined
    this.transition({
      phase: 'checking',
      info: prevInfo,
      dismissed: prevDismissed,
      downloadedFile: prevDownloadedFile,
    })
    const checkEpoch = this.transitionEpoch
    const stillChecking = (): boolean => this.transitionEpoch === checkEpoch && this.machine.phase === 'checking'
    const policy = this.options.managedPolicy?.()
    const trust = this.options.managedUpdateTrust?.()
    const allowHttpOrigins = trust !== undefined ? new Set([trust.serverOrigin]) : undefined
    const isManagedFeed = Boolean(policy?.feedUrl)
    const feedUrl = policy?.feedUrl || DEFAULT_FEED_URL
    const key = platformFeedKey(process.platform, process.arch, this.options.resourcesPath)
    try {
      const validatedFeedUrl = validateUpdateUrl(feedUrl, {
        allowHttpLoopback: isManagedFeed,
        ...(isManagedFeed && allowHttpOrigins !== undefined ? { allowHttpOrigins } : {}),
        ...(isManagedFeed ? {} : { allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS }),
      })
      const { parsed, fromMirror } = isManagedFeed
        ? { parsed: await this.fetchFeed(validatedFeedUrl, 'managed', trust), fromMirror: false }
        : await this.fetchDefaultFeed(validatedFeedUrl, key, policy?.minVersion)
      const persisted = this.options.loadPersistence()
      this.options.savePersistence({ ...persisted, lastCheckedAt: Date.now() })
      if (!stillChecking()) return this.getState()

      if (compareVersions(parsed.version, this.options.currentVersion) <= 0) {
        this.transition({ phase: 'upToDate' })
        return this.getState()
      }

      const platformEntry = parsed.platforms[key]
      if (!platformEntry) {
        this.transition({ phase: 'unsupportedPlatform' })
        return this.getState()
      }

      const validatedDownloadUrl = validateUpdateUrl(platformEntry.url, {
        allowHttpLoopback: isManagedFeed,
        ...(isManagedFeed && allowHttpOrigins !== undefined ? { allowHttpOrigins } : {}),
        ...(isManagedFeed ? {} : { allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS }),
      })
      const downloadUsesIntranetHttp = isPlainHttpNonLoopback(validatedDownloadUrl)
      if (downloadUsesIntranetHttp) {
        const chinese = this.options.chinese()
        if (!parsed.verifiedByOrgSignature) {
          throw new Error(chinese
            ? '内网 HTTP 安装包要求更新清单通过组织签名校验，已拒绝下载。'
            : 'Intranet HTTP installer downloads require an organisation-signed update manifest.')
        }
        if (trust === undefined || new URL(validatedDownloadUrl).origin !== trust.serverOrigin) {
          throw new Error(chinese
            ? '内网 HTTP 安装包地址必须与已登记的企业服务端同源，已拒绝下载。'
            : 'Intranet HTTP installer URL must share the origin of the enrolled management server.')
        }
        if (!isValidSha256(platformEntry.sha256)) {
          throw new Error(chinese
            ? '内网 HTTP 更新清单缺少有效的 SHA-256 校验值，已拒绝下载。'
            : 'Intranet HTTP update manifest is missing a valid SHA-256 checksum.')
        }
      }
      const urlName = decodeURIComponent(new URL(validatedDownloadUrl).pathname.split('/').pop() || '')
      const fileName = safeDownloadFileName(urlName || `dsmatrix-${parsed.version}`)
      const fallbackDownloadUrl = !isManagedFeed && fromMirror
        ? validateUpdateUrl(
            `https://github.com/bruc3van/dsmatrix/releases/download/v${parsed.version}/${encodeURIComponent(fileName)}`,
            { allowHttpLoopback: false, allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS },
          )
        : undefined
      const nextInfo: UpdateInfo = {
        currentVersion: this.options.currentVersion,
        availableVersion: parsed.version,
        notes: parsed.notes,
        pubDate: parsed.pubDate,
        downloadUrl: validatedDownloadUrl,
        ...(fallbackDownloadUrl !== undefined ? { fallbackDownloadUrl } : {}),
        sha256: isValidSha256(platformEntry.sha256) ? platformEntry.sha256.trim().toLowerCase() : undefined,
        fileName,
        ...(parsed.verifiedByOrgSignature ? { verifiedByOrgSignature: true } : {}),
      }
      const mandatory = isMandatoryUpdate(policy, this.options.currentVersion, parsed.version)
      const latestPersisted = this.options.loadPersistence()
      const dismissed = !this.checkManualRequested
        && !mandatory
        && (
          latestPersisted.dismissedVersion === parsed.version
          || (stateDismissed(this.machine) && stateInfo(this.machine)?.availableVersion === parsed.version)
        )
      if (!stillChecking()) return this.getState()
      if (alreadyDownloadedVersion === parsed.version && prevDownloadedFile !== undefined) {
        this.transition({ phase: 'downloaded', info: nextInfo, dismissed, downloadedFile: prevDownloadedFile })
        return this.getState()
      }
      this.transition({ phase: 'available', info: nextInfo, dismissed })
      return this.getState()
    } catch (err) {
      if (!stillChecking()) return this.getState()
      this.transition({
        phase: 'error',
        failure: 'check',
        error: err instanceof Error ? err.message : String(err),
        info: prevInfo,
        dismissed: stateDismissed(this.machine),
        downloadedFile: prevDownloadedFile,
      })
      return this.getState()
    }
  }

  private fetchWithElectronNetRequest(
    initialUrl: string,
    init: RequestInit,
    options: RedirectValidationOptions,
  ): Promise<{ response: Response; finalUrl: string }> {
    const maxRedirects = options.maxRedirects ?? 5
    let currentUrl = validateUpdateUrl(initialUrl, {
      allowHttpLoopback: options.allowHttpLoopback,
      ...(options.allowHttpOrigins !== undefined ? { allowHttpOrigins: options.allowHttpOrigins } : {}),
      ...(options.allowedHosts !== undefined ? { allowedHosts: options.allowedHosts } : {}),
    })
    assertLockedUpdateOrigin(currentUrl, options.lockOrigin)
    if (init.signal?.aborted) {
      return Promise.reject(toAbortError(init.signal))
    }

    return new Promise<{ response: Response; finalUrl: string }>((resolve, reject) => {
      const req = net.request({
        method: init.method ?? 'GET',
        url: currentUrl,
        credentials: 'omit',
        redirect: 'manual',
      })
      if (init.headers !== undefined) {
        const outgoing = new Headers(init.headers)
        outgoing.forEach((value, key) => {
          req.setHeader(key, value)
        })
      }

      let hops = 0
      let headersSettled = false
      let rejectionError: Error | undefined
      let failActiveStream: ((err: Error) => void) | undefined

      const cleanupSignal = (): void => {
        if (init.signal !== undefined && init.signal !== null) {
          init.signal.removeEventListener('abort', onAbort)
        }
      }

      const rejectHeaders = (err: Error): void => {
        if (headersSettled) return
        headersSettled = true
        cleanupSignal()
        reject(err)
      }

      const failRequest = (err: Error): void => {
        if (!headersSettled) {
          rejectHeaders(err)
        } else if (failActiveStream !== undefined) {
          failActiveStream(err)
        }
      }

      const onAbort = (): void => {
        const err = init.signal ? toAbortError(init.signal) : new Error('update request aborted')
        rejectionError ??= err
        failRequest(err)
        req.abort()
      }

      if (init.signal !== undefined && init.signal !== null) {
        init.signal.addEventListener('abort', onAbort, { once: true })
      }

      // Electron ClientRequest requires followRedirect() or abort() synchronously in 'redirect'.
      req.on('redirect', (statusCode, _method, redirectUrl) => {
        hops += 1
        if (hops > maxRedirects) {
          rejectionError = new Error('too many update redirects')
          rejectHeaders(rejectionError)
          req.abort()
          return
        }
        try {
          currentUrl = validateRedirectHop(currentUrl, redirectUrl, statusCode, options)
        } catch (err) {
          rejectionError = err instanceof Error ? err : new Error(String(err))
          rejectHeaders(rejectionError)
          req.abort()
          return
        }
        req.followRedirect()
      })

      req.on('response', (incoming) => {
        if (headersSettled) return
        const responseHeaders = new Headers()
        for (const [key, rawValue] of Object.entries(incoming.headers)) {
          if (Array.isArray(rawValue)) {
            for (const item of rawValue) responseHeaders.append(key, item)
          } else if (typeof rawValue === 'string') {
            responseHeaders.set(key, rawValue)
          }
        }
        const status = incoming.statusCode ?? 0
        const statusText = incoming.statusMessage ?? ''
        const finalUrl = currentUrl

        if (NULL_BODY_STATUSES.has(status)) {
          headersSettled = true
          cleanupSignal()
          resolve({ response: new Response(null, { status, statusText, headers: responseHeaders }), finalUrl })
          return
        }

        let streamSettled = false
        const pauseIncoming = (): void => {
          const pausable = incoming as unknown as { pause?: () => void }
          if (typeof pausable.pause === 'function') pausable.pause()
        }
        const resumeIncoming = (): void => {
          const resumable = incoming as unknown as { resume?: () => void }
          if (typeof resumable.resume === 'function') resumable.resume()
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const failStream = (err: Error): void => {
              if (streamSettled) return
              streamSettled = true
              failActiveStream = undefined
              cleanupSignal()
              controller.error(err)
            }
            failActiveStream = failStream
            incoming.on('data', (chunk: Buffer) => {
              if (streamSettled) return
              controller.enqueue(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk))
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                pauseIncoming()
              }
            })
            incoming.on('end', () => {
              if (streamSettled) return
              streamSettled = true
              failActiveStream = undefined
              cleanupSignal()
              controller.close()
            })
            incoming.on('error', (err: Error) => {
              failStream(rejectionError ?? (err instanceof Error ? err : new Error(String(err))))
            })
            incoming.on('aborted', () => {
              failStream(rejectionError ?? new Error('update response aborted'))
            })
          },
          pull() {
            if (!streamSettled) resumeIncoming()
          },
          cancel() {
            if (streamSettled) return
            streamSettled = true
            failActiveStream = undefined
            cleanupSignal()
            req.abort()
          },
        }, new ByteLengthQueuingStrategy({ highWaterMark: 2 * 1024 * 1024 }))

        try {
          const response = new Response(stream, { status, statusText, headers: responseHeaders })
          headersSettled = true
          resolve({ response, finalUrl })
        } catch (err) {
          streamSettled = true
          failActiveStream = undefined
          rejectHeaders(err instanceof Error ? err : new Error(String(err)))
          req.abort()
        }
      })

      req.on('error', (err: Error) => {
        failRequest(rejectionError ?? (err instanceof Error ? err : new Error(String(err))))
      })

      req.on('abort', () => {
        failRequest(rejectionError ?? new Error('update request aborted'))
      })

      req.end()
    })
  }

  private async fetchWithValidatedRedirects(
    initialUrl: string,
    init: RequestInit,
    options: RedirectValidationOptions,
  ): Promise<{ response: Response; finalUrl: string }> {
    if (this.useElectronNetRequest) {
      return await this.fetchWithElectronNetRequest(initialUrl, init, options)
    }
    const maxRedirects = options.maxRedirects ?? 5
    let currentUrl = validateUpdateUrl(initialUrl, {
      allowHttpLoopback: options.allowHttpLoopback,
      ...(options.allowHttpOrigins !== undefined ? { allowHttpOrigins: options.allowHttpOrigins } : {}),
      ...(options.allowedHosts !== undefined ? { allowedHosts: options.allowedHosts } : {}),
    })
    assertLockedUpdateOrigin(currentUrl, options.lockOrigin)
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const response = await this.fetchImpl(currentUrl, { ...init, redirect: 'manual' })
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined)
        if (hop === maxRedirects) {
          throw new Error('too many update redirects')
        }
        currentUrl = validateRedirectHop(currentUrl, response.headers.get('location'), response.status, options)
        continue
      }
      return { response, finalUrl: currentUrl }
    }
    throw new Error('too many update redirects')
  }

  private async fetchDefaultFeed(
    validatedGithubFeedUrl: string,
    platformKey: string,
    minVersion?: string,
  ): Promise<{
    parsed: Awaited<ReturnType<ProUpdater['fetchFeed']>>
    fromMirror: boolean
  }> {
    let mirrorParsed: Awaited<ReturnType<ProUpdater['fetchFeed']>>
    try {
      mirrorParsed = await this.fetchFeed(MIRROR_FEED_URL, 'mirror')
    } catch {
      return {
        parsed: await this.fetchFeed(validatedGithubFeedUrl, 'github'),
        fromMirror: false,
      }
    }
    const mirrorEntry = mirrorParsed.platforms[platformKey]
    const mirrorSemver = parseSemver(mirrorParsed.version.replace(/^v/iu, ''))
    const minSemver = minVersion !== undefined ? parseSemver(minVersion.replace(/^v/iu, '')) : null
    const mirrorMeetsMinVersion = minVersion === undefined || (mirrorSemver !== null && minSemver !== null && compareVersions(mirrorParsed.version, minVersion) >= 0)
    const mirrorHasUsableUpdate =
      mirrorSemver !== null
      && compareVersions(mirrorParsed.version, this.options.currentVersion) > 0
      && mirrorMeetsMinVersion
      && mirrorEntry !== undefined
      && isValidSha256(mirrorEntry.sha256)
    if (mirrorHasUsableUpdate) {
      return { parsed: mirrorParsed, fromMirror: true }
    }
    const ghParsed = await this.fetchFeed(validatedGithubFeedUrl, 'github').catch(() => undefined)
    const ghEntry = ghParsed?.platforms[platformKey]
    const ghSemver = ghParsed !== undefined ? parseSemver(ghParsed.version.replace(/^v/iu, '')) : null
    if (
      ghParsed !== undefined
      && ghSemver !== null
      && (mirrorSemver === null
        || compareVersions(ghParsed.version, mirrorParsed.version) > 0
        || (mirrorEntry === undefined && ghEntry !== undefined)
        || (compareVersions(ghParsed.version, mirrorParsed.version) === 0
          && !isValidSha256(mirrorEntry?.sha256)
          && isValidSha256(ghEntry?.sha256)))
    ) {
      return { parsed: ghParsed, fromMirror: false }
    }
    return { parsed: mirrorParsed, fromMirror: true }
  }

  private async fetchFeed(
    feedUrl: string,
    source: 'managed' | 'mirror' | 'github',
    trust?: ManagedUpdateTrust,
  ): Promise<{
    version: string
    notes?: string
    pubDate?: string
    platforms: Record<string, { url: string; sha256?: string }>
    verifiedByOrgSignature: boolean
  }> {
    const headers = {
      'user-agent': `dsmatrix/${this.options.currentVersion}`,
      accept: 'application/json',
    }
    const isManaged = source === 'managed'
    const feedTimeoutMs = source === 'mirror' ? MIRROR_FEED_TIMEOUT_MS : DEFAULT_FEED_TIMEOUT_MS
    const policyUsesIntranetHttp = isPlainHttpNonLoopback(feedUrl)
    if (policyUsesIntranetHttp && (trust === undefined || new URL(feedUrl).origin !== trust.serverOrigin)) {
      const chinese = this.options.chinese()
      throw new Error(chinese
        ? '明文 HTTP 更新源仅支持已登记的同源企业管理服务端。'
        : 'Plain HTTP update feeds are only allowed from the enrolled management server origin.')
    }
    const allowHttpOrigins = trust !== undefined ? new Set([trust.serverOrigin]) : undefined
    const { response: res, finalUrl } = await this.fetchWithValidatedRedirects(
      feedUrl,
      { headers, signal: AbortSignal.timeout(feedTimeoutMs) },
      {
        allowHttpLoopback: isManaged,
        ...(isManaged && allowHttpOrigins !== undefined ? { allowHttpOrigins } : {}),
        ...(isManaged ? {} : { allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS }),
        ...(policyUsesIntranetHttp && trust !== undefined ? { lockOrigin: trust.serverOrigin } : {}),
        forbidHttpsDowngrade: true,
      },
    )
    if (res.ok) {
      const rawBody = await readJsonCapped(res, 2 * 1024 * 1024, 'update feed') as unknown
      if (rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
        const body = rawBody as { version?: string; notes?: string; pubDate?: string; platforms?: Record<string, { url?: string; sha256?: string }>; signature?: unknown }
        const feedOrigin = new URL(finalUrl).origin
        const feedUsesIntranetHttp = isPlainHttpNonLoopback(finalUrl)
        const sameAsOrgServer = trust !== undefined && feedOrigin === trust.serverOrigin
        const assertSignedFeedBinding = (
          verified: {
            server?: string
            organizationId?: string
            revision?: number
          },
          requireIntranetBindings = false,
        ): void => {
          if (trust === undefined) return
          const chinese = this.options.chinese()
          if (requireIntranetBindings) {
            if ((trust.minRevision !== undefined || this.lastVerifiedFeedRevision !== undefined) && verified.revision === undefined) {
              throw new Error(chinese
                ? '内网 HTTP 企业更新清单缺少 revision 字段，已拒绝应用。'
                : 'Intranet HTTP enterprise update feed is missing required revision field.')
            }
            if (trust.organizationId !== undefined && sameAsOrgServer) {
              if (verified.server === undefined) {
                throw new Error(chinese
                  ? '内网 HTTP 企业更新清单缺少服务端地址绑定字段，已拒绝应用。'
                  : 'Intranet HTTP enterprise update feed is missing required server binding.')
              }
              if (verified.organizationId === undefined) {
                throw new Error(chinese
                  ? '内网 HTTP 企业更新清单缺少组织 ID 绑定字段，已拒绝应用。'
                  : 'Intranet HTTP enterprise update feed is missing required organizationId binding.')
              }
            }
          }
          if (verified.server !== undefined && verified.server !== trust.serverOrigin) {
            throw new Error(chinese
              ? '企业更新清单的服务端地址与已登记组织不匹配，已拒绝应用。'
              : 'Enterprise update feed server origin does not match the enrolled server.')
          }
          if (verified.organizationId !== undefined && trust.organizationId !== undefined && verified.organizationId !== trust.organizationId) {
            throw new Error(chinese
              ? '企业更新清单的组织 ID 与已登记组织不匹配，已拒绝应用。'
              : 'Enterprise update feed organization ID does not match the enrolled organization.')
          }
          if (verified.revision !== undefined) {
            const revisionScopeKey = `${trust.organizationId ?? ''}|${trust.serverOrigin}`
            const revisionFile = join(this.options.downloadDir, 'feed-revision.json')
            let rawRev: string | undefined
            try {
              rawRev = readFileSync(revisionFile, 'utf8')
            } catch (_missingRevFile) {
              // First check or unreadable cache falls back to in-memory and desired-state floor.
            }
            let parsedRev: { scope?: unknown; revision?: unknown } | undefined
            if (rawRev !== undefined) {
              try {
                parsedRev = JSON.parse(rawRev) as { scope?: unknown; revision?: unknown }
              } catch (_badRevJson) {
                // Corrupt cache falls back to in-memory and desired-state floor.
              }
            }
            const persistedRevision = parsedRev?.scope === revisionScopeKey
              && typeof parsedRev.revision === 'number'
              && Number.isSafeInteger(parsedRev.revision)
              && parsedRev.revision >= 0
              ? parsedRev.revision
              : 0
            const minRev = Math.max(trust.minRevision ?? 0, this.lastVerifiedFeedRevision ?? 0, persistedRevision)
            if (verified.revision < minRev) {
              throw new Error(chinese
                ? `检测到旧版本更新清单重放（revision ${String(verified.revision)} < ${String(minRev)}），已拒绝应用。`
                : `Rejected replayed enterprise update feed (revision ${String(verified.revision)} < ${String(minRev)}).`)
            }
            this.lastVerifiedFeedRevision = verified.revision
            if (verified.revision > persistedRevision) {
              try {
                writeAtomicFile(revisionFile, JSON.stringify({ scope: revisionScopeKey, revision: verified.revision }))
              } catch (_persistRevErr) {
                // In-memory floor remains active if download directory is transiently unwritable.
              }
            }
          }
        }
        const isIntranetHttp = policyUsesIntranetHttp || feedUsesIntranetHttp
        if (isIntranetHttp || sameAsOrgServer) {
          const chinese = this.options.chinese()
          if (trust === undefined || !sameAsOrgServer) {
            throw new Error(chinese
              ? '明文 HTTP 更新源仅支持已登记的同源企业管理服务端。'
              : 'Plain HTTP update feeds are only allowed from the enrolled management server origin.')
          }
          const check = verifyClientUpdateFeed(rawBody, trust.keys)
          if (!check.ok) {
            throw new Error(chinese
              ? (isIntranetHttp
                  ? `企业更新清单签名校验失败（${check.path}: ${check.reason}），请升级服务端或改用 HTTPS。`
                  : `企业更新清单签名校验失败（${check.path}: ${check.reason}）。`)
              : `Enterprise update feed signature verification failed (${check.path}: ${check.reason}).`)
          }
          const verified = check.value
          assertSignedFeedBinding(verified, isIntranetHttp)
          const normalizedVersion = verified.version.replace(/^v/iu, '')
          if (parseSemver(normalizedVersion) === null) {
            throw new Error(`invalid semver version in enterprise update feed: ${verified.version}`)
          }
          return {
            version: normalizedVersion,
            notes: verified.notes,
            pubDate: verified.pubDate,
            platforms: verified.platforms,
            verifiedByOrgSignature: true,
          }
        }
        if (typeof body.version === 'string' && body.platforms) {
          const normalizedVersion = body.version.replace(/^v/iu, '')
          if (parseSemver(normalizedVersion) === null) {
            throw new Error(`invalid semver version in update feed: ${body.version}`)
          }
          const platforms: Record<string, { url: string; sha256?: string }> = {}
          for (const [k, v] of Object.entries(body.platforms)) {
            if (v && typeof v.url === 'string') platforms[k] = { url: v.url, sha256: v.sha256 }
          }
          return {
            version: normalizedVersion,
            notes: typeof body.notes === 'string' ? body.notes.slice(0, 65_536) : undefined,
            pubDate: body.pubDate,
            platforms,
            verifiedByOrgSignature: false,
          }
        }
      }
    } else {
      await res.body?.cancel().catch(() => undefined)
    }
    if (source !== 'github') {
      throw new Error(`update feed HTTP ${String(res.status)}`)
    }
    const { response: ghRes } = await this.fetchWithValidatedRedirects(
      DEFAULT_GITHUB_API_URL,
      { headers, signal: AbortSignal.timeout(20_000) },
      {
        allowHttpLoopback: false,
        allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS,
        forbidHttpsDowngrade: true,
      },
    )
    if (!ghRes.ok) {
      await ghRes.body?.cancel().catch(() => undefined)
      throw new Error(`GitHub Releases API HTTP ${String(ghRes.status)}`)
    }
    const gh = await readJsonCapped<{
      tag_name?: string
      body?: string
      published_at?: string
      assets?: Array<{ name?: string; browser_download_url?: string }>
    }>(ghRes, 2 * 1024 * 1024, 'GitHub Releases API')
    const version = (gh.tag_name ?? '').replace(/^v/iu, '')
    if (!version) throw new Error('missing tag_name in GitHub release')
    const key = platformFeedKey(process.platform, process.arch, this.options.resourcesPath)
    const assetName = fallbackReleaseAssetName(version, process.platform, process.arch, this.options.resourcesPath)
    const asset = (gh.assets ?? []).find((item) => item.name === assetName)
    if (!asset?.browser_download_url) {
      return { version, notes: typeof gh.body === 'string' ? gh.body.slice(0, 65_536) : undefined, pubDate: gh.published_at, platforms: {}, verifiedByOrgSignature: false }
    }
    let sha256: string | undefined
    const sumsAsset = (gh.assets ?? []).find((item) => item.name === 'SHA256SUMS.txt')
    if (sumsAsset?.browser_download_url) {
      try {
        const { response: sumsRes } = await this.fetchWithValidatedRedirects(
          sumsAsset.browser_download_url,
          {
            headers: { 'user-agent': headers['user-agent'] },
            signal: AbortSignal.timeout(20_000),
          },
          {
            allowHttpLoopback: false,
            allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS,
            forbidHttpsDowngrade: true,
          },
        )
        if (sumsRes.ok) {
          sha256 = parseSha256Sums(await readTextCapped(sumsRes, 512 * 1024, 'SHA256SUMS.txt'), assetName)
        } else {
          await sumsRes.body?.cancel().catch(() => undefined)
        }
      } catch {
        // Leave sha256 undefined; downloadAndInstall will refuse unsigned/unverified execution.
      }
    }
    return {
      version,
      notes: typeof gh.body === 'string' ? gh.body.slice(0, 65_536) : undefined,
      pubDate: gh.published_at,
      platforms: { [key]: { url: asset.browser_download_url, ...(sha256 ? { sha256 } : {}) } },
      verifiedByOrgSignature: false,
    }
  }

  async downloadInstaller(): Promise<string | undefined> {
    const info = stateInfo(this.machine)
    if (info === null) throw new Error('no update available')
    if (isUpdaterBusy(this.machine)) return undefined
    const dismissed = stateDismissed(this.machine)

    const policy = this.options.managedPolicy?.()
    const trust = this.options.managedUpdateTrust?.()
    const allowHttpOrigins = trust !== undefined ? new Set([trust.serverOrigin]) : undefined
    const isManagedFeed = Boolean(policy?.feedUrl)
    const chinese = this.options.chinese()
    const failDownload = (msg: string): never => {
      this.transition({ phase: 'error', failure: 'download', error: msg, info, dismissed, downloadedFile: undefined })
      throw new Error(msg)
    }
    if (!isValidSha256(info.sha256)) {
      return failDownload(chinese
        ? '更新清单缺少有效的 SHA-256 校验值，已拒绝自动下载安装。请前往发布页手动核验后安装。'
        : 'Update metadata is missing a valid SHA-256 checksum; refusing automatic installation. Verify and download manually from the Releases page.')
    }
    const expectedSha = info.sha256.trim().toLowerCase()
    const policyUsesIntranetHttp = policy?.feedUrl !== undefined && isPlainHttpNonLoopback(policy.feedUrl)
    if (policyUsesIntranetHttp && (info.verifiedByOrgSignature !== true || trust === undefined)) {
      failDownload(chinese
        ? '内网 HTTP 更新策略下的安装包未通过组织签名校验，已拒绝下载。'
        : 'Installer under intranet HTTP update policy failed organisation signature verification.')
    }
    const downloadUrl = validateUpdateUrl(info.downloadUrl, {
      allowHttpLoopback: isManagedFeed,
      ...(isManagedFeed && allowHttpOrigins !== undefined ? { allowHttpOrigins } : {}),
      ...(isManagedFeed ? {} : { allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS }),
    })
    if (isPlainHttpNonLoopback(downloadUrl)) {
      if (info.verifiedByOrgSignature !== true || trust === undefined || new URL(downloadUrl).origin !== trust.serverOrigin) {
        failDownload(chinese
          ? '内网 HTTP 安装包未通过组织签名与同源校验，已拒绝下载。'
          : 'Intranet HTTP installer download failed organisation signature or origin verification.')
      }
    }

    mkdirSync(this.options.downloadDir, { recursive: true })
    const destination = join(this.options.downloadDir, info.fileName)
    this.transition({
      phase: 'downloading',
      info,
      dismissed,
      progress: { total: 0, downloaded: 0, percent: 0 },
    })

    try {
      if (existsSync(destination)) {
        const existingHash = await sha256File(destination)
        if (existingHash === expectedSha) {
          this.transition({ phase: 'downloaded', info, dismissed: stateDismissed(this.machine), downloadedFile: destination })
          return destination
        }
      }

      const lockDownloadOrigin = (policyUsesIntranetHttp || isPlainHttpNonLoopback(downloadUrl)) && trust !== undefined
        ? trust.serverOrigin
        : undefined
      const redirectOptions: RedirectValidationOptions = {
        allowHttpLoopback: isManagedFeed,
        ...(isManagedFeed && allowHttpOrigins !== undefined ? { allowHttpOrigins } : {}),
        ...(isManagedFeed ? {} : { allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS }),
        ...(lockDownloadOrigin !== undefined ? { lockOrigin: lockDownloadOrigin } : {}),
        forbidHttpsDowngrade: true,
      }
      const fallbackUrl = !isManagedFeed && info.fallbackDownloadUrl !== undefined
        ? validateUpdateUrl(info.fallbackDownloadUrl, {
            allowHttpLoopback: false,
            allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS,
          })
        : undefined
      try {
        await this.downloadToFile(downloadUrl, destination, expectedSha, redirectOptions, trust)
      } catch (primaryErr) {
        if (fallbackUrl === undefined || fallbackUrl === downloadUrl) throw primaryErr
        await this.downloadToFile(
          fallbackUrl,
          destination,
          expectedSha,
          {
            allowHttpLoopback: false,
            allowedHosts: DEFAULT_ALLOWED_UPDATE_HOSTS,
            forbidHttpsDowngrade: true,
          },
          undefined,
        )
      }
      this.transition({ phase: 'downloaded', info, dismissed: stateDismissed(this.machine), downloadedFile: destination })
      return destination
    } catch (err) {
      this.transition({
        phase: 'error',
        failure: 'download',
        error: err instanceof Error ? err.message : String(err),
        info,
        dismissed: stateDismissed(this.machine),
        downloadedFile: undefined,
      })
      throw err
    }
  }

  private async downloadToFile(
    downloadUrl: string,
    destination: string,
    expectedSha: string,
    redirectOptions: RedirectValidationOptions,
    trust: ManagedUpdateTrust | undefined,
  ): Promise<void> {
    const chinese = this.options.chinese()
    const { response: res, finalUrl: finalDownloadUrl } = await this.fetchWithValidatedRedirects(
      downloadUrl,
      { signal: AbortSignal.timeout(600_000) },
      redirectOptions,
    )
    if (isPlainHttpNonLoopback(finalDownloadUrl) && (trust === undefined || new URL(finalDownloadUrl).origin !== trust.serverOrigin)) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error(chinese
        ? '内网 HTTP 安装包重定向至非同源地址，已拒绝下载。'
        : 'Intranet HTTP installer redirected to a different origin.')
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error(`download failed: HTTP ${String(res.status)}`)
    }
    const total = Number(res.headers.get('content-length') ?? '0')
    const tempFile = `${destination}.${randomUUID().slice(0, 8)}.part`
    let downloaded = 0
    let lastEmittedPercent = -1
    let lastEmittedAt = 0
    const hasher = createHash('sha256')
    const meter = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        downloaded += chunk.length
        if (downloaded > MAX_DOWNLOAD_BYTES) {
          callback(new Error('installer exceeds size limit'))
          return
        }
        hasher.update(chunk)
        const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0
        if (this.machine.phase === 'downloading') {
          this.machine = { ...this.machine, progress: { total, downloaded, percent } }
        }
        const now = Date.now()
        const shouldEmit = total > 0
          ? (percent !== lastEmittedPercent && (percent === 100 || now - lastEmittedAt >= 150))
          : (now - lastEmittedAt >= 250)
        if (shouldEmit) {
          lastEmittedPercent = percent
          lastEmittedAt = now
          this.emit()
        }
        callback(null, chunk)
      },
    })
    const reader = Readable.fromWeb(res.body as never)
    const out = createWriteStream(tempFile, { flags: 'wx', mode: 0o600 })
    try {
      await pipeline(reader, meter, out)
    } catch (pipeError) {
      rmSync(tempFile, { force: true })
      throw pipeError
    }
    const actual = hasher.digest('hex')
    if (actual !== expectedSha) {
      rmSync(tempFile, { force: true })
      throw new Error('installer SHA-256 verification failed')
    }
    try {
      renameSync(tempFile, destination)
    } catch {
      try {
        rmSync(destination, { force: true })
        renameSync(tempFile, destination)
      } catch (renameErr) {
        try {
          rmSync(tempFile, { force: true })
        } catch (_cleanupErr) {
          // Best-effort cleanup of .part file after failed installer rename.
        }
        throw renameErr
      }
    }
  }

  async installDownloaded(): Promise<void> {
    const info = stateInfo(this.machine)
    if (info === null) throw new Error('no update available')
    if (isUpdaterBusy(this.machine)) return
    const cached = this.getDownloadedFile()
    if (cached !== undefined && isValidSha256(info.sha256)) {
      const prevState = this.machine
      const expectedSha = info.sha256.trim().toLowerCase()
      // Enter confirmingInstall before hashing the cached installer so concurrent calls cannot re-enter.
      this.transitionEpoch += 1
      this.machine = { phase: 'confirmingInstall', info, dismissed: stateDismissed(prevState), downloadedFile: cached }
      const actual = await sha256File(cached).catch(() => undefined)
      if (actual === expectedSha) {
        await this.handoffInstall(cached, info)
        return
      }
      this.transitionEpoch += 1
      this.machine = prevState
    }
    await this.downloadAndInstall()
  }

  async downloadAndInstall(): Promise<void> {
    const info = stateInfo(this.machine)
    if (info === null) throw new Error('no update available')
    if (isUpdaterBusy(this.machine)) return
    const destination = await this.downloadInstaller()
    if (destination === undefined) return
    const currentInfo = stateInfo(this.machine) ?? info
    await this.handoffInstall(destination, currentInfo)
  }

  private async handoffInstall(installerFile: string, info: UpdateInfo): Promise<void> {
    const version = info.availableVersion
    const chinese = this.options.chinese()
    if (process.platform === 'linux') {
      shell.showItemInFolder(installerFile)
      this.transition({
        phase: 'restartRequired',
        info,
        dismissed: stateDismissed(this.machine),
        downloadedFile: installerFile,
        manualInstallReason: 'linux',
      })
      return
    }
    if (process.platform === 'darwin') {
      const writableCheck = checkMacTargetWritable(process.execPath)
      if (!writableCheck.ok && writableCheck.reason === 'no-write-permission') {
        shell.showItemInFolder(installerFile)
        this.transition({
          phase: 'restartRequired',
          info,
          dismissed: stateDismissed(this.machine),
          downloadedFile: installerFile,
          manualInstallReason: 'mac-permission',
        })
        return
      }
    }

    // Lock against concurrent check/download/install calls while the user answers the confirmation dialog.
    this.transitionEpoch += 1
    this.machine = { phase: 'confirmingInstall', info, dismissed: stateDismissed(this.machine), downloadedFile: installerFile }
    let lockAttempted = false
    let stopAttempted = false
    let macStaged: { readonly stageDir: string; readonly scriptPath: string; readonly targetApp: string } | undefined
    let host: ReturnType<NonNullable<ProUpdaterOptions['hostControl']>> | undefined
    const spawnDetachedAndVerify = async (command: string, args: readonly string[]): Promise<void> => {
      const child = spawn(command, args, { detached: true, stdio: 'ignore' })
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        const cleanup = (): void => {
          child.off('spawn', onSpawn)
          child.off('error', onError)
        }
        const onSpawn = (): void => { cleanup(); resolveSpawn() }
        const onError = (err: Error): void => { cleanup(); rejectSpawn(err) }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
      child.unref()
    }
    try {
      host = this.options.hostControl?.()
      let activeAtInspect = false
      if (host?.updateTasks) {
        activeAtInspect = await host.updateTasks('inspect')
        if (activeAtInspect) {
          const { response } = await dialog.showMessageBox({
            type: 'warning',
            title: chinese ? '确认安装更新' : 'Confirm Update Installation',
            message: chinese ? '当前仍有进行中的 Agent 任务' : 'Agent tasks are currently running',
            detail: chinese ? '安装更新会终止当前任务并重启客户端。' : 'Installing the update will stop running tasks and restart the app.',
            buttons: [chinese ? '停止任务并安装' : 'Stop Tasks & Install', chinese ? '稍后' : 'Later'],
            defaultId: 1,
            cancelId: 1,
          })
          if (response !== 0) {
            this.transition({ phase: 'downloaded', info, dismissed: stateDismissed(this.machine), downloadedFile: installerFile })
            return
          }
        }
      }

      this.transition({ phase: 'installing', info, dismissed: stateDismissed(this.machine), downloadedFile: installerFile })
      if (process.platform === 'darwin') {
        macStaged = await this.stageMacDmg(installerFile, version, chinese)
      }
      if (host?.updateTasks) {
        lockAttempted = true
        const activeAtLock = await host.updateTasks('lock')
        if (activeAtLock && !activeAtInspect) {
          await host.updateTasks('unlock').catch(() => false)
          lockAttempted = false
          const { response } = await dialog.showMessageBox({
            type: 'warning',
            title: chinese ? '确认安装更新' : 'Confirm Update Installation',
            message: chinese ? '有新任务开始运行' : 'New tasks have started',
            detail: chinese
              ? '准备安装期间检测到新启动的 Agent 任务。安装更新会终止当前任务并重启客户端。'
              : 'New Agent tasks started while preparing the update. Installing will stop running tasks and restart the app.',
            buttons: [chinese ? '停止任务并安装' : 'Stop Tasks & Install', chinese ? '稍后' : 'Later'],
            defaultId: 1,
            cancelId: 1,
          })
          if (response !== 0) {
            if (macStaged !== undefined) {
              try { rmSync(macStaged.stageDir, { recursive: true, force: true }) } catch { /* noop */ }
              macStaged = undefined
            }
            this.transition({ phase: 'downloaded', info, dismissed: stateDismissed(this.machine), downloadedFile: installerFile })
            return
          }
          lockAttempted = true
          await host.updateTasks('lock')
        }
      }
      if (process.platform === 'win32') {
        if (!installerFile.toLowerCase().endsWith('.exe')) {
          throw new Error(chinese ? 'Windows 安装包必须为 .exe 文件。' : 'Windows installer must be an .exe file.')
        }
        if (!isValidSha256(info.sha256) || (await sha256File(installerFile)) !== info.sha256.trim().toLowerCase()) {
          throw new Error(chinese ? '安装包 SHA-256 复核失败，已拒绝执行。' : 'Installer SHA-256 re-verification failed; refusing to run.')
        }
      }
      stopAttempted = true
      await this.options.stopRuntimeForUpdate()
      if (process.platform === 'win32') {
        // Re-verify SHA-256 right before spawning to minimize TOCTOU window after runtime shutdown.
        if (!isValidSha256(info.sha256) || (await sha256File(installerFile)) !== info.sha256.trim().toLowerCase()) {
          throw new Error(chinese ? '安装包 SHA-256 复核失败，已拒绝执行。' : 'Installer SHA-256 re-verification failed; refusing to run.')
        }
        writePendingInstall(this.options.downloadDir, {
          targetVersion: version,
          fromVersion: this.options.currentVersion,
          installerFile,
          fileName: info.fileName,
          startedAt: Date.now(),
        })
        try {
          await spawnDetachedAndVerify(installerFile, ['/S', '--updated', '--force-run'])
        } catch (spawnErr) {
          clearPendingInstall(this.options.downloadDir)
          throw spawnErr
        }
        if (this.options.quitForUpdate) this.options.quitForUpdate()
        else app.quit()
        return
      }
      if (process.platform === 'darwin' && macStaged !== undefined) {
        await spawnDetachedAndVerify('/bin/sh', [macStaged.scriptPath, macStaged.stageDir, macStaged.targetApp, String(process.pid)])
        if (this.options.quitForUpdate) this.options.quitForUpdate()
        else app.quit()
      }
    } catch (err) {
      if (macStaged !== undefined) {
        try { rmSync(macStaged.stageDir, { recursive: true, force: true }) } catch { /* noop */ }
      }
      if (lockAttempted && !stopAttempted) {
        await host?.updateTasks?.('unlock').catch(() => false)
      }
      if (stopAttempted && this.options.recoverRuntimeAfterUpdateFailure !== undefined) {
        try {
          await this.options.recoverRuntimeAfterUpdateFailure()
        } catch (recoverErr) {
          console.error('[updater] recoverRuntimeAfterUpdateFailure failed:', recoverErr)
        }
      }
      this.transition({
        phase: 'error',
        failure: 'install',
        error: err instanceof Error ? err.message : String(err),
        info,
        dismissed: stateDismissed(this.machine),
        downloadedFile: installerFile,
      })
      throw err
    }
  }

  private async stageMacDmg(image: string, version: string, chinese: boolean): Promise<{
    readonly stageDir: string
    readonly scriptPath: string
    readonly targetApp: string
  }> {
    const targetApp = dirname(dirname(dirname(process.execPath)))
    if (!targetApp.endsWith('.app') || targetApp.startsWith('/Volumes/')) {
      throw new Error(chinese ? '请先将应用移至可写的应用程序目录后再更新' : 'Move the app to a writable Applications folder before updating.')
    }
    accessSync(dirname(targetApp), constants.W_OK)
    const stageDir = join(dirname(targetApp), `.dsmatrix-update-${randomUUID().slice(0, 8)}`)
    const mountDir = join(stageDir, 'image')
    mkdirSync(stageDir, { recursive: true, mode: 0o700 })
    let mounted = false
    try {
      await runExec('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mountDir, image], { timeout: 120_000 })
      mounted = true
      const appEntry = readdirSync(mountDir, { withFileTypes: true }).find((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
      if (!appEntry) throw new Error('DMG does not contain an .app bundle')
      const sourceApp = join(mountDir, appEntry.name)
      const readField = async (plist: string, key: string) =>
        (await runExec('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist])).stdout.trim()
      const currentId = await readField(join(targetApp, 'Contents', 'Info.plist'), 'CFBundleIdentifier')
      if (await readField(join(sourceApp, 'Contents', 'Info.plist'), 'CFBundleIdentifier') !== currentId
        || await readField(join(sourceApp, 'Contents', 'Info.plist'), 'CFBundleShortVersionString') !== version) {
        throw new Error('update app identifier or version mismatch')
      }
      const nextApp = join(stageDir, 'next.app')
      await runExec('/usr/bin/ditto', [sourceApp, nextApp], { timeout: 180_000 })
      await runExec('/usr/bin/codesign', ['--verify', '--deep', '--strict', nextApp], { timeout: 60_000 })
      const readCertLeaf = async (bundlePath: string): Promise<{ leaf?: string; adhoc: boolean }> => {
        const res = await runExec('/usr/bin/codesign', ['-d', '-r-', bundlePath], { timeout: 30_000 })
        const out = `${res.stdout}\n${res.stderr}`
        const match = /certificate leaf = H"([0-9a-f]{40})"/iu.exec(out)
        if (match?.[1] !== undefined) return { leaf: match[1].toLowerCase(), adhoc: false }
        return { adhoc: /designated\s*=>\s*cdhash\b/iu.test(out) }
      }
      const currentCert = await readCertLeaf(targetApp).catch(() => undefined)
      if (currentCert === undefined && app.isPackaged) {
        throw new Error('unable to read signing requirement of the running application')
      }
      if (currentCert?.leaf !== undefined) {
        const nextCert = await readCertLeaf(nextApp).catch(() => undefined)
        if (nextCert?.leaf !== currentCert.leaf) {
          throw new Error('update app signing certificate does not match the running application')
        }
      }
      await runExec('/usr/bin/hdiutil', ['detach', mountDir], { timeout: 30_000 })
      mounted = false
      const scriptPath = join(stageDir, 'install.sh')
      const script = buildMacInstallScript()
      writeFileSync(scriptPath, `${script}\n`, { mode: 0o700 })
      chmodSync(scriptPath, 0o700)
      return { stageDir, scriptPath, targetApp }
    } catch (err) {
      if (mounted) {
        await runExec('/usr/bin/hdiutil', ['detach', mountDir], { timeout: 30_000 }).catch(() => undefined)
        mounted = false
      }
      try { rmSync(stageDir, { recursive: true, force: true }) } catch { /* noop */ }
      throw err
    }
  }

  openReleasesPage(): void {
    void shell.openExternal(RELEASES_PAGE_URL)
  }

  getDownloadedFile(): string | undefined {
    const file = stateDownloadedFile(this.machine)
    return file !== undefined && statSync(file, { throwIfNoEntry: false }) ? file : undefined
  }
}
