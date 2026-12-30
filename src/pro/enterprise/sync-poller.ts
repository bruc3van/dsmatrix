import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DesiredState, PublicKeyRecord } from '@dsmatrix/protocol'
import {
  DESKTOP_PROFILE,
  planPluginSync,
  pluginRegistries,
  syncManagedPluginsDetailed,
} from '@dsmatrix/runtime-reconciler'
import { DeviceKeyDecryptionError } from '../security/secret-codec.ts'
import {
  emitSyncRecord,
  POLL_INTERVAL_MS,
  type CachedState,
  type ControllerBaseDeps,
  type DiagnosticsSyncRecord,
  type Readiness,
  type RetiredNotice,
  type SyncOutcome,
} from './controller-types.ts'
import { loadManagedSource } from './managed-source.ts'
import { isServerCacheUsableOffline } from './offline-policy.ts'
import { pluginPolicyFingerprint } from './plugin-scheduler.ts'
import { SessionError } from './server-session.ts'

const ACTIVITY_CHECK_INTERVAL_MS = 60_000
const ACTIVITY_REPORT_INTERVAL_MS = 5 * 60_000
const SYSTEM_IDLE_ACTIVE_THRESHOLD_S = 120

export interface SyncPollerDeps extends Pick<
  ControllerBaseDeps,
  | 'root'
  | 'options'
  | 'state'
  | 'zh'
  | 'active'
  | 'dshHome'
  | 'serverSession'
  | 'syncProblems'
  | 'runSerialized'
  | 'triggerMissingSession'
  | 'triggerTerminalSessionError'
> {
  readonly knownProblems: () => string[]
  readonly invalidSourceProblem: () => string
  readonly isRetiredOrRetiring: () => boolean
  readonly awaitRetiringIfAny: () => Promise<void>
  readonly retireOnce: (run: () => Promise<void>) => Promise<void>
  readonly setRetirementActive: () => void
  readonly setOnRetiredCallback: (cb: (readiness: Readiness) => void) => void
  readonly getOnRetiredCallback: () => ((readiness: Readiness) => void) | undefined
  readonly getLastCheckedAt: () => number | undefined
  readonly setLastCheckedAt: (at: number) => void
  readonly getScreenLocked: () => boolean
  readonly getSuspended: () => boolean
  readonly getLastInteractionAt: () => number
  readonly getLastActivityReportedAt: () => number
  readonly setLastActivityReportedAt: (at: number) => void
  readonly getPollTimer: () => NodeJS.Timeout | undefined
  readonly setPollTimer: (t: NodeJS.Timeout | undefined) => void
  readonly setActivityTimer: (t: NodeJS.Timeout | undefined) => void
  readonly getPollTick: () => ((forceReconcile?: boolean) => Promise<SyncOutcome>) | undefined
  readonly setPollTick: (fn: ((forceReconcile?: boolean) => Promise<SyncOutcome>) | undefined) => void
  readonly getActiveTickPromise: () => Promise<SyncOutcome> | undefined
  readonly setActiveTickPromise: (p: Promise<SyncOutcome> | undefined) => void
  readonly getWatchLoopPromise: () => Promise<void> | undefined
  readonly setWatchLoopPromise: (p: Promise<void> | undefined) => void
  readonly getActiveActivityReportPromise: () => Promise<void> | undefined
  readonly setActiveActivityReportPromise: (p: Promise<void> | undefined) => void
  readonly resetPluginRetryBudget: () => void
  readonly hasDuePluginRetry: (now: number) => boolean
  readonly hasUsableServerCache: (now?: number) => boolean
  readonly isOffline: () => boolean
  readonly wentOffline: (error: unknown) => void
  readonly backOnline: () => void
  readonly triggerDeviceKeyDecryptionError: (error: DeviceKeyDecryptionError) => Promise<void>
  readonly readCache: () => CachedState | undefined
  readonly accept: (state: DesiredState, from: 'file' | 'server', envelope?: unknown) => 'accepted' | 'unchanged' | 'ignored'
  readonly wipe: (reason: string, notice?: RetiredNotice) => Promise<void>
  readonly syncEnterpriseTlsCa: (serverOrigin: string, keys: readonly PublicKeyRecord[]) => Promise<void>
  readonly ensureSkillBundles: (state: DesiredState) => Promise<void>
  readonly resolveHostedPluginRegistries: (state: DesiredState) => Promise<ReadonlyMap<string, string>>
  readonly applyLocalFiles: (state: DesiredState) => { changed: boolean; problems: string[] }
  readonly applyLive: (state: DesiredState) => Promise<'applied' | 'partial' | 'unavailable'>
  readonly repairLocalDrift: (state: DesiredState, forcePluginSync: boolean) => Promise<'applied' | 'partial' | 'unchanged' | 'unavailable'>
  readonly watchLoop: (tick: () => Promise<SyncOutcome>, onTerminalError: (error: SessionError) => Promise<void>) => Promise<void>
}

