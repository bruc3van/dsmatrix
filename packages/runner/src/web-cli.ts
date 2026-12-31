/**
 * `dsmatrix web` host launcher for both Linux headless-server CLI (`web_cli`)
 * and centralized managed web workspace containers (`web_managed`).
 *
 * - Reconciles `targetProfile: 'web'` via `@dsmatrix/runtime-reconciler`.
 * - Starts the shared parent `startUserControlBridge` so no long-term credentials
 *   or refresh tokens ever enter the `dsh` child environment.
 * - Exports `DSH_PRO_PLUGIN_MANAGER_GUARD`, `DSH_DESKTOP_PLUGIN_POLICY`,
 *   `DSH_DESKTOP_PLUGIN_POLICY_KEY`, `DSH_PRO_CONTROL_BRIDGE_SOCKET`,
 *   `DSH_PRO_CONTROL_BRIDGE_TOKEN`, and `DSH_TELEMETRY_DISABLED=1`.
 * - Enforces a concrete non-wildcard IP literal for `--host` (matching upstream
 *   `WebServer`'s `isIP(host) !== 0 && !isWildcardHost(host)` requirement).
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import net, { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join, posix, resolve } from 'node:path'
import {
  CONTROL_BRIDGE_SOCKET_ENV,
  CONTROL_BRIDGE_TOKEN_ENV,
  type CompanyPluginItem,
  type DesiredState,
  type RunnerLeasedRun,
} from '@dsmatrix/protocol'
import {
  applyDesiredState,
  LOCKED_OVERLAY_FILENAME,
  LOCKED_PATCH_IDS,
  profileDir,
  writeAtomic,
  type BuiltinPluginEntries,
  type PluginCommandRunner,
} from '@dsmatrix/runtime-reconciler'
import { remapLegacyManagedHomePath, resolveFencedManagedHomeDir } from '@dsmatrix/security-policy'
import { executeDeviceLeasedRun } from './device-executor.ts'
import { pruneStaleRunDirectories } from './executor.ts'

export { remapLegacyManagedHomePath }
import { rebaseDesiredStateServerOrigin } from './server-origin-rebase.ts'
import { ensureSkillBundlesInDir } from './skill-cache.ts'
import { startUserControlBridge, type UserControlBridgeHandle } from './user-control-bridge.ts'
import { bootstrapManagedWorkspaceSession, readUserSealedState, UserSessionClient, writeUserSealedState } from './user-session.ts'
import { startAuthenticatedVncBridge, type VncBridgeHandle } from './vnc-bridge.ts'
import {
  createWebPluginCommandRunner,
  createWebPluginOps,
  decorateWebCompanyPlugins,
  killPluginChildTree,
  summarizeEnterprisePolicy,
  type WebCompanyPluginView,
} from './web-plugin-ops.ts'

export { decorateWebCompanyPlugins, summarizeEnterprisePolicy, type WebCompanyPluginView }

export interface RunWebHostOptions {
  session: UserSessionClient
  dataDir: string
  builtinPlugins: BuiltinPluginEntries
  host?: string
  port?: number
  publicUrl?: string
  trustedHosts?: string[]
  webManaged?: boolean
  virtualDesktop?: boolean
  cuaDriverCommand?: string
  cuaDriverMcpEntry?: string
  vncPort?: number
  workspaceId?: string
  ticketSecret?: string
  personalScheduleEnabled?: boolean
  dshBin?: string
  pluginManagerGuardPath?: string
  runPluginCommand?: PluginCommandRunner
  signal?: AbortSignal
  onEntryUrl?: (url: string) => void
  onLog?: (line: string) => void
}

function readRunnerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const PASSTHROUGH_ENV_KEYS = [
  'VIRTUAL_ENV',
  'NODE_PATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'LC_ALL',
  'XDG_RUNTIME_DIR',
] as const

async function stopChildGracefully(child: ChildProcess | undefined, timeoutMs = 4_000): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveStop) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      resolveStop()
    }
    child.once('exit', done)
    child.once('error', done)
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
      done()
    }, timeoutMs)
    killTimer.unref()
    child.kill('SIGTERM')
  })
}

function isConsumedBootstrapError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const rec = err as { httpStatus?: unknown; errorCode?: unknown }
  const status = typeof rec.httpStatus === 'number' ? rec.httpStatus : 0
  const code = typeof rec.errorCode === 'string' ? rec.errorCode : ''
  if (code === 'invalid_bootstrap_token' || code === 'workspace_already_bootstrapped') return true
  if (code === '' && (status === 401 || status === 409)) return true
  return false
}

export async function resolveWebHostSession(params: {
  webManaged: boolean
  userStateFile: string
  masterKey: Buffer
  legacyMasterKey?: Buffer
  workspaceId?: string
  bootstrapToken?: string
  serverUrl?: string
  fetchImpl?: typeof fetch
}): Promise<UserSessionClient> {
  // Prioritize fresh managed bootstrap tokens over stale persisted state (e.g. after device revocation or re-enable),
  // falling back to persisted state if the one-time token was already consumed during a prior container start.
  if (
    params.webManaged
    && params.bootstrapToken !== undefined
    && params.bootstrapToken !== ''
    && params.workspaceId !== undefined
    && params.workspaceId !== ''
  ) {
    const serverUrl = params.serverUrl?.trim() ?? ''
    if (serverUrl === '') {
      throw new Error('DSMATRIX_SERVER_URL is required for --managed bootstrap')
    }
    try {
      const bootstrapped = await bootstrapManagedWorkspaceSession({
        serverUrl,
        workspaceId: params.workspaceId,
        bootstrapToken: params.bootstrapToken,
        stateFile: params.userStateFile,
        masterKey: params.masterKey,
        ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
      })
      return new UserSessionClient({
        state: bootstrapped.state,
        accessToken: bootstrapped.accessToken,
        accessExpiresInSeconds: bootstrapped.accessExpiresInSeconds,
        stateFile: params.userStateFile,
        masterKey: params.masterKey,
        ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
      })
    } catch (bootErr) {
      if (isConsumedBootstrapError(bootErr) && existsSync(params.userStateFile)) {
        const msg = bootErr instanceof Error ? bootErr.message : String(bootErr)
        console.warn(`[dsmatrix:web] managed bootstrap token already consumed or workspace already bound; falling back to persisted user state (${params.userStateFile}): ${msg}`)
      } else {
        throw bootErr
      }
    }
  }
  if (existsSync(params.userStateFile)) {
    let saved
    try {
      saved = readUserSealedState(params.userStateFile, params.masterKey)
    } catch (primaryErr) {
      if (params.legacyMasterKey === undefined || params.legacyMasterKey.equals(params.masterKey)) {
        throw primaryErr
      }
      saved = readUserSealedState(params.userStateFile, params.legacyMasterKey)
      writeUserSealedState(params.userStateFile, saved, params.masterKey)
    }
    return new UserSessionClient({
      state: saved,
      stateFile: params.userStateFile,
      masterKey: params.masterKey,
      ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
    })
  }
  throw new Error(`User sign-in state not found (${params.userStateFile}). Run "dsmatrix login --server <url>" first.`)
}

function isUnixSocketReachable(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const sock = net.connect({ path: socketPath })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolveProbe(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref()
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

async function waitForTcpPort(host: string, port: number, timeoutMs = 5_000, signal?: AbortSignal): Promise<boolean> {
  const aborted = (): boolean => signal?.aborted === true
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !aborted()) {
    const ok = await new Promise<boolean>((resolveProbe) => {
      const sock = net.connect(port, host)
      let settled = false
      const finish = (v: boolean): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        sock.destroy()
        resolveProbe(v)
      }
      const onAbort = (): void => finish(false)
      signal?.addEventListener('abort', onAbort, { once: true })
      sock.once('connect', () => finish(true))
      sock.once('error', () => finish(false))
      sock.setTimeout(300, () => finish(false))
    })
    if (ok) return true
    if (aborted()) return false
    await new Promise<void>((resolveWait) => {
      const onAbort = (): void => { clearTimeout(timer); resolveWait() }
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolveWait() }, 100)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
  return false
}

function isWildcardIp(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  if (normalized === '0.0.0.0' || normalized === '::' || normalized === '::0') return true
  if (normalized.includes(':')) {
    const groups = normalized.split(':')
    if (groups.every((g) => g === '' || /^0+$/u.test(g))) return true
  }
  return false
}

export function resolveConcreteBindHost(requested?: string, preferNonLoopback = false): string {
  if (requested !== undefined && requested.trim() !== '') {
    const trimmed = requested.trim()
    if (isWildcardIp(trimmed) || isIP(trimmed) === 0) {
      throw new Error(`--host must be a concrete non-wildcard IPv4 or IPv6 literal, got: ${trimmed}`)
    }
    return trimmed
  }
  if (preferNonLoopback) {
    const nets = networkInterfaces()
    for (const entries of Object.values(nets)) {
      for (const info of entries ?? []) {
        if (!info.internal && info.family === 'IPv4' && !isWildcardIp(info.address)) {
          return info.address
        }
      }
    }
  }
  return '127.0.0.1'
}

export function buildPluginPolicySnapshot(
  state: DesiredState,
  dshHome: string,
  hmacKeyHex: string,
  extraLockedIds: readonly string[] = [],
): string {
  if (!/^[0-9a-f]{64}$/iu.test(hmacKeyHex)) {
    throw new Error('plugin policy HMAC key must be a 64-character hex string')
  }
  const lockedIds = [...LOCKED_PATCH_IDS]
  if ((state.mcp?.length ?? 0) > 0 && !lockedIds.includes('mcp-manager')) {
    lockedIds.push('mcp-manager')
  }
  for (const extraId of extraLockedIds) {
    if (extraId !== '' && !lockedIds.includes(extraId)) {
      lockedIds.push(extraId)
    }
  }
  const required = (state.plugins?.required ?? [])
    .filter((p) => p.policy === undefined || p.policy === 'exact' || p.policy === 'min')
    .map((p) => p.name)
  const blocked = [...(state.plugins?.blocked ?? [])]
  const canonical = JSON.stringify({
    available: true,
    blocked,
    required,
    lockedIds,
  })
  const hmac = createHmac('sha256', Buffer.from(hmacKeyHex, 'hex')).update(canonical).digest('hex')
  const policyPath = join(dshHome, '.dsmatrix-plugin-policy.json')
  writeFileSync(policyPath, JSON.stringify({ available: true, blocked, required, lockedIds, hmac }, null, 2) + '\n', { mode: 0o600 })
  return policyPath
}

async function ensureSkillBlobs(
  session: UserSessionClient,
  state: DesiredState,
  skillBlobsDir: string,
): Promise<void> {
  await ensureSkillBundlesInDir({
    dir: skillBlobsDir,
    desiredState: state,
    fileMode: 0o600,
    fetchBundle: (digest) => session.fetchSkillBundle(digest),
  })
}

function signCliOneShotTicket(secret: string, tenantId: string, userId: string, workspaceId: string): string {
  const now = Date.now()
  const payload = {
    v: 1,
    tenantId,
    userId,
    workspaceId,
    sessionId: `cli_${randomBytes(16).toString('hex')}`,
    iat: now,
    exp: now + 5 * 60 * 1000,
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

export const MANAGED_WEB_LEGACY_HOME = '/home/dsmatrix'

export interface WebHostDirectories {
  readonly userHomeDir: string | undefined
  readonly documentsDir: string | undefined
  readonly childHome: string
  readonly childCwd: string
}

export function resolveWebHostDirectories(
  dataDir: string,
  webManaged: boolean,
  hostEnv: NodeJS.ProcessEnv = process.env,
): WebHostDirectories {
  const isPosixAbs = dataDir.startsWith('/') && !dataDir.includes('\\')
  const absDataDir = isPosixAbs
    ? (posix.normalize(dataDir).replace(/\/+$/u, '') || '/')
    : resolve(dataDir)
  if (webManaged) {
    const userHomeDir = isPosixAbs ? posix.join(absDataDir, 'home') : join(absDataDir, 'home')
    const documentsDir = isPosixAbs ? posix.join(userHomeDir, 'Documents') : join(userHomeDir, 'Documents')
    return {
      userHomeDir,
      documentsDir,
      childHome: userHomeDir,
      childCwd: userHomeDir,
    }
  }
  const envHome = hostEnv['HOME']?.trim()
  return {
    userHomeDir: undefined,
    documentsDir: undefined,
    childHome: envHome !== undefined && envHome !== '' ? envHome : absDataDir,
    childCwd: absDataDir,
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function migrateLegacyManagedHomeWorkspaces(
  dshHome: string,
  userHomeDir: string,
  legacyHomeDir: string = MANAGED_WEB_LEGACY_HOME,
): { changed: boolean; migratedDirs: string[] } {
  const storePath = join(dshHome, 'storages', 'workspace.json')
  if (!existsSync(storePath)) return { changed: false, migratedDirs: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(storePath, 'utf8'))
  } catch {
    return { changed: false, migratedDirs: [] }
  }
  if (!isPlainRecord(parsed)) return { changed: false, migratedDirs: [] }
  const unit = parsed['unit']
  if (!isPlainRecord(unit) || unit['name'] !== 'workspace') return { changed: false, migratedDirs: [] }
  const version = unit['version']
  if (version !== 2 && version !== 3) return { changed: false, migratedDirs: [] }

  const tables = parsed['tables']
  if (!isPlainRecord(tables)) return { changed: false, migratedDirs: [] }

  let changed = false
  const migratedSet = new Set<string>()

  const workspaces = tables['workspaces']
  if (isPlainRecord(workspaces)) {
    for (const record of Object.values(workspaces)) {
      if (!isPlainRecord(record) || typeof record['path'] !== 'string') continue
      const remapped = resolveFencedManagedHomeDir(record['path'], legacyHomeDir, userHomeDir, { create: true })
      if (remapped === undefined) continue
      record['path'] = remapped
      migratedSet.add(remapped)
      changed = true
    }
  }

  if (version === 3) {
    const environments = tables['environments']
    if (isPlainRecord(environments)) {
      for (const env of Object.values(environments)) {
        if (!isPlainRecord(env) || !Array.isArray(env['resources'])) continue
        const deduped: unknown[] = []
        const seenKeys = new Set<string>()
        let envChanged = false
        for (const resource of env['resources']) {
          if (!isPlainRecord(resource) || resource['kind'] !== 'dir' || typeof resource['path'] !== 'string') {
            deduped.push(resource)
            continue
          }
          const remapped = resolveFencedManagedHomeDir(resource['path'], legacyHomeDir, userHomeDir, { create: true })
          const effectivePath = remapped ?? resource['path']
          if (remapped !== undefined) {
            resource['path'] = remapped
            migratedSet.add(remapped)
            envChanged = true
          }
          const key = `dir:${effectivePath}`
          if (seenKeys.has(key)) {
            envChanged = true
            continue
          }
          seenKeys.add(key)
          deduped.push(resource)
        }
        if (envChanged) {
          env['resources'] = deduped
          changed = true
        }
      }
    }
  }

  if (!changed) return { changed: false, migratedDirs: [] }

  writeAtomic(storePath, JSON.stringify(parsed, null, 2) + '\n')
  return { changed: true, migratedDirs: [...migratedSet] }
}

export async function runWebHost(options: RunWebHostOptions): Promise<{ exitCode: number | null; bridge: UserControlBridgeHandle }> {
  const webManaged = options.webManaged === true
  const bindHost = resolveConcreteBindHost(options.host, webManaged)
  const port = options.port ?? 3080
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port must be an integer between 0 and 65535, got: ${String(port)}`)
  }
  const dshHome = join(options.dataDir, 'dsh-home')
  const clientHome = join(options.dataDir, 'client-home')
  const skillBlobsDir = join(options.dataDir, 'skill-blobs')
  const deviceRunRoot = join(options.dataDir, 'device-runs')
  const deviceWorkDir = join(options.dataDir, 'remote-work')
  const hostDirs = resolveWebHostDirectories(options.dataDir, webManaged)
  mkdirSync(dshHome, { recursive: true, mode: 0o700 })
  mkdirSync(clientHome, { recursive: true, mode: 0o700 })
  // Sweep crash-orphaned device run directories and stale VNC password files from previous container runs.
  pruneStaleRunDirectories(deviceRunRoot)
  let clientEntries: string[] = []
  try {
    clientEntries = readdirSync(clientHome)
  } catch (_readClientErr) {
    // Ignore read errors on freshly initialized clientHome.
  }
  for (const entry of clientEntries) {
    if (entry.startsWith('.vnc-pass-')) {
      rmSync(join(clientHome, entry), { force: true })
    }
  }
  if (hostDirs.userHomeDir !== undefined) {
    mkdirSync(hostDirs.userHomeDir, { recursive: true, mode: 0o700 })
    migrateLegacyManagedHomeWorkspaces(dshHome, hostDirs.userHomeDir)
  }

  const persisted = options.session.currentState()
  const workspaceId = options.workspaceId ?? (webManaged ? persisted.deviceId : 'cli-local')
  const ticketSecret = options.ticketSecret?.trim() || randomBytes(32).toString('hex')
  const policyHmacKey = randomBytes(32).toString('hex')
  const runnerVersion = readRunnerVersion()

  let latestState: DesiredState | undefined
  let lastCheckedAt: number | undefined
  let localReconcileProblems: string[] = []
  let latestProblems: string[] = []
  const dshBin = options.dshBin ?? 'dsh'
  const watchAbort = new AbortController()
  const isWatchAborted = (): boolean => watchAbort.signal.aborted || options.signal?.aborted === true
  const hostAbortSignal = options.signal !== undefined
    ? AbortSignal.any([options.signal, watchAbort.signal])
    : watchAbort.signal
  const pluginCommandRunner = options.runPluginCommand ?? createWebPluginCommandRunner({
    dshBin,
    dshHome,
    dataDir: options.dataDir,
    childHome: hostDirs.childHome,
    passthroughEnvKeys: PASSTHROUGH_ENV_KEYS,
    signal: hostAbortSignal,
    ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
  })
  const refreshLatestProblems = (): void => {
    latestProblems = [...localReconcileProblems, ...webPluginOps.pluginProblems()]
  }
  const webPluginOps = createWebPluginOps({
    dshHome,
    serverUrl: persisted.serverUrl,
    ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
    getState: () => latestState,
    fetchCompanyPlugins: async () => {
      const raw = await options.session.getPlugins() as { plugins?: unknown } | null | undefined
      return Array.isArray(raw?.plugins) ? raw.plugins as CompanyPluginItem[] : []
    },
    runPluginCommand: pluginCommandRunner,
    chinese: () => (process.env['LANG'] ?? '').toLowerCase().startsWith('zh'),
    onProblemsChanged: refreshLatestProblems,
    ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
  })

  const virtualDesktop = options.virtualDesktop === true || process.env['DSMATRIX_VIRTUAL_DESKTOP'] === '1'
  const vncPort = options.vncPort ?? (Number(process.env['DSMATRIX_VNC_PORT'] ?? '6080') || 6080)
  const displayName = process.env['DISPLAY']?.trim() || ':99'
  const cuaDriverCommand = options.cuaDriverCommand ?? '/usr/local/bin/cua-driver'
  const cuaDriverMcpEntry = options.cuaDriverMcpEntry ?? process.env['DSMATRIX_CUA_DRIVER_MCP_ENTRY']?.trim()

  // Start virtual display (Xvfb + fluxbox) before launching dsh in virtual desktop containers.
  let xvfbChild: ChildProcess | undefined
  let fluxboxChild: ChildProcess | undefined
  if (virtualDesktop && process.platform === 'linux') {
    const displayMatch = /^:(\d+)(?:\.\d+)?$/u.exec(displayName)
    if (displayMatch === null || displayMatch[1] === undefined) {
      throw new Error(`Invalid DISPLAY value for virtual desktop: ${displayName}`)
    }
    const displayNum = displayMatch[1]
    const x11Socket = `/tmp/.X11-unix/X${displayNum}`
    const x11Lock = `/tmp/.X${displayNum}-lock`
    let displayAlive = false
    if (existsSync(x11Socket)) {
      displayAlive = await isUnixSocketReachable(x11Socket)
      if (!displayAlive) {
        try { unlinkSync(x11Socket) } catch (_unlinkSockErr) { /* stale socket may already be gone */ }
      }
    }
    if (!displayAlive) {
      if (existsSync(x11Lock)) {
        try { unlinkSync(x11Lock) } catch (_unlinkLockErr) { /* stale lock file may not exist */ }
      }
      const desktopEnv: Record<string, string> = {}
      for (const envKey of ['PATH', 'HOME', 'DISPLAY', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_RUNTIME_DIR']) {
        const val = process.env[envKey]
        if (val !== undefined && val !== '') desktopEnv[envKey] = val
      }
      xvfbChild = spawn('Xvfb', [displayName, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], {
        env: desktopEnv,
        stdio: 'ignore',
      })
      xvfbChild.on('error', () => { xvfbChild = undefined })
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && xvfbChild !== undefined && xvfbChild.exitCode === null) {
        if (existsSync(x11Socket) && await isUnixSocketReachable(x11Socket)) break
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    const fluxboxEnv: Record<string, string> = {}
    for (const envKey of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_RUNTIME_DIR']) {
      const val = process.env[envKey]
      if (val !== undefined && val !== '') fluxboxEnv[envKey] = val
    }
    fluxboxChild = spawn('fluxbox', [], {
      env: { ...fluxboxEnv, HOME: hostDirs.childHome, DISPLAY: displayName },
      stdio: 'ignore',
    })
    fluxboxChild.on('error', () => { fluxboxChild = undefined })
  }

  let vncChild: ChildProcess | undefined
  let vncBridge: VncBridgeHandle | undefined
  let vncPasswordFile: string | undefined
  let vncPassword: string | undefined
  const vncUsedJtis = new Map<string, number>()
  const vncLeases = new Set<symbol>()
  const bridgeVncLeases: symbol[] = []
  let vncLastActivityAt = 0
  let vncIdleTimer: ReturnType<typeof setInterval> | undefined
  let vncOpChain: Promise<unknown> = Promise.resolve()
  const VNC_IDLE_WATCHDOG_MS = 15 * 60_000

  const enqueueVncOp = <T>(work: () => Promise<T>): Promise<T> => {
    const next = vncOpChain.catch(() => undefined).then(() => work())
    vncOpChain = next.catch(() => undefined)
    return next
  }

  const clearVncWatchdog = (): void => {
    if (vncIdleTimer !== undefined) {
      clearInterval(vncIdleTimer)
      vncIdleTimer = undefined
    }
  }

  const stopVncServicesInternal = async (force = false, lease?: symbol): Promise<void> => {
    if (!force) {
      if (lease === undefined) {
        if (vncLeases.size > 0) return
      } else {
        if (!vncLeases.has(lease)) return
        vncLeases.delete(lease)
        if (vncLeases.size > 0) return
      }
    } else {
      vncLeases.clear()
    }
    clearVncWatchdog()
    const bridgeToClose = vncBridge
    vncBridge = undefined
    const childToStop = vncChild
    vncChild = undefined
    const pwFile = vncPasswordFile
    vncPasswordFile = undefined
    vncPassword = undefined
    if (bridgeToClose !== undefined) await bridgeToClose.close().catch(() => undefined)
    await stopChildGracefully(childToStop)
    if (pwFile !== undefined) rmSync(pwFile, { force: true })
  }

  const stopVncServices = (force = false, lease?: symbol): Promise<void> =>
    enqueueVncOp(() => stopVncServicesInternal(force, lease))

  const startVncServices = (): Promise<symbol | undefined> => enqueueVncOp(async (): Promise<symbol | undefined> => {
    if (!virtualDesktop) return undefined
    vncLastActivityAt = Date.now()
    if (vncChild !== undefined && vncChild.exitCode === null && vncBridge !== undefined) {
      const lease = Symbol('vnc-lease')
      vncLeases.add(lease)
      return lease
    }
    // Tear down any half-alive bridge, exited child, or orphaned password file before rebuilding.
    if (vncBridge !== undefined || vncChild !== undefined || vncPasswordFile !== undefined) {
      await stopVncServicesInternal(true)
    }
    const lease = Symbol('vnc-lease')
    vncPassword = randomBytes(6).toString('base64url').slice(0, 8)
    vncPasswordFile = join(clientHome, `.vnc-pass-${randomBytes(6).toString('hex')}`)
    try {
      writeFileSync(vncPasswordFile, `${vncPassword}\n`, { mode: 0o600 })
      chmodSync(vncPasswordFile, 0o600)
      const vncEnv: Record<string, string> = {}
      for (const envKey of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_RUNTIME_DIR']) {
        const val = process.env[envKey]
        if (val !== undefined && val !== '') vncEnv[envKey] = val
      }
      vncChild = spawn('x11vnc', [
        '-display', displayName,
        '-localhost',
        '-passwdfile', vncPasswordFile,
        '-noshared',
        '-forever',
        '-rfbport', '5900',
      ], {
        env: { ...vncEnv, DISPLAY: displayName },
        stdio: 'ignore',
      })
      vncChild.on('error', () => { vncChild = undefined })
      const rfbReady = await waitForTcpPort('127.0.0.1', 5900, 5_000)
      if (!rfbReady) {
        await stopVncServicesInternal(true)
        return undefined
      }
      vncBridge = await startAuthenticatedVncBridge({
        bindHost,
        port: vncPort,
        ticketSecret,
        expectedTenantId: persisted.organization.id,
        expectedWorkspaceId: workspaceId,
        vncHost: '127.0.0.1',
        vncPort: 5900,
        getVncPassword: () => vncPassword,
        usedJtis: vncUsedJtis,
      })
      vncLeases.add(lease)
      clearVncWatchdog()
      vncIdleTimer = setInterval(() => {
        if (vncBridge === undefined) {
          clearVncWatchdog()
          return
        }
        if (vncBridge.activeConnectionCount() > 0) {
          vncLastActivityAt = Date.now()
          return
        }
        if (Date.now() - vncLastActivityAt >= VNC_IDLE_WATCHDOG_MS) {
          void stopVncServices(true)
        }
      }, 60_000)
      vncIdleTimer.unref()
      return lease
    } catch (vncErr) {
      await stopVncServicesInternal(true)
      throw vncErr
    }
  })

  const syncAndReconcile = async (
    syncOpts: { syncPlugins?: boolean; forcePluginSync?: boolean } = {},
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const fetched = await options.session.fetchDesiredState()
      const effectiveState = rebaseDesiredStateServerOrigin(fetched.state, persisted.serverUrl, options.publicUrl)
      latestState = effectiveState
      lastCheckedAt = Date.now()
      await ensureSkillBlobs(options.session, effectiveState, skillBlobsDir)
      const lockedOverlayPath = join(profileDir(dshHome, 'web'), LOCKED_OVERLAY_FILENAME)
      const reconciled = applyDesiredState(effectiveState, {
        dshHome,
        targetProfile: 'web',
        clientHome,
        skillBlobsDir,
        lockedOverlayPath,
        builtinPlugins: options.builtinPlugins,
        serverUrl: persisted.serverUrl,
        webManaged,
        browserPoolBridgeAvailable: webManaged,
        ...(hostDirs.userHomeDir !== undefined ? { webUserHomeDir: hostDirs.userHomeDir } : {}),
        ...(virtualDesktop && cuaDriverMcpEntry !== undefined && cuaDriverMcpEntry !== ''
          ? {
              virtualDesktopCua: {
                driverCommand: cuaDriverCommand,
                cuaDriverMcpEntry,
              },
            }
          : {}),
        workspaceKind: virtualDesktop ? 'virtual_desktop' : 'web',
        ...(virtualDesktop || webManaged ? { remoteApprovalConfig: { enabled: true, deviceId: persisted.deviceId, ...(!virtualDesktop ? { enableHumanTakeover: false } : {}) } } : {}),
        ...(options.personalScheduleEnabled !== undefined ? { personalScheduleEnabled: options.personalScheduleEnabled } : {}),
        enterpriseHostConfig: {
          auth: {
            enabled: true,
            mode: webManaged ? 'proxy-ticket' : 'cli-local',
            ticketSecretEnv: 'DSMATRIX_WEB_TICKET_SECRET',
            expectedTenantId: persisted.organization.id,
            expectedUserId: persisted.user.id,
            expectedWorkspaceId: workspaceId,
          },
          scheduleSync: {
            enabled: options.personalScheduleEnabled !== false && effectiveState.schedule?.personalEnabled !== false,
            sourceDeviceId: persisted.deviceId,
          },
          hostSessionRunner: {
            enabled: true,
            workDir: deviceWorkDir,
          },
          ...(hostDirs.userHomeDir !== undefined
            ? {
                workingDirectoryMigration: {
                  legacyHomeDir: MANAGED_WEB_LEGACY_HOME,
                  userHomeDir: hostDirs.userHomeDir,
                },
              }
            : {}),
        },
      })
      buildPluginPolicySnapshot(
        effectiveState,
        dshHome,
        policyHmacKey,
        hostDirs.userHomeDir !== undefined ? ['working-directory', 'workspace-controller'] : [],
      )
      localReconcileProblems = [...reconciled.problems]
      if (syncOpts.syncPlugins === true) {
        await webPluginOps.syncManagedPlugins(effectiveState, { force: syncOpts.forcePluginSync === true })
      }
      refreshLatestProblems()
      return latestProblems.length > 0
        ? { ok: true, error: latestProblems.join('; ') }
        : { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      localReconcileProblems = [message]
      refreshLatestProblems()
      return { ok: false, error: message }
    }
  }

  let bridge!: UserControlBridgeHandle
  const activeRunHandOffListeners = new Map<string, () => void>()
  try {
    const initialSync = await syncAndReconcile({ syncPlugins: false })
    if (!initialSync.ok || latestState === undefined) {
      throw new Error(`Initial organisation policy sync failed: ${initialSync.error ?? 'unknown error'}`)
    }

    bridge = await startUserControlBridge({
    socketDir: clientHome,
    webManaged,
    backend: {
      webManaged,
      getStatus: async () => {
        const policy = summarizeEnterprisePolicy(latestState)
        return {
          mode: 'enterprise',
          runtimeEnvironment: webManaged ? 'web_managed' : 'web_cli',
          targetUrl: persisted.serverUrl,
          desktopVersion: runnerVersion,
          dshVersion: null,
          canSwitch: false,
          enterprise: {
            mode: 'server',
            organization: latestState?.organization.name ?? persisted.organization.name,
            user: persisted.user.name,
            revision: latestState?.revision,
            signed: latestState !== undefined,
            ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}),
            personalAllowed: false,
            webManaged,
            ...(policy !== undefined ? { policy } : {}),
            ...(latestState?.workspace !== undefined ? { workspace: latestState.workspace } : {}), ...(latestState?.schedule !== undefined ? { schedule: latestState.schedule } : {}), ...(latestState !== undefined ? { knowledgeEnabled: latestState.knowledge !== undefined } : {}),
            branding: latestState?.branding,
            problems: [...latestProblems],
          },
        }
      },
      getSkills: () => options.session.getSkills(),
      setSkillSubscription: async (id, installed) => {
        const res = await options.session.setSkillSubscription(id, installed)
        await syncAndReconcile()
        return res
      },
      listSkillSubmissions: () => options.session.listSkillSubmissions(),
      submitSkill: async (payload) => {
        await options.session.submitSkill(payload)
        return options.session.listSkillSubmissions()
      },
      withdrawSkillSubmission: async (id) => {
        await options.session.withdrawSkillSubmission(id)
        return options.session.listSkillSubmissions()
      },
      getMcps: () => options.session.getMcps(),
      setMcpSubscription: async (id, installed) => {
        const res = await options.session.setMcpSubscription(id, installed)
        await syncAndReconcile()
        return res
      },
      getPlugins: async () => ({ plugins: await webPluginOps.companyPlugins() }),
      installPlugin: (name) => webPluginOps.installCompanyPlugin(name),
      removePlugin: (name) => webPluginOps.removeCompanyPlugin(name),
      installAllPlugins: () => webPluginOps.installAllPendingPlugins(),
      getQuotas: () => options.session.getQuotas(),
      getAccount: () => options.session.getAccount(),
      revokeDevice: async (deviceId) => {
        await options.session.revokeDevice(deviceId)
        return options.session.getAccount()
      },
      changePassword: (payload) => options.session.changePassword(payload),
      getPreferences: () => options.session.getPreferences(),
      updatePreferences: async (patch) => {
        const saved = await options.session.updatePreferences(patch)
        await syncAndReconcile()
        return saved
      },
      listSessions: (opts) => options.session.listSessions(opts),
      syncSessions: (payload) => options.session.syncSessions(payload),
      syncPersonalSchedules: (payload) => options.session.syncPersonalSchedules(payload),
      syncPersonalScheduleChunk: (payload) => options.session.syncPersonalScheduleChunk(payload),
      syncNow: () => syncAndReconcile({ syncPlugins: true, forcePluginSync: true }),
      enterpriseAction: async (action) => {
        if (action === 'sync') return syncAndReconcile({ syncPlugins: true, forcePluginSync: true })
        return { ok: false, error: `unsupported_action:${action}` }
      },
      listComputerNodes: () => options.session.listComputerNodes(),
      listSchedules: (opts) => options.session.listSchedules(opts),
      listRuns: (status, opts) => options.session.listRuns(status, opts),
      getRunDetail: (runId, opts) => options.session.getRunDetail(runId, opts),
      createRun: (payload) => options.session.createRun(payload),
      cancelRun: (runId, reason) => options.session.cancelRun(runId, reason),
      listApprovals: (status, opts) => options.session.listApprovals(status, opts),
      createApproval: (input) => options.session.createApproval(input),
      getApproval: (id, waitMs, signal) => options.session.getApproval(id, waitMs, signal),
      decideApproval: (id, input) => options.session.decideApproval(id, input),
      requestVncTicket: (id) => options.session.requestVncTicket(id),
      requestArtifactDownloadTicket: (id) => options.session.requestArtifactDownloadTicket(id),
      uploadApprovalScreenshot: (png) => options.session.uploadApprovalScreenshot(png),
      getApprovalScreenshotDataUrl: (id) => options.session.fetchApprovalScreenshotDataUrl(id),
      setVncSession: async (action) => {
        void options.session.reportWorkspaceGuiActivity()
        if (action === 'start') {
          const lease = await startVncServices()
          if (lease !== undefined) bridgeVncLeases.push(lease)
          return { ok: true, active: lease !== undefined }
        }
        const lease = bridgeVncLeases.pop()
        if (lease !== undefined) {
          await stopVncServices(false, lease)
        }
        return { ok: true, active: vncLeases.size > 0 }
      },
      getWorkspace: () => options.session.getWorkspace(),
      getPersonalIm: () => options.session.getPersonalIm(),
      createPersonalImBindCode: (provider, accountId) => options.session.createPersonalImBindCode(provider, accountId),
      startPersonalWeixinQr: () => options.session.startPersonalWeixinQr(),
      pollPersonalWeixinQr: (qrId) => options.session.pollPersonalWeixinQr(qrId),
      unbindPersonalImAccount: (accountId) => options.session.unbindPersonalImAccount(accountId),
      escalateWorkspace: (payload, sig) => options.session.escalateWorkspace(payload, sig),
      ackWorkspaceEscalation: (payload, sig) => options.session.ackWorkspaceEscalation(payload, sig),
      reportWorkspaceGuiActivity: (sig) => options.session.reportWorkspaceGuiActivity(sig),
      browserProxy: (action, payload, sig) => options.session.browserProxy(action, payload, sig),
      onRunHandedOff: (runId) => {
        activeRunHandOffListeners.get(runId)?.()
      },
    },
  })
  } catch (initErr) {
    watchAbort.abort()
    await stopVncServices(true).catch(() => undefined)
    await stopChildGracefully(fluxboxChild, 2_000)
    await stopChildGracefully(xvfbChild, 2_000)
    throw initErr
  }

  const lockedOverlayPath = join(profileDir(dshHome, 'web'), LOCKED_OVERLAY_FILENAME)
  const policySnapshotPath = join(dshHome, '.dsmatrix-plugin-policy.json')
  const args: string[] = [
    '--profile', 'web',
    '--patch', lockedOverlayPath,
    '--host', bindHost,
    '--port', String(port),
    '--no-open',
  ]
  for (const trusted of options.trustedHosts ?? []) {
    const clean = trusted.trim().toLowerCase()
    if (clean !== '') args.push('--trusted-host', clean)
  }
  if (options.publicUrl !== undefined && options.publicUrl.trim() !== '') {
    args.push('--public-url', options.publicUrl.trim())
  }

  const childEnv: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    HOME: hostDirs.childHome,
    LANG: process.env['LANG'] ?? 'C.UTF-8',
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1',
    [CONTROL_BRIDGE_SOCKET_ENV]: bridge.socketEndpoint,
    [CONTROL_BRIDGE_TOKEN_ENV]: bridge.token,
    DSH_DESKTOP_PLUGIN_POLICY: policySnapshotPath,
    DSH_DESKTOP_PLUGIN_POLICY_KEY: policyHmacKey,
    DSMATRIX_WEB_TICKET_SECRET: ticketSecret,
    DSMATRIX_DEVICE_ID: persisted.deviceId,
    ...(virtualDesktop ? { DISPLAY: displayName } : {}),
  }
  for (const key of PASSTHROUGH_ENV_KEYS) {
    const val = process.env[key]
    if (val !== undefined && val !== '') childEnv[key] = val
  }
  if (options.pluginManagerGuardPath !== undefined && existsSync(options.pluginManagerGuardPath)) {
    childEnv['DSH_PRO_PLUGIN_MANAGER_GUARD'] = options.pluginManagerGuardPath
  }

  const oneShotTicket = !webManaged
    ? signCliOneShotTicket(ticketSecret, persisted.organization.id, persisted.user.id, workspaceId)
    : undefined
  let entryUrlPrinted = false
  const emitEntryUrl = (baseUrl: string): void => {
    if (entryUrlPrinted || oneShotTicket === undefined) return
    entryUrlPrinted = true
    options.onEntryUrl?.(`${baseUrl.replace(/\/+$/u, '')}/?ticket=${encodeURIComponent(oneShotTicket)}`)
  }
  if (!webManaged && port !== 0) {
    emitEntryUrl(options.publicUrl?.trim() || `http://${bindHost}:${String(port)}`)
  }

  const watchLoop = (async (): Promise<void> => {
    let rev = latestState?.revision ?? 0
    while (!isWatchAborted()) {
      try {
        const res = await options.session.watchDesiredState(rev, watchAbort.signal)
        if (res.changed || res.revision > rev) {
          rev = res.revision
          await syncAndReconcile({ syncPlugins: true, forcePluginSync: false })
        }
      } catch (err) {
        if (isWatchAborted()) break
        const status = typeof (err as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (err as { httpStatus: number }).httpStatus
          : 0
        const msg = err instanceof Error ? err.message : String(err)
        if (
          status === 401
          || (status === 403 && (msg.includes('user_disabled') || msg.includes('device_revoked') || msg.includes('session_revoked')))
        ) {
          bridge.broadcastRevocation({ all: true })
          break
        }
        await new Promise((ok) => setTimeout(ok, 3_000))
      }
    }
  })()

  const isJsEntry = dshBin.endsWith('.js') || dshBin.endsWith('.mjs')
  const spawnCmd = isJsEntry ? process.execPath : dshBin
  const spawnArgs = isJsEntry ? [dshBin, ...args] : args

  // Single-slot serial device-run poller for web_managed / virtual_desktop nodes,
  // delegating to the unified device run executor (signedDesiredState verification,
  // per-run isolated headless execution, lease monitoring, and Host session continuation).
  const executeLeasedDeviceRun = async (leased: RunnerLeasedRun, leasedAtMono: number): Promise<void> => {
    const stateSnapshot = options.session.currentState()
    const runVncLeases: symbol[] = []
    try {
      const runResult = await executeDeviceLeasedRun({
        run: leased,
        leasedAtMono,
        deviceId: stateSnapshot.deviceId,
        serverUrl: stateSnapshot.serverUrl,
        trustedKeys: stateSnapshot.keys,
        deviceDshHome: dshHome,
        runRoot: deviceRunRoot,
        workDir: deviceWorkDir,
        skillCacheDir: skillBlobsDir,
        builtinPlugins: options.builtinPlugins,
        ...(options.pluginManagerGuardPath !== undefined ? { pluginManagerGuardPath: options.pluginManagerGuardPath } : {}),
        webManaged,
        workspaceKind: virtualDesktop ? 'virtual_desktop' : 'web',
        requireHostSessionForContinuations: webManaged,
        ...(virtualDesktop && cuaDriverMcpEntry !== undefined && cuaDriverMcpEntry !== ''
          ? {
              virtualDesktopCua: {
                driverCommand: cuaDriverCommand,
                cuaDriverMcpEntry,
              },
            }
          : {}),
        ...(hostDirs.userHomeDir !== undefined
          ? {
              workingDirectoryMigration: {
                legacyHomeDir: MANAGED_WEB_LEGACY_HOME,
                userHomeDir: hostDirs.userHomeDir,
              },
            }
          : {}),
        dshBin,
        ...(virtualDesktop ? { extraEnv: { DISPLAY: displayName } } : {}),
        signal: watchAbort.signal,
        callbacks: {
          heartbeat: (runId, leaseToken, body, hbSignal) => options.session.heartbeatDeviceRun(runId, leaseToken, body, hbSignal),
          postEvents: (runId, leaseToken, body) => options.session.postDeviceRunEvents(runId, leaseToken, body),
          complete: (runId, leaseToken, body) => options.session.completeDeviceRun(runId, leaseToken, body),
          uploadArtifact: (runId, leaseToken, relPath, data, contentType) =>
            options.session.uploadDeviceRunArtifact(runId, leaseToken, relPath, data, contentType),
          downloadInputAttachment: (runId, leaseToken, attachmentId, expectedSha256, sig) =>
            options.session.downloadDeviceRunInputAttachment(runId, leaseToken, attachmentId, expectedSha256, sig),
          fetchSkillBundle: (sha256) => options.session.fetchSkillBundle(sha256),
          createApproval: (input) => options.session.createApproval(input),
          getApproval: (id, waitMs, sig) => options.session.getApproval(id, waitMs, sig),
          decideApproval: (id, input) => options.session.decideApproval(id, input),
          uploadApprovalScreenshot: (png) => options.session.uploadApprovalScreenshot(png),
          setVncSession: async (action) => {
            void options.session.reportWorkspaceGuiActivity()
            if (action === 'start') {
              const lease = await startVncServices()
              if (lease !== undefined) runVncLeases.push(lease)
              return { ok: true, active: lease !== undefined }
            }
            const lease = runVncLeases.pop()
            if (lease !== undefined) {
              await stopVncServices(false, lease)
            }
            return { ok: true, active: vncLeases.size > 0 }
          },
          escalateWorkspace: (payload, sig) => options.session.escalateWorkspace(payload, sig),
          ackWorkspaceEscalation: (payload, sig) => options.session.ackWorkspaceEscalation(payload, sig),
          reportWorkspaceGuiActivity: (sig) => options.session.reportWorkspaceGuiActivity(sig),
          browserProxy: (action, payload, sig) => options.session.browserProxy(action, payload, sig),
          registerHandOffListener: (runId, onHandedOff) => {
            activeRunHandOffListeners.set(runId, onHandedOff)
            return () => {
              if (activeRunHandOffListeners.get(runId) === onHandedOff) {
                activeRunHandOffListeners.delete(runId)
              }
            }
          },
          hasHostSessionRunner: () => bridge.hasHostSessionRunner(),
          waitForHostSessionRunner: (readyTimeoutMs, sig) => bridge.waitForHostSessionRunner(readyTimeoutMs, sig),
          dispatchHostRun: (req, hooks) => bridge.dispatchHostRun(req, hooks),
        },
      })
      if (runResult.finalReason === 'desired_state_signature_invalid') {
        await options.session.refreshEnrollmentKeys?.().catch(() => undefined)
        await syncAndReconcile().catch(() => undefined)
      }
    } finally {
      // Release any VNC leases acquired by this run if the child exited abnormally before calling stop.
      while (runVncLeases.length > 0) {
        const lease = runVncLeases.pop()
        if (lease !== undefined) {
          await stopVncServices(false, lease).catch(() => undefined)
        }
      }
    }
  }

  const deviceRunPollLoop = (async (): Promise<void> => {
    if (!webManaged && !virtualDesktop) return
    while (!isWatchAborted()) {
      let pollDelayMs = 3_000
      try {
        const pollStartedMono = performance.now()
        const polled = await options.session.pollDeviceRun(watchAbort.signal)
        pollDelayMs = Math.max(500, Math.min(15_000, polled.pollIntervalMs || 3_000))
        if (polled.run !== null && !isWatchAborted()) {
          await executeLeasedDeviceRun(polled.run, pollStartedMono)
          continue
        }
      } catch (_pollErr) {
        if (isWatchAborted()) break
      }
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(() => {
          watchAbort.signal.removeEventListener('abort', onStop)
          resolveWait()
        }, pollDelayMs)
        const onStop = (): void => {
          clearTimeout(timer)
          resolveWait()
        }
        watchAbort.signal.addEventListener('abort', onStop, { once: true })
      })
    }
  })()

  let initialPluginSyncTask: Promise<void> | undefined
  let pluginRetryTimer: ReturnType<typeof setInterval> | undefined

  const cleanupHostResources = async (): Promise<void> => {
    watchAbort.abort()
    if (pluginRetryTimer !== undefined) {
      clearInterval(pluginRetryTimer)
      pluginRetryTimer = undefined
    }
    await initialPluginSyncTask?.catch(() => undefined)
    await deviceRunPollLoop.catch(() => undefined)
    await stopVncServices(true)
    await stopChildGracefully(fluxboxChild, 2_000)
    await stopChildGracefully(xvfbChild, 2_000)
    await watchLoop.catch(() => undefined)
    await bridge.close()
  }

  if (options.signal?.aborted === true) {
    await cleanupHostResources()
    return { exitCode: null, bridge }
  }

  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: hostDirs.childCwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    initialPluginSyncTask = (async (): Promise<void> => {
      if (port > 0) {
        await waitForTcpPort(bindHost, port, 15_000, hostAbortSignal)
      } else {
        await bridge.waitForHostSessionRunner(10_000, hostAbortSignal)
      }
      if (isWatchAborted() || child.exitCode !== null || child.signalCode !== null || latestState === undefined) return
      await webPluginOps.syncManagedPlugins(latestState)
      refreshLatestProblems()
    })().catch(() => undefined)
    pluginRetryTimer = setInterval(() => {
      if (isWatchAborted() || latestState === undefined || !webPluginOps.hasDueRetry(Date.now())) return
      void webPluginOps.syncManagedPlugins(latestState).catch(() => undefined)
    }, 60_000)
    pluginRetryTimer.unref()
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const handleOutput = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      options.onLog?.(text)
      if (!webManaged && port === 0 && !entryUrlPrinted) {
        const match = /https?:\/\/[^\s/]+:\d+/u.exec(text)
        if (match !== null) emitEntryUrl(match[0])
      }
    }
    child.stdout?.on('data', handleOutput)
    child.stderr?.on('data', handleOutput)
    const onAbort = (): void => {
      if (child.exitCode === null && child.signalCode === null) {
        killPluginChildTree(child, 'SIGTERM')
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            killPluginChildTree(child, 'SIGKILL')
          }
        }, 5_000)
        killTimer.unref()
      }
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', (err) => {
      if (killTimer !== undefined) clearTimeout(killTimer)
      options.signal?.removeEventListener('abort', onAbort)
      rejectExit(err)
    })
    child.once('exit', (code) => {
      if (killTimer !== undefined) clearTimeout(killTimer)
      options.signal?.removeEventListener('abort', onAbort)
      resolveExit(code)
    })
  }).finally(cleanupHostResources)

  return { exitCode, bridge }
}
