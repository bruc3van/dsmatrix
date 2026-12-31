import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, globalShortcut } from 'electron'
import type { RunnerLeasedRun } from '@dsmatrix/protocol'
import { executeDeviceLeasedRun } from '@dsmatrix/runner/device-executor'
import { startUserControlBridge, type UserControlBridgeHandle } from '@dsmatrix/runner/user-control-bridge'
import type { ClientSettings } from './client-settings.ts'
import type { EnterpriseController } from './enterprise/controller.ts'
import { resolvePluginManagerGuardPath } from './host-overlays.ts'
import { runtimeNetworkEnv } from './network/index.ts'
import { resolveResourceDirs } from './resources.ts'

export interface DesktopRunnerBridgeState {
  activeDshHome: string | undefined
  activeRuntimeAnchor: string
  resolvedSystemProxy: string | undefined
  nodeModeRestartRequired: boolean
}

export interface DesktopRunnerBridgeDeps {
  readonly clientHome: string
  readonly state: DesktopRunnerBridgeState
  readonly enterprise: () => EnterpriseController
  readonly loadSettings: () => ClientSettings
  readonly buildStatusSnapshot: () => Record<string, unknown>
  readonly broadcastStatus: () => void
  readonly applyCaEnvToTarget: (env: NodeJS.ProcessEnv) => void
  readonly getMainWindow: () => Electron.BrowserWindow | undefined
}