export function createEnterpriseSyncPoller(deps: SyncPollerDeps) {
  const {
    root,
    options,
    state: ctrl,
    zh,
    active,
    dshHome,
    serverSession,
    knownProblems,
    invalidSourceProblem,
    syncProblems,
    runSerialized,
    isRetiredOrRetiring,
    awaitRetiringIfAny,
    retireOnce,
    setRetirementActive,
    setOnRetiredCallback,
    getOnRetiredCallback,
    setLastCheckedAt,
    getScreenLocked,
    getSuspended,
    getLastInteractionAt,
    getLastActivityReportedAt,
    setLastActivityReportedAt,
    getPollTimer,
    setPollTimer,
    setActivityTimer,
    getPollTick,
    setPollTick,
    getActiveTickPromise,
    setActiveTickPromise,
    getWatchLoopPromise,
    setWatchLoopPromise,
    getActiveActivityReportPromise,
    setActiveActivityReportPromise,
    resetPluginRetryBudget,
    hasDuePluginRetry,
    hasUsableServerCache,
    isOffline,
    wentOffline,
    backOnline,
    triggerMissingSession,
    triggerTerminalSessionError,
    triggerDeviceKeyDecryptionError,
    readCache,
    accept,
    wipe,
    syncEnterpriseTlsCa,
    ensureSkillBundles,
    resolveHostedPluginRegistries,
    applyLocalFiles,
    applyLive,
    repairLocalDrift,
    watchLoop,
  } = deps

  async function beforeLaunch(onProgress: (message: string) => void): Promise<void> {
    if (!active()) return
    const cached = readCache()
    if (cached === undefined || !existsSync(join(dshHome(), 'profiles', DESKTOP_PROFILE, 'package.json'))) return
    const plan = planPluginSync(cached.state, dshHome(), DESKTOP_PROFILE)
    if (plan.install.length === 0 && plan.remove.length === 0) return
    onProgress(plan.install.length > 0
      ? zh('正在安装组织要求的插件…', 'Installing plugins your organisation requires…')
      : zh('正在同步组织插件…', 'Syncing plugins for your organisation…'))
    const hostedMap = plan.install.length > 0
      ? await resolveHostedPluginRegistries(cached.state)
      : new Map<string, string>()
    const reportResult = await syncManagedPluginsDetailed(cached.state, dshHome(), options.runPluginCommand, {
      targetProfile: DESKTOP_PROFILE,
      chinese: options.chinese,
      registries: pluginRegistries(cached.state),
      ...(hostedMap.size > 0
        ? {
          registriesForPlugin: (name: string) => {
            const url = hostedMap.get(name)
            return url !== undefined ? [url] : undefined
          },
        }
        : {}),
    })
    ctrl.beforeLaunchPluginSnapshot = {
      fingerprint: pluginPolicyFingerprint(cached.state),
      report: reportResult,
    }
    for (const problem of reportResult.problems) options.log('[enterprise] ' + problem)
  }

  async function afterRuntimeReady(): Promise<void> {
    if (!active()) return
    const cached = readCache()
    if (cached === undefined) return
    await applyLive(cached.state)
  }

  function startPolling(onRetired: (readiness: Readiness) => void): void {
    if (ctrl.stopped || ctrl.source.kind !== 'server' || !active() || getPollTimer() !== undefined) return
    setOnRetiredCallback(onRetired)
    setRetirementActive()
    let activeTick: Promise<SyncOutcome> | undefined
    let queuedForcedTick: Promise<SyncOutcome> | undefined
    let activeTickForced = false
    let reportingActivity = false

    const handleTerminalSessionError = (error: SessionError): Promise<void> => triggerTerminalSessionError(error)

    const runTick = async (forceReconcile = false): Promise<SyncOutcome> => {
      const current = serverSession()
      if (ctrl.stopped || isRetiredOrRetiring() || current === undefined) {
        await awaitRetiringIfAny()
        return 'unavailable'
      }
      if (!current.isSignedIn()) {
        await triggerMissingSession()
        return 'unavailable'
      }
      const tickStartedAt = Date.now()
      const trigger: DiagnosticsSyncRecord['trigger'] = forceReconcile ? 'manual' : 'auto'
      const emitSync = (
        outcome: SyncOutcome,
        extra?: { revision?: number; httpStatus?: number; errorCode?: string },
      ): void => {
        emitSyncRecord(options, {
          at: new Date().toISOString(),
          trigger,
          outcome,
          durationMs: Math.max(0, Date.now() - tickStartedAt),
          problemCount: knownProblems().length,
          ...(extra?.revision !== undefined ? { revision: extra.revision } : {}),
          ...(extra?.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
          ...(extra?.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
        })
      }
      if (forceReconcile) {
        ctrl.beforeLaunchPluginSnapshot = undefined
        resetPluginRetryBudget()
      }
      try {
        const { state, envelope } = await current.fetchSignedDesiredState()
        if (ctrl.stopped || isRetiredOrRetiring()) {
          await awaitRetiringIfAny()
          return 'unavailable'
        }
        backOnline()
        setLastCheckedAt(Date.now())
        if (state.wipe === true) {
          const callback = getOnRetiredCallback()
          await retireOnce(async () => {
            const reason = zh('你的账号或这台设备已被管理员停用，请联系 IT。', 'Your account or this device has been disabled by your administrator. Please contact IT.')
            await wipe('the server retired this device', { reason, kind: 'retired' })
            callback?.({ kind: 'blocked', title: zh('此设备已停用', 'This device was retired'), reason })
          })
          emitSync('applied', { revision: state.revision })
          return 'applied'
        }
        const outcome = accept(state, 'server', envelope)
        if (!ctrl.tlsCaSynced || outcome === 'accepted') {
          await syncEnterpriseTlsCa(ctrl.source.kind === 'server' ? ctrl.source.enrollment.server : '', ctrl.source.kind === 'server' ? ctrl.source.enrollment.keys : [])
        }
        if (outcome === 'ignored') {
          emitSync('unchanged', { revision: state.revision })
          return 'unchanged'
        }
        await ensureSkillBundles(state)
        const changed = outcome === 'accepted'
        if (changed || (ctrl.lastApplication !== undefined && ctrl.lastApplication.revision < state.revision)) {
          resetPluginRetryBudget()
        }
        let result: SyncOutcome
        if (changed || ctrl.lastApplication === undefined || ctrl.lastApplication.revision < state.revision || (!ctrl.lastApplication.applied && (ctrl.localProblems.length > 0 || hasDuePluginRetry(Date.now())))) {
          result = await applyLive(state)
        } else if (forceReconcile) {
          result = await applyLive(state)
        } else {
          result = await repairLocalDrift(state, false)
        }
        emitSync(result, { revision: state.revision })
        return result
      } catch (error) {
        if (ctrl.stopped || isRetiredOrRetiring()) {
          await awaitRetiringIfAny()
          return 'unavailable'
        }
        const clockSkewNow = error instanceof SessionError && error.code === 'clock_skew' && error.serverTime !== undefined
          ? Math.max(Date.now(), error.serverTime)
          : Date.now()
        if (error instanceof DeviceKeyDecryptionError) {
          await triggerDeviceKeyDecryptionError(error)
        } else if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required' || (error.code === 'clock_skew' && !hasUsableServerCache(clockSkewNow)))) {
          await handleTerminalSessionError(error)
        } else if (
          error instanceof SessionError
          && error.kind === 'network'
          && error.code !== 'clock_skew'
          && isOffline()
          && !hasUsableServerCache(Date.now())
        ) {
          await handleTerminalSessionError(new SessionError(
            'sign-in-required',
            zh('离线宽限期已过期，请重新连接组织服务器。', 'Offline grace period expired; reconnect to the organisation server.'),
            { code: 'offline_expired' },
          ))
        } else {
          wentOffline(error)
          options.log('[enterprise] refresh failed: ' + (error instanceof Error ? error.message : String(error)))
          if (forceReconcile) {
            const cached = readCache()
            if (isServerCacheUsableOffline(cached, Date.now())) {
              await runSerialized(async () => {
                if (ctrl.stopped) return
                const repaired = applyLocalFiles(cached.state)
                const localChanged = JSON.stringify(ctrl.localProblems) !== JSON.stringify(repaired.problems)
                ctrl.localProblems = [...repaired.problems]
                syncProblems()
                if (repaired.changed || localChanged) {
                  options.onStatusChanged?.()
                }
              })
            }
          }
        }
        emitSync('failed', {
          httpStatus: error instanceof SessionError ? error.httpStatus : undefined,
          errorCode: error instanceof SessionError ? (error.code ?? error.kind) : (error instanceof Error ? error.name : 'error'),
        })
        return 'failed'
      }
    }
    const tick = (forceReconcile = false): Promise<SyncOutcome> => {
      if (activeTick !== undefined) {
        if (!forceReconcile || activeTickForced) return activeTick
        queuedForcedTick ??= activeTick.then(() => {
          queuedForcedTick = undefined
          return tick(true)
        })
        return queuedForcedTick
      }
      activeTickForced = forceReconcile
      const runningTick = runTick(forceReconcile).finally(() => {
        activeTick = undefined
        if (getActiveTickPromise() === runningTick) setActiveTickPromise(undefined)
        activeTickForced = false
      })
      activeTick = runningTick
      setActiveTickPromise(runningTick)
      return runningTick
    }
    setPollTick(tick)
    const timer = setInterval(() => { void tick() }, options.pollIntervalMs ?? POLL_INTERVAL_MS)
    timer.unref()
    setPollTimer(timer)
    const activityInterval = options.activityIntervalMs ?? ACTIVITY_REPORT_INTERVAL_MS
    const checkPeriod = Math.min(ACTIVITY_CHECK_INTERVAL_MS, activityInterval)
    const actTimer = setInterval(() => {
      if (ctrl.stopped || isRetiredOrRetiring() || getScreenLocked() || getSuspended() || reportingActivity || getActiveActivityReportPromise() !== undefined) return
      const current = serverSession()
      if (current === undefined) return
      const signedIn = current.isSignedIn()
      if (signedIn && Date.now() - getLastActivityReportedAt() < activityInterval) return
      const activityTask = (async () => {
        if (!signedIn) {
          await triggerMissingSession()
          return
        }
        reportingActivity = true
        try {
          if (options.isSystemLocked?.() === true) return
          const idleSeconds = options.systemIdleSeconds?.()
          const systemActive = idleSeconds !== undefined && idleSeconds < SYSTEM_IDLE_ACTIVE_THRESHOLD_S
          const interactedRecently = getLastInteractionAt() > getLastActivityReportedAt()
          if (!systemActive && !interactedRecently) return
          await current.reportActivity()
          setLastActivityReportedAt(Date.now())
        } catch (error) {
          if (error instanceof DeviceKeyDecryptionError) {
            await triggerDeviceKeyDecryptionError(error)
          } else if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
            await handleTerminalSessionError(error)
          }
        } finally {
          reportingActivity = false
        }
      })().finally(() => {
        if (getActiveActivityReportPromise() === activityTask) {
          setActiveActivityReportPromise(undefined)
        }
      })
      setActiveActivityReportPromise(activityTask)
    }, checkPeriod)
    actTimer.unref()
    setActivityTimer(actTimer)
    const runningWatch = watchLoop(tick, handleTerminalSessionError).finally(() => {
      if (getWatchLoopPromise() === runningWatch) setWatchLoopPromise(undefined)
    })
    setWatchLoopPromise(runningWatch)
  }

  async function checkNow(): Promise<SyncOutcome> {
    if (isRetiredOrRetiring()) {
      await awaitRetiringIfAny()
      return 'unavailable'
    }
    if (ctrl.stopped) return 'unavailable'
    if (ctrl.source.kind === 'file' && active()) {
      const startedAt = Date.now()
      ctrl.beforeLaunchPluginSnapshot = undefined
      resetPluginRetryBudget()
      const refreshed = loadManagedSource(options.managedDir, root)
      ctrl.source = refreshed
      if (refreshed.kind === 'invalid') {
        ctrl.localProblems = [invalidSourceProblem()]
        ctrl.pluginProblems = []
        syncProblems()
        options.onStatusChanged?.()
        emitSyncRecord(options, { at: new Date().toISOString(), trigger: 'manual', outcome: 'failed', durationMs: Math.max(0, Date.now() - startedAt), errorCode: 'invalid_managed_source', problemCount: knownProblems().length })
        return 'failed'
      }
      if (refreshed.kind === 'file') {
        if (refreshed.state.wipe === true) {
          await wipe('the managed file asks for removal', {
            reason: zh('IT 管理员已移除这台设备的企业配置。', 'Your IT administrator removed the organisation configuration from this device.'),
            kind: 'retired',
          })
          options.onStatusChanged?.()
          emitSyncRecord(options, { at: new Date().toISOString(), trigger: 'manual', outcome: 'unavailable', durationMs: Math.max(0, Date.now() - startedAt), revision: refreshed.state.revision, problemCount: knownProblems().length })
          return 'unavailable'
        }
        const outcome = accept(refreshed.state, 'file')
        if (outcome === 'ignored') {
          emitSyncRecord(options, { at: new Date().toISOString(), trigger: 'manual', outcome: 'unchanged', durationMs: Math.max(0, Date.now() - startedAt), revision: refreshed.state.revision, problemCount: knownProblems().length })
          return 'unchanged'
        }
        const applied = await applyLive(refreshed.state)
        emitSyncRecord(options, { at: new Date().toISOString(), trigger: 'manual', outcome: applied, durationMs: Math.max(0, Date.now() - startedAt), revision: refreshed.state.revision, problemCount: knownProblems().length })
        return applied
      }
      return 'unavailable'
    }
    if (ctrl.source.kind === 'server' && active() && serverSession()?.isSignedIn() !== true) {
      await triggerMissingSession()
      return 'unavailable'
    }
    const tick = getPollTick()
    if (tick === undefined) {
      ctrl.beforeLaunchPluginSnapshot = undefined
      resetPluginRetryBudget()
      return 'unavailable'
    }
    return tick(true)
  }

  return { beforeLaunch, afterRuntimeReady, startPolling, checkNow }
}
