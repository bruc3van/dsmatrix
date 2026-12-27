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

import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import {
  canonicalJson,
  CONTROL_BRIDGE_SOCKET_ENV,
  CONTROL_BRIDGE_TOKEN_ENV,
  type DesiredState,
} from '@dsmatrix/protocol'
import {
  applyDesiredState,
  LOCKED_OVERLAY_FILENAME,
  LOCKED_PATCH_IDS,
  profileDir,
  type BuiltinPluginEntries,
} from '@dsmatrix/runtime-reconciler'
import { startUserControlBridge, type UserControlBridgeHandle } from './user-control-bridge.ts'
import type { UserSessionClient } from './user-session.ts'

export interface RunWebHostOptions {
  session: UserSessionClient
  dataDir: string
  builtinPlugins: BuiltinPluginEntries
  host?: string
  port?: number
  publicUrl?: string
  trustedHosts?: string[]
  webManaged?: boolean
  workspaceId?: string
  ticketSecret?: string
  personalScheduleEnabled?: boolean
  dshBin?: string
  pluginManagerGuardPath?: string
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
] as const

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

export function buildPluginPolicySnapshot(state: DesiredState, dshHome: string, hmacKeyHex: string): string {
  if (!/^[0-9a-f]{64}$/iu.test(hmacKeyHex)) {
    throw new Error('plugin policy HMAC key must be a 64-character hex string')
  }
  const lockedIds = [...LOCKED_PATCH_IDS]
  if ((state.mcp?.length ?? 0) > 0 && !lockedIds.includes('mcp-manager')) {
    lockedIds.push('mcp-manager')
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
  const skills = state.skills ?? []
  let ensuredDir = false
  for (const skill of skills) {
    if (skill.bundle === undefined) continue
    const digest = skill.bundle.sha256
    if (!/^[0-9a-f]{64}$/u.test(digest)) continue
    const targetPath = join(skillBlobsDir, `${digest}.json`)
    if (existsSync(targetPath)) continue
    if (!ensuredDir) {
      mkdirSync(skillBlobsDir, { recursive: true, mode: 0o700 })
      ensuredDir = true
    }
    const files = await session.fetchSkillBundle(digest)
    const computed = createHash('sha256').update(canonicalJson(files)).digest('hex')
    if (computed !== digest) {
      throw new Error(`Skill bundle digest mismatch for ${skill.name}: expected ${digest}, got ${computed}`)
    }
    writeFileSync(targetPath, JSON.stringify(files), { mode: 0o600 })
  }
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
  mkdirSync(dshHome, { recursive: true, mode: 0o700 })
  mkdirSync(clientHome, { recursive: true, mode: 0o700 })

  const persisted = options.session.currentState()
  const workspaceId = options.workspaceId ?? (webManaged ? persisted.deviceId : 'cli-local')
  const ticketSecret = options.ticketSecret?.trim() || randomBytes(32).toString('hex')
  const policyHmacKey = randomBytes(32).toString('hex')
  const runnerVersion = readRunnerVersion()

  let latestState: DesiredState | undefined

  const syncAndReconcile = async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      const fetched = await options.session.fetchDesiredState()
      latestState = fetched.state
      await ensureSkillBlobs(options.session, fetched.state, skillBlobsDir)
      const lockedOverlayPath = join(profileDir(dshHome, 'web'), LOCKED_OVERLAY_FILENAME)
      const reconciled = applyDesiredState(fetched.state, {
        dshHome,
        targetProfile: 'web',
        clientHome,
        skillBlobsDir,
        lockedOverlayPath,
        builtinPlugins: options.builtinPlugins,
        serverUrl: persisted.serverUrl,
        webManaged,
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
            enabled: options.personalScheduleEnabled !== false,
            sourceDeviceId: persisted.deviceId,
          },
        },
      })
      buildPluginPolicySnapshot(fetched.state, dshHome, policyHmacKey)
      return reconciled.problems.length > 0
        ? { ok: true, error: reconciled.problems.join('; ') }
        : { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  const initialSync = await syncAndReconcile()
  if (!initialSync.ok || latestState === undefined) {
    throw new Error(`Initial desired-state sync failed: ${initialSync.error ?? 'unknown error'}`)
  }

  const bridge = await startUserControlBridge({
    socketDir: clientHome,
    webManaged,
    backend: {
      webManaged,
      getStatus: async () => ({
        mode: 'enterprise',
        runtimeEnvironment: webManaged ? 'web_managed' : 'web_cli',
        targetUrl: persisted.serverUrl,
        desktopVersion: runnerVersion,
        dshVersion: null,
        canSwitch: false,
        enterprise: {
          mode: 'server',
          organization: persisted.organization.name,
          user: persisted.user.name,
          revision: latestState?.revision,
          personalAllowed: false,
          webManaged,
          branding: latestState?.branding,
        },
      }),
      getSkills: () => options.session.getSkills(),
      setSkillSubscription: async (id, installed) => {
        const res = await options.session.setSkillSubscription(id, installed)
        await syncAndReconcile()
        return res
      },
      getMcps: () => options.session.getMcps(),
      setMcpSubscription: async (id, installed) => {
        const res = await options.session.setMcpSubscription(id, installed)
        await syncAndReconcile()
        return res
      },
      getPlugins: () => options.session.getPlugins(),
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
      listSessions: () => options.session.listSessions(),
      syncSessions: (payload) => options.session.syncSessions(payload),
      syncPersonalSchedules: (payload) => options.session.syncPersonalSchedules(payload),
      syncNow: () => syncAndReconcile(),
      enterpriseAction: async (action) => {
        if (action === 'sync') return syncAndReconcile()
        return { ok: false, error: `unsupported_action:${action}` }
      },
    },
  })

  const lockedOverlayPath = join(profileDir(dshHome, 'web'), LOCKED_OVERLAY_FILENAME)
  const policySnapshotPath = join(dshHome, '.dsmatrix-plugin-policy.json')
  const dshBin = options.dshBin ?? 'dsh'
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
    HOME: process.env['HOME'] ?? options.dataDir,
    LANG: process.env['LANG'] ?? 'C.UTF-8',
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1',
    [CONTROL_BRIDGE_SOCKET_ENV]: bridge.socketEndpoint,
    [CONTROL_BRIDGE_TOKEN_ENV]: bridge.token,
    DSH_DESKTOP_PLUGIN_POLICY: policySnapshotPath,
    DSH_DESKTOP_PLUGIN_POLICY_KEY: policyHmacKey,
    DSMATRIX_WEB_TICKET_SECRET: ticketSecret,
    DSMATRIX_DEVICE_ID: persisted.deviceId,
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

  const watchAbort = new AbortController()
  const isWatchAborted = (): boolean => watchAbort.signal.aborted || options.signal?.aborted === true
  const watchLoop = (async (): Promise<void> => {
    let rev = latestState?.revision ?? 0
    while (!isWatchAborted()) {
      try {
        const res = await options.session.watchDesiredState(rev, watchAbort.signal)
        if (res.changed || res.revision > rev) {
          rev = res.revision
          await syncAndReconcile()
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

  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: options.dataDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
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
        child.kill('SIGTERM')
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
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
  }).finally(async () => {
    watchAbort.abort()
    await watchLoop.catch(() => undefined)
    await bridge.close()
  })

  return { exitCode, bridge }
}