export function createDesktopRunnerBridge(deps: DesktopRunnerBridgeDeps) {
  const { clientHome, state: ext, loadSettings, buildStatusSnapshot, broadcastStatus, applyCaEnvToTarget } = deps
  const settingsStore = { loadSettings }
  const ent = (): EnterpriseController => deps.enterprise()

  let activeControlBridge: UserControlBridgeHandle | undefined
  let controlBridgeStarting: Promise<void> | undefined
  let controlBridgeStartingEpoch = -1
  let controlBridgeEpoch = 0
  const closeControlBridge = async (): Promise<void> => {
    controlBridgeEpoch += 1
    const inFlight = controlBridgeStarting
    if (inFlight !== undefined) {
      await Promise.allSettled([inFlight])
    }
    const handle = activeControlBridge
    activeControlBridge = undefined
    if (handle !== undefined) {
      await handle.close().catch(() => undefined)
    }
  }
  const ensureControlBridge = async (): Promise<void> => {
    while (controlBridgeStarting !== undefined) {
      if (controlBridgeStartingEpoch === controlBridgeEpoch) {
        await controlBridgeStarting
        return
      }
      await Promise.allSettled([controlBridgeStarting])
    }
    if (!ent().active() || ent().source.kind !== 'server' || activeControlBridge !== undefined) return
    const startEpoch = controlBridgeEpoch
    controlBridgeStartingEpoch = startEpoch
    const starting = (async (): Promise<void> => {
      const handle = await startUserControlBridge({
        socketDir: join(clientHome, 'enterprise'),
        webManaged: false,
        backend: {
          webManaged: false,
          getStatus: async () => buildStatusSnapshot(),
          getSkills: async () => ({ ok: true, skills: await ent().companySkills() }),
          setSkillSubscription: async (skillId, installed) => {
            const result = await ent().setCompanySkill(skillId, installed)
            return { saved: true, skills: result.skills, synced: result.synced }
          },
          getMcps: async () => ({ ok: true, mcps: await ent().companyMcps() }),
          setMcpSubscription: async (mcpId, installed) => {
            const result = await ent().setCompanyMcp(mcpId, installed)
            return { saved: true, mcps: result.mcps, synced: result.synced }
          },
          getPlugins: async () => ({ ok: true, plugins: await ent().companyPlugins() }),
          installPlugin: (name) => ent().installCompanyPlugin(name),
          removePlugin: (name) => ent().removeCompanyPlugin(name),
          installAllPlugins: async () => ({ ok: true, ...(await ent().installAllPendingPlugins()) }),
          getQuotas: async () => ({ ok: true, ...(await ent().companyQuotas()) }),
          getAccount: async () => ({ ok: true, account: await ent().companyAccount() }),
          revokeDevice: async (deviceId) => ({ ok: true, account: await ent().revokeOwnDevice(deviceId) }),
          changePassword: async ({ currentPassword, newPassword }) => {
            await ent().changeOwnPassword(currentPassword, newPassword)
            return { ok: true }
          },
          getPreferences: async () => ent().getPreferences(),
          updatePreferences: async (patch) => ent().updatePreferences(patch),
          listSessions: async (options) => ent().listSessionCatalog(options),
          syncSessions: async (payload) => ent().syncSessionCatalog(payload.entries),
          syncPersonalSchedules: async (payload) => ent().syncPersonalSchedules(payload),
          syncPersonalScheduleChunk: async (payload) => ent().syncPersonalScheduleChunk(payload),
          syncNow: async () => {
            await ent().checkNow()
            return { ok: true }
          },
          enterpriseAction: async (action) => {
            if (action === 'sync') {
              await ent().checkNow()
              return { ok: true }
            }
            return { ok: false, error: 'unsupported_bridge_action' }
          },
          listComputerNodes: () => ent().listComputerNodes(),
          getWorkspace: () => ent().getWorkspace(),
          getPersonalIm: () => ent().getPersonalIm(),
          createPersonalImBindCode: (provider, accountId) => ent().createPersonalImBindCode(provider, accountId),
          startPersonalWeixinQr: () => ent().startPersonalWeixinQr(),
          pollPersonalWeixinQr: (qrId) => ent().pollPersonalWeixinQr(qrId),
          unbindPersonalImAccount: (accountId) => ent().unbindPersonalImAccount(accountId),
          listSchedules: (opts) => ent().listSchedules(opts),
          listRuns: (status, opts) => ent().listRuns(status, opts),
          getRunDetail: (runId, opts) => ent().getRunDetail(runId, opts),
          createRun: (payload) => ent().createRun(payload),
          cancelRun: (runId, reason) => ent().cancelRun(runId, reason),
          listApprovals: (status, opts) => ent().listApprovals(status, opts),
          createApproval: (input) => ent().createApproval(input),
          getApproval: (id, waitMs, signal) => ent().getApproval(id, waitMs, signal),
          decideApproval: (id, input) => ent().decideApproval(id, input),
          requestVncTicket: (id) => ent().requestVncTicket(id),
          uploadApprovalScreenshot: (png) => ent().uploadApprovalScreenshot(png),
          getApprovalScreenshotDataUrl: (id) => ent().fetchApprovalScreenshotDataUrl(id),
        },
      })
      if (controlBridgeEpoch !== startEpoch) {
        await handle.close().catch(() => undefined)
        return
      }
      activeControlBridge = handle
    })().finally(() => {
      if (controlBridgeStarting === starting) {
        controlBridgeStarting = undefined
      }
    })
    controlBridgeStarting = starting
    await starting
  }
  const DEFAULT_EMERGENCY_STOP_SHORTCUT = 'CommandOrControl+Alt+Shift+Escape'
  let registeredEmergencyShortcut: string | undefined
  let deviceRunPollerAc: AbortController | undefined
  let activeDeviceRunAbort: AbortController | undefined
  let activeDeviceRunTask: Promise<void> | undefined
  let deviceRunPollerTask: Promise<void> | undefined
  let deviceRunPollerGeneration = 0
  let emergencyStopActive = false
  let emergencyStopLatched = false
  let emergencyStopLastError: string | undefined
  let inFlightEmergencyStop: Promise<{ readonly ok: boolean; readonly cancelled: number; readonly error?: string }> | undefined
  const stopDeviceRunPoller = async (): Promise<void> => {
    deviceRunPollerGeneration += 1
    const ac = deviceRunPollerAc
    deviceRunPollerAc = undefined
    ac?.abort()
    const task = deviceRunPollerTask
    if (task !== undefined) {
      await task.catch(() => undefined)
    }
  }
  const executeLeasedDesktopRun = async (leased: RunnerLeasedRun, pollSignal: AbortSignal, leasedAtMono: number): Promise<void> => {
    const targetHome = ext.activeDshHome ?? ent().dshHome()
    const devId = ent().currentDeviceId()
    const srvUrl = ent().serverUrl()
    if (devId === undefined || srvUrl === undefined) {
      await ent().completeDeviceRun(leased.runId, leased.leaseToken, {
        exitCode: 1,
        exitSignal: null,
        timedOut: false,
        cancelled: false,
        finalReason: 'device_not_enrolled',
        errorSummary: 'enterprise device session is not enrolled',
      }).catch(() => undefined)
      return
    }
    const desktopCliEntry = ext.activeRuntimeAnchor
      ? join(dirname(dirname(ext.activeRuntimeAnchor)), 'dsh-desktop-host', 'lib', 'cli.js')
      : ''
    const fallbackCliEntry = ext.activeRuntimeAnchor ? join(dirname(ext.activeRuntimeAnchor), 'lib', 'bin.js') : ''
    const cliEntry = desktopCliEntry && existsSync(desktopCliEntry) ? desktopCliEntry : fallbackCliEntry
    if (!cliEntry || !existsSync(cliEntry)) {
      await ent().completeDeviceRun(leased.runId, leased.leaseToken, {
        exitCode: 1,
        exitSignal: null,
        timedOut: false,
        cancelled: false,
        finalReason: 'cli_entry_missing',
        errorSummary: 'bundled dsh CLI entry is unavailable',
      }).catch(() => undefined)
      return
    }
    const settings = settingsStore.loadSettings()
    const baseEnv: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: '1',
    }
    const netEnv = runtimeNetworkEnv({
      proxyMode: settings.networkProxyMode ?? 'system',
      proxyUrl: settings.networkProxyUrl,
      systemProxy: ext.resolvedSystemProxy,
      baseEnv: { ...process.env, ...baseEnv },
    })
    const extraEnv: NodeJS.ProcessEnv = { ...baseEnv }
    if ((settings.networkProxyMode ?? 'system') === 'direct') {
      extraEnv['HTTP_PROXY'] = undefined
      extraEnv['HTTPS_PROXY'] = undefined
      extraEnv['NO_PROXY'] = undefined
      extraEnv['http_proxy'] = undefined
      extraEnv['https_proxy'] = undefined
      extraEnv['no_proxy'] = undefined
    }
    for (const [key, value] of Object.entries(netEnv)) {
      if (typeof value === 'string' || value === undefined) extraEnv[key] = value
    }
    applyCaEnvToTarget(extraEnv)
    const { workbenchPluginEntry, knowledgePluginEntry, enterpriseHostPluginEntry } = resolveResourceDirs()
    const pluginGuardPath = resolvePluginManagerGuardPath(import.meta.url, process.resourcesPath, app.isPackaged)
    const enterpriseRoot = join(clientHome, 'enterprise')
    const runAbort = new AbortController()
    const onPollAbort = (): void => runAbort.abort()
    if (pollSignal.aborted) {
      runAbort.abort()
    } else {
      pollSignal.addEventListener('abort', onPollAbort, { once: true })
    }
    activeDeviceRunAbort = runAbort
    let runTask: Promise<void> | undefined
    try {
      runTask = (async () => {
        const result = await executeDeviceLeasedRun({
          run: leased,
          leasedAtMono,
          deviceId: devId,
          serverUrl: srvUrl,
          trustedKeys: ent().trustedKeys(),
          deviceDshHome: targetHome,
          runRoot: join(enterpriseRoot, 'device-runs'),
          workDir: join(enterpriseRoot, 'remote-work'),
          skillCacheDir: ent().skillBlobsDir(),
          builtinPlugins: {
            ...(workbenchPluginEntry !== undefined ? { workbench: workbenchPluginEntry } : {}),
            ...(knowledgePluginEntry !== undefined ? { knowledge: knowledgePluginEntry } : {}),
            ...(enterpriseHostPluginEntry !== undefined ? { enterpriseHost: enterpriseHostPluginEntry } : {}),
          },
          ...(pluginGuardPath !== undefined ? { pluginManagerGuardPath: pluginGuardPath } : {}),
          spawnSpec: {
            command: process.execPath,
            args: (p) => [
              '--expose-internals',
              cliEntry,
              '--profile', 'headless',
              '--patch', p.lockedOverlayPath,
              '--json',
              '--permission-mode', p.permissionMode,
              '--approval-policy', 'ask',
              ...(p.run.dshSessionId !== undefined && p.run.dshSessionId !== '' ? ['--session-id', p.run.dshSessionId] : []),
              '-',
            ],
            env: { ELECTRON_RUN_AS_NODE: '1' },
          },
          extraEnv,
          signal: runAbort.signal,
          callbacks: {
            heartbeat: (runId, leaseToken, body, hbSignal) => ent().heartbeatDeviceRun(runId, leaseToken, body, hbSignal),
            postEvents: (runId, leaseToken, body) => ent().postDeviceRunEvents(runId, leaseToken, body),
            complete: (runId, leaseToken, body) => ent().completeDeviceRun(runId, leaseToken, body),
            uploadArtifact: (runId, leaseToken, relPath, data, contentType) =>
              ent().uploadDeviceRunArtifact(runId, leaseToken, relPath, data, contentType),
            downloadInputAttachment: (runId, leaseToken, attachmentId, expectedSha256, sig) =>
              ent().downloadDeviceRunInputAttachment(runId, leaseToken, attachmentId, expectedSha256, sig),
            fetchSkillBundle: (sha256) => ent().fetchSkillBundle(sha256),
            createApproval: (input) => ent().createApproval(input),
            getApproval: (id, waitMs, sig) => ent().getApproval(id, waitMs, sig),
            decideApproval: (id, input) => ent().decideApproval(id, input),
            uploadApprovalScreenshot: (png) => ent().uploadApprovalScreenshot(png),
            hasHostSessionRunner: () => activeControlBridge?.hasHostSessionRunner() ?? false,
            dispatchHostRun: (req, hooks) => {
              if (activeControlBridge === undefined) {
                return Promise.reject(new Error('host_session_runner_unavailable'))
              }
              return activeControlBridge.dispatchHostRun(req, hooks)
            },
          },
        })
        if (result.finalReason === 'desired_state_signature_invalid') {
          await ent().checkNow().catch(() => undefined)
        }
      })()
      activeDeviceRunTask = runTask
      await runTask
    } finally {
      pollSignal.removeEventListener('abort', onPollAbort)
      if (activeDeviceRunAbort === runAbort) {
        activeDeviceRunAbort = undefined
      }
      if (activeDeviceRunTask === runTask) {
        activeDeviceRunTask = undefined
      }
    }
  }
  const syncDeviceRunPoller = (): void => {
    const settings = settingsStore.loadSettings()
    const shouldPoll = !emergencyStopActive
      && !emergencyStopLatched
      && ent().active()
      && ent().source.kind === 'server'
      && (settings.allowRemoteDispatch === true || settings.computerNodeMode === true)
    if (!shouldPoll) {
      if (deviceRunPollerAc !== undefined) {
        void stopDeviceRunPoller()
      }
      return
    }
    if (deviceRunPollerAc !== undefined) return
    const generation = ++deviceRunPollerGeneration
    const prevTask = deviceRunPollerTask
    const ac = new AbortController()
    deviceRunPollerAc = ac
    const currentTask = (async (): Promise<void> => {
      if (prevTask !== undefined) {
        await prevTask.catch(() => undefined)
      }
      while (!ac.signal.aborted && generation === deviceRunPollerGeneration) {
        let pollDelayMs = 3_000
        try {
          const pollStartedMono = performance.now()
          const polled = await ent().pollDeviceRun(ac.signal)
          pollDelayMs = Math.max(500, Math.min(15_000, polled.pollIntervalMs || 3_000))
          if (polled.run !== null && !ac.signal.aborted && generation === deviceRunPollerGeneration) {
            await executeLeasedDesktopRun(polled.run, ac.signal, pollStartedMono)
            continue
          }
        } catch (_pollErr) {
          if (ac.signal.aborted) break
        }
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(() => {
            ac.signal.removeEventListener('abort', onStop)
            resolveWait()
          }, pollDelayMs)
          const onStop = (): void => {
            clearTimeout(timer)
            resolveWait()
          }
          ac.signal.addEventListener('abort', onStop, { once: true })
        })
      }
    })().finally(() => {
      if (deviceRunPollerTask === currentTask) {
        deviceRunPollerTask = undefined
      }
      if (deviceRunPollerAc === ac) {
        deviceRunPollerAc = undefined
      }
    })
    deviceRunPollerTask = currentTask
  }
  const unregisterEmergencyStopShortcut = (): void => {
    if (registeredEmergencyShortcut === undefined) return
    try {
      globalShortcut.unregister(registeredEmergencyShortcut)
    } catch (_unregisterErr) {
      // Ignore shortcut teardown errors during shutdown.
    }
    registeredEmergencyShortcut = undefined
  }

  const triggerEmergencyStop = (): Promise<{ readonly ok: boolean; readonly cancelled: number; readonly error?: string }> => {
    if (inFlightEmergencyStop !== undefined) {
      return inFlightEmergencyStop
    }
    const execute = async (): Promise<{ readonly ok: boolean; readonly cancelled: number; readonly error?: string }> => {
      let cancelled = 0
      emergencyStopActive = true
      try {
        const stopPollerPromise = stopDeviceRunPoller()
        activeDeviceRunAbort?.abort()
        const runningTask = activeDeviceRunTask
        if (runningTask !== undefined) {
          await Promise.race([
            runningTask.catch(() => undefined),
            new Promise<void>((resolveWait) => setTimeout(resolveWait, 3_500)),
          ])
        }
        await Promise.race([
          stopPollerPromise,
          new Promise<void>((resolveWait) => setTimeout(resolveWait, 1_000)),
        ])
        if (ent().active()) {
          const res = await ent().emergencyStopDeviceRuns('emergency_stop')
          cancelled = res.cancelled
          if (!res.ok || res.remainingActive > 0 || res.failedRunIds.length > 0) {
            emergencyStopLatched = true
            const detail = res.error
              ?? `emergency_stop_incomplete:remaining=${String(res.remainingActive)},failed=${String(res.failedRunIds.length)}`
            emergencyStopLastError = detail
            broadcastStatus()
            return { ok: false, cancelled, error: detail }
          }
        }
        emergencyStopLatched = false
        emergencyStopLastError = undefined
        broadcastStatus()
        return { ok: true, cancelled }
      } catch (error) {
        emergencyStopLatched = true
        const detail = error instanceof Error ? error.message : String(error)
        emergencyStopLastError = detail
        broadcastStatus()
        return { ok: false, cancelled, error: detail }
      }
    }
    const run = execute().finally(() => {
      if (inFlightEmergencyStop === run) {
        inFlightEmergencyStop = undefined
        emergencyStopActive = false
        syncDeviceRunPoller()
      }
    })
    inFlightEmergencyStop = run
    return run
  }

  const clearEmergencyStopLatchOnReenable = async (): Promise<{ readonly ok: boolean; readonly error?: string }> => {
    if (!emergencyStopLatched) return { ok: true }
    const res = await triggerEmergencyStop()
    return res.ok ? { ok: true } : { ok: false, ...(res.error !== undefined ? { error: res.error } : {}) }
  }

  const syncEmergencyStopShortcut = (): void => {
    unregisterEmergencyStopShortcut()
    if (!app.isReady() || !ent().active()) return
    const settings = settingsStore.loadSettings()
    if (settings.allowRemoteDispatch !== true && settings.computerNodeMode !== true) return
    const accel = settings.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT
    let registered = false
    try {
      registered = globalShortcut.register(accel, () => {
        void triggerEmergencyStop().then((res) => {
          if (!res.ok) console.warn('[pro] emergency stop shortcut failed:', res.error)
        })
      })
    } catch (_registerErr) {
      // Ignore invalid or OS-reserved global shortcut accelerators.
    }
    if (registered) registeredEmergencyShortcut = accel
  }

  return {
    closeControlBridge,
    ensureControlBridge,
    getActiveControlBridge: () => activeControlBridge,
    stopDeviceRunPoller,
    syncDeviceRunPoller,
    unregisterEmergencyStopShortcut,
    triggerEmergencyStop,
    clearEmergencyStopLatchOnReenable,
    syncEmergencyStopShortcut,
    isEmergencyStopLatched: () => emergencyStopLatched,
    getEmergencyStopLastError: () => emergencyStopLastError,
    isEmergencyStopShortcutRegistered: () => registeredEmergencyShortcut !== undefined,
  }
}
