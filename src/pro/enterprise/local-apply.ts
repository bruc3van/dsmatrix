import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { API, canonicalJson, MAX_SKILL_BUNDLE_BYTES, validateDesiredState, verifyDocument, verifyEnterpriseTlsCaBundle, type DesiredState, type PublicKeyRecord } from '@dsmatrix/protocol'
import {
  applyDesiredState,
  DENIAL_LOG_FILE,
  DESKTOP_PROFILE,
  isPluginPolicySatisfied,
  planPluginSync,
  pluginRegistries,
  readLocalInstalledPlugins,
  removeManagedConfiguration,
  removeManagedPlugins,
  syncManagedPluginsDetailed,
  type PluginSyncFailure,
} from '@dsmatrix/runtime-reconciler'
import { readJsonCapped } from './bounded-fetch.ts'
import {
  readDirSafe,
  type ActiveEnterpriseCa,
  type CachedState,
  type ControllerBaseDeps,
} from './controller-types.ts'
import { pluginPolicyFingerprint } from './plugin-scheduler.ts'
import { LOCAL_SESSION_FILE, SessionError } from './server-session.ts'
import {
  createNodeCaFetch,
  ENTERPRISE_CA_FILE,
  removeUserEnterpriseCa,
  resolveActiveEnterpriseCa,
  writeUserEnterpriseCa,
} from './tls-ca.ts'

export interface LocalApplyDeps extends Pick<
  ControllerBaseDeps,
  | 'root'
  | 'statePath'
  | 'retiredNoticePath'
  | 'personalChoicePath'
  | 'lockedOverlayFile'
  | 'skillBlobsDir'
  | 'options'
  | 'state'
  | 'pluginScheduler'
  | 'zh'
  | 'errorDetail'
  | 'active'
  | 'dshHome'
  | 'serverSession'
  | 'currentDeviceId'
  | 'syncProblems'
  | 'runSerialized'
  | 'stop'
  | 'report'
  | 'triggerTerminalSessionError'
> {
  readonly uploadDenials: () => Promise<void>
  readonly getDenialUploadInFlight: () => Promise<void> | undefined
}

export function createLocalApply(deps: LocalApplyDeps) {
  const {
    root,
    statePath,
    retiredNoticePath,
    personalChoicePath,
    lockedOverlayFile,
    skillBlobsDir,
    options,
    state: ctrl,
    pluginScheduler,
    errorDetail,
    active,
    dshHome,
    serverSession,
    currentDeviceId,
    syncProblems,
    runSerialized,
    stop,
    report,
    triggerTerminalSessionError,
    uploadDenials,
    getDenialUploadInFlight,
  } = deps

  const resetPluginRetryBudget = (): void => { pluginScheduler.reset() }
  const pruneStalePluginRetries = (plan: Parameters<typeof pluginScheduler.pruneStale>[0], includeGlobal = false): void => {
    pluginScheduler.pruneStale(plan, includeGlobal)
  }
  const isRetryBlocked = (operation: 'install' | 'remove', name: string, spec: string, now: number): boolean =>
    pluginScheduler.isBlocked(operation, name, spec, now)
  const recordPluginSyncOutcome = (
    attempted: { install: Array<{ name: string; spec: string }>; remove: string[] },
    failures: readonly PluginSyncFailure[],
    now: number,
  ): PluginSyncFailure[] => pluginScheduler.recordOutcome(attempted, failures, now)

  function stateFileStamp(): string | undefined {
    try {
      const info = statSync(statePath, { bigint: true })
      return `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`
    } catch {
      return undefined
    }
  }

  function stateContentHash(state: DesiredState): string {
    return createHash('sha256').update(canonicalJson({ ...state, issuedAt: '' })).digest('hex')
  }

  function readCache(): CachedState | undefined {
    const stamp = stateFileStamp()
    if (stamp === undefined) {
      ctrl.cacheMemo = undefined
      return undefined
    }
    if (ctrl.cacheMemo !== undefined && ctrl.cacheMemo.stamp === stamp) {
      return ctrl.cacheMemo.value
    }
    try {
      const cached = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<CachedState>
      if (typeof cached.receivedAt !== 'number' || (cached.source !== 'file' && cached.source !== 'server')) {
        ctrl.cacheMemo = undefined
        return undefined
      }
      if (ctrl.source.kind === 'server' && cached.source !== 'server') {
        ctrl.cacheMemo = undefined
        return undefined
      }
      let rawState: unknown = cached.state
      let verifiedEnvelope: unknown
      if (ctrl.source.kind === 'server') {
        const verified = verifyDocument(cached.envelope, ctrl.source.enrollment.keys)
        if (!verified.ok) {
          ctrl.cacheMemo = undefined
          return undefined
        }
        verifiedEnvelope = cached.envelope
        rawState = verified.value
      }
      const state = validateDesiredState(rawState)
      if (!state.ok) {
        ctrl.cacheMemo = undefined
        return undefined
      }
      if (ctrl.source.kind === 'server' && state.value.organization.id !== ctrl.source.enrollment.organization.id) {
        ctrl.cacheMemo = undefined
        return undefined
      }
      const value: CachedState = {
        receivedAt: cached.receivedAt,
        source: cached.source,
        state: state.value,
        ...(typeof cached.contentHash === 'string' ? { contentHash: cached.contentHash } : {}),
        ...(verifiedEnvelope !== undefined ? { envelope: verifiedEnvelope } : {}),
      }
      ctrl.cacheMemo = { stamp, value }
      return value
    } catch {
      ctrl.cacheMemo = undefined
      return undefined
    }
  }

  function writeCache(state: DesiredState, from: 'file' | 'server', contentHash: string, envelope?: unknown): void {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const temporary = statePath + '.' + String(process.pid) + '.tmp'
    const receivedAt = Date.now()
    const payload: CachedState = {
      receivedAt,
      source: from,
      state,
      contentHash,
      ...(from === 'server' && envelope !== undefined ? { envelope } : {}),
    }
    // The document can carry credentials; the cache is private to this user.
    writeFileSync(temporary, JSON.stringify(payload) + '\n', { mode: 0o600 })
    renameSync(temporary, statePath)
    const stamp = stateFileStamp()
    ctrl.cacheMemo = stamp !== undefined ? { stamp, value: payload } : undefined
  }

  /**
   * Cache a fetched document unless it is older than what this source already
   * holds. `ignored` means the cache was left alone — callers must not apply
   * the rejected document to disk.
   */
  function accept(state: DesiredState, from: 'file' | 'server', envelope?: unknown): 'accepted' | 'unchanged' | 'ignored' {
    const cached = readCache()
    if (cached !== undefined && cached.source === from && cached.state.organization.id === state.organization.id
      && state.revision < cached.state.revision) {
      options.log('[enterprise] ignored revision ' + String(state.revision) + ' older than ' + String(cached.state.revision))
      return 'ignored'
    }
    const incomingHash = stateContentHash(state)
    const cachedHash = cached === undefined
      ? undefined
      : (cached.contentHash ?? stateContentHash(cached.state))
    if (cached !== undefined && cached.contentHash === undefined) {
      cached.contentHash = cachedHash
    }
    const changed = cached === undefined || cachedHash !== incomingHash
    const now = Date.now()
    if (changed || cached === undefined || cached.source !== from || now - cached.receivedAt >= 5 * 60_000 || (from === 'server' && envelope !== undefined && cached.envelope === undefined)) {
      writeCache(state, from, incomingHash, envelope)
    }
    if (state.allowPersonal === false) rmSync(personalChoicePath, { force: true })
    return changed ? 'accepted' : 'unchanged'
  }

  interface RetiredNotice { reason: string; kind: 'retired' | 'sign-in-required'; code?: string }

  function readRetiredNotice(): RetiredNotice | undefined {
    try {
      const parsed = JSON.parse(readFileSync(retiredNoticePath, 'utf8')) as Partial<RetiredNotice> | null
      if (typeof parsed?.reason !== 'string' || parsed.reason === '') return undefined
      if (parsed.kind !== 'retired' && parsed.kind !== 'sign-in-required') return undefined
      return { reason: parsed.reason, kind: parsed.kind, ...(typeof parsed.code === 'string' && parsed.code !== '' ? { code: parsed.code } : {}) }
    } catch {
      return undefined
    }
  }

  function writeRetiredNotice(reason: string, kind: 'retired' | 'sign-in-required', code?: string): void {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const temporary = retiredNoticePath + '.' + String(process.pid) + '.tmp'
    const payload: RetiredNotice = { reason, kind, ...(code !== undefined && code !== '' ? { code } : {}) }
    writeFileSync(temporary, JSON.stringify(payload) + '\n', { mode: 0o600 })
    renameSync(temporary, retiredNoticePath)
  }

  function clearRetiredNotice(): void {
    rmSync(retiredNoticePath, { force: true })
  }

  /** Remove everything this organisation put on the machine. */
  async function wipe(reason: string, notice?: RetiredNotice): Promise<void> {
    stop()
    const inFlightDenialUpload = getDenialUploadInFlight()
    if (inFlightDenialUpload !== undefined) {
      await Promise.allSettled([inFlightDenialUpload])
    }
    await runSerialized(async () => {
      options.log('[enterprise] removing managed configuration: ' + reason)
      if (options.beforeWipe !== undefined) {
        await options.beforeWipe().catch((error: unknown) => {
          options.log('[enterprise] beforeWipe hook failed (Host may still hold knowledge file locks): ' + errorDetail(error))
        })
      }
      const cached = readCache()
      const pluginProblems = await removeManagedPlugins(dshHome(), options.runPluginCommand, {
        targetProfile: DESKTOP_PROFILE,
        chinese: options.chinese,
        registries: cached === undefined ? [] : pluginRegistries(cached.state),
      }).catch((error: unknown) => [errorDetail(error)])
      for (const problem of pluginProblems) options.log('[enterprise] ' + problem)
      const runtimeHome = dshHome()
      removeManagedConfiguration({ dshHome: runtimeHome, targetProfile: DESKTOP_PROFILE, lockedOverlayPath: lockedOverlayFile })
      const remainingDenialUpload = getDenialUploadInFlight()
      if (remainingDenialUpload !== undefined) {
        await Promise.allSettled([remainingDenialUpload])
      }
      rmSync(join(runtimeHome, DENIAL_LOG_FILE), { force: true })
      rmSync(join(runtimeHome, DENIAL_LOG_FILE + '.sending'), { force: true })
      rmSync(join(runtimeHome, DENIAL_LOG_FILE + '.lock'), { force: true })
      const denialBatchPrefix = `${DENIAL_LOG_FILE}.`
      for (const entry of readDirSafe(runtimeHome)) {
        if (entry.startsWith(denialBatchPrefix) && entry.endsWith('.sending')) {
          rmSync(join(runtimeHome, entry), { force: true })
        }
      }
      for (const spoolDir of [dshHome(), options.clientHome]) {
        rmSync(join(spoolDir, 'session-catalog-pending.json'), { force: true })
        if (existsSync(spoolDir)) {
          try {
            for (const entry of readdirSync(spoolDir)) {
              if (entry.startsWith('.session-catalog-pending.') && entry.endsWith('.tmp')) {
                rmSync(join(spoolDir, entry), { force: true })
              }
            }
          } catch (_cleanupSpoolErr) {
            // Best-effort cleanup of leftover session catalog temp spool files.
          }
        }
      }
      rmSync(statePath, { force: true })
      rmSync(skillBlobsDir, { recursive: true, force: true })
      ctrl.cacheMemo = undefined
      rmSync(join(options.clientHome, 'runtimes', 'custom-agent'), { recursive: true, force: true })
      if (notice !== undefined) writeRetiredNotice(notice.reason, notice.kind, notice.code)
      else clearRetiredNotice()
      ctrl.lastPluginFailures = []
      ctrl.manualPluginErrors.clear()
      const current = serverSession()
      if (current !== undefined) {
        await current.signOut()
        current.forgetDevice()
      } else {
        rmSync(join(root, LOCAL_SESSION_FILE), { force: true })
        rmSync(join(root, 'device.json'), { force: true })
      }
    })
  }

  function activeEnterpriseCa(): ActiveEnterpriseCa | undefined {
    if (!active() || ctrl.source.kind !== 'server') return undefined
    const resolved = resolveActiveEnterpriseCa(options.managedDir, root)
    if (resolved === undefined || 'invalid' in resolved) return undefined
    return {
      serverOrigin: new URL(ctrl.source.enrollment.server).origin,
      ...resolved,
    }
  }

  function managedUpdateTrust(): { serverOrigin: string; organizationId: string; keys: readonly PublicKeyRecord[]; minRevision?: number } | undefined {
    if (!active() || ctrl.source.kind !== 'server') return undefined
    const cached = readCache()
    return {
      serverOrigin: new URL(ctrl.source.enrollment.server).origin,
      organizationId: ctrl.source.enrollment.organization.id,
      keys: ctrl.source.enrollment.keys,
      ...(cached !== undefined ? { minRevision: cached.state.revision } : {}),
    }
  }

  

  async function syncEnterpriseTlsCa(serverOrigin: string, keys: readonly PublicKeyRecord[]): Promise<void> {
    if (activeEnterpriseCa()?.source === 'managed') {
      ctrl.tlsCaSynced = true
      return
    }
    const ca = options.fetchImpl === undefined ? activeEnterpriseCa() : undefined
    const fetcher = options.fetchImpl ?? (ca !== undefined ? createNodeCaFetch(ca.pem) : fetch)
    try {
      const response = await fetcher(new URL(API.tlsCa, serverOrigin), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      })
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined)
        const userCaPath = join(root, ENTERPRISE_CA_FILE)
        if (existsSync(userCaPath)) {
          removeUserEnterpriseCa(root)
          options.onTlsCaChanged?.(activeEnterpriseCa())
        }
        ctrl.tlsCaSynced = true
        return
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return
      }
      const body = await readJsonCapped(response, 512 * 1024, '/v1/tls-ca').catch(() => undefined)
      const verified = verifyEnterpriseTlsCaBundle(body, {
        expectedServerOrigin: serverOrigin,
        pinnedKeys: keys,
      })
      if (!verified.ok) {
        options.log(`[enterprise] ignored invalid /v1/tls-ca response: ${verified.path} ${verified.reason}`)
        return
      }
      const userCaPath = join(root, ENTERPRISE_CA_FILE)
      const existing = existsSync(userCaPath) ? readFileSync(userCaPath, 'utf8') : undefined
      if (existing !== verified.value.caPem) {
        writeUserEnterpriseCa(root, verified.value.caPem)
        options.onTlsCaChanged?.(activeEnterpriseCa())
      }
      ctrl.tlsCaSynced = true
    } catch (err) {
      options.log('[enterprise] /v1/tls-ca sync skipped: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  function applyLocalFiles(state: DesiredState) {
    const nodeOpts = options.desktopNodeOptions?.()
    const allowRemoteDispatch = nodeOpts?.allowRemoteDispatch === true
    const computerNodeMode = nodeOpts?.computerNodeMode === true
    const isEverydayRemoteDesktop = allowRemoteDispatch && !computerNodeMode
    const devId = currentDeviceId()
    const enableRemoteApproval = allowRemoteDispatch || computerNodeMode || state.cua?.mode === 'approval-required'
    return applyDesiredState(state, {
      dshHome: dshHome(),
      targetProfile: DESKTOP_PROFILE,
      clientHome: options.clientHome,
      lockedOverlayPath: lockedOverlayFile,
      skillBlobsDir,
      policyPluginAvailable: options.policyPluginAvailable(),
      enterpriseHostAvailable: options.enterpriseHostPluginAvailable?.() ?? false,
      ...(isEverydayRemoteDesktop ? { forceCuaApprovalRequired: true, enableCuaAnimations: true } : {}),
      ...(enableRemoteApproval ? { remoteApprovalConfig: { enabled: true, ...(devId !== undefined ? { deviceId: devId } : {}) } } : {}),
      enterpriseHostConfig: {
        scheduleSync: {
          enabled: state.schedule?.personalEnabled !== false,
          ...(devId !== undefined ? { sourceDeviceId: devId } : {}),
        },
        hostSessionRunner: {
          enabled: true,
        },
      },
      ...ctrl.source.kind === 'server' && {
        serverUrl: ctrl.source.enrollment.server,
        organizationId: ctrl.source.enrollment.organization.id,
      },
      chinese: options.chinese,
    })
  }

  function reapplyLocalFiles(): { changed: boolean } {
    const cached = readCache()
    if (cached === undefined) return { changed: false }
    const res = applyLocalFiles(cached.state)
    return { changed: res.changed }
  }

  const inFlightSkillBundles = new Map<string, Promise<void>>()
  const verifiedSkillBlobs = new Map<string, { ino: bigint; size: bigint; mtimeNs: bigint }>()
  const MAX_SKILL_BLOB_FILE_BYTES = BigInt(MAX_SKILL_BUNDLE_BYTES + 2 * 1024 * 1024)

  async function ensureSkillBundles(state: DesiredState): Promise<void> {
    const needed = [...new Set(
      (state.skills ?? [])
        .map(skill => skill.bundle?.sha256)
        .filter((sha): sha is string => typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha)),
    )]
    const neededSet = new Set(needed)
    const pruneUnusedBlobs = (): void => {
      for (const sha of verifiedSkillBlobs.keys()) {
        if (!neededSet.has(sha)) verifiedSkillBlobs.delete(sha)
      }
      if (!existsSync(skillBlobsDir)) return
      const keep = new Set(needed.map(sha => sha + '.json'))
      for (const entry of readDirSafe(skillBlobsDir)) {
        if (entry.endsWith('.json') && !keep.has(entry)) {
          try {
            rmSync(join(skillBlobsDir, entry), { force: true })
          } catch (_pruneErr) {
            // Best-effort pruning of unused skill blobs must not fail sync or startup.
          }
        }
      }
    }
    if (needed.length === 0) {
      pruneUnusedBlobs()
      return
    }
    const current = serverSession()
    if (current === undefined || !current.isSignedIn()) return
    mkdirSync(skillBlobsDir, { recursive: true, mode: 0o700 })
    const missing: string[] = []
    for (const sha of needed) {
      const target = join(skillBlobsDir, sha + '.json')
      let info: { isSymbolicLink(): boolean; isFile(): boolean; ino: bigint; size: bigint; mtimeNs: bigint }
      try {
        info = lstatSync(target, { bigint: true })
      } catch {
        verifiedSkillBlobs.delete(sha)
        missing.push(sha)
        continue
      }
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SKILL_BLOB_FILE_BYTES) {
        verifiedSkillBlobs.delete(sha)
        missing.push(sha)
        continue
      }
      const cached = verifiedSkillBlobs.get(sha)
      if (cached !== undefined && cached.ino === info.ino && cached.size === info.size && cached.mtimeNs === info.mtimeNs) {
        continue
      }
      try {
        const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
          || createHash('sha256').update(canonicalJson(parsed)).digest('hex') !== sha) {
          verifiedSkillBlobs.delete(sha)
          missing.push(sha)
        } else {
          verifiedSkillBlobs.set(sha, { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs })
        }
      } catch {
        verifiedSkillBlobs.delete(sha)
        missing.push(sha)
      }
    }
    const fetchOneBundle = (sha: string): Promise<void> => {
      const existing = inFlightSkillBundles.get(sha)
      if (existing !== undefined) return existing
      const task = (async () => {
        const files = await current.fetchSkillBundle(sha)
        const target = join(skillBlobsDir, sha + '.json')
        const tmp = `${target}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
        try {
          writeFileSync(tmp, JSON.stringify(files), { mode: 0o600 })
          renameSync(tmp, target)
          try {
            const info = lstatSync(target, { bigint: true })
            if (!info.isSymbolicLink() && info.isFile()) {
              verifiedSkillBlobs.set(sha, { ino: info.ino, size: info.size, mtimeNs: info.mtimeNs })
            }
          } catch {
            verifiedSkillBlobs.delete(sha)
          }
        } catch (err) {
          rmSync(tmp, { force: true })
          throw err
        }
      })().finally(() => {
        inFlightSkillBundles.delete(sha)
      })
      inFlightSkillBundles.set(sha, task)
      return task
    }
    const CONCURRENCY = Math.min(3, missing.length)
    let cursor = 0
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (cursor < missing.length) {
        const sha = missing[cursor++]
        if (sha === undefined) break
        try {
          await fetchOneBundle(sha)
        } catch (error) {
          if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
            void triggerTerminalSessionError(error)
            break
          }
          options.log('[enterprise] failed to fetch skill bundle ' + sha.slice(0, 12) + ': ' + (error instanceof Error ? error.message : String(error)))
        }
      }
    }))
    pruneUnusedBlobs()
  }

  async function resolveHostedPluginRegistries(state: DesiredState): Promise<ReadonlyMap<string, string>> {
    if (!active() || state.plugins?.registry?.includes('/v1/market/') !== true) return new Map()
    const current = serverSession()
    if (current === undefined || !current.isSignedIn()) return new Map()
    const items = await current.listPlugins().catch(() => undefined)
    if (!items) return new Map()
    const out = new Map<string, string>()
    for (const item of items) {
      if (item.sourceType === 'hosted' && typeof item.registry === 'string' && item.registry !== '') {
        out.set(item.name, item.registry)
      }
    }
    return out
  }

  /** Apply a document to the serving runtime's files, then its plugin packages (caller must hold `runSerialized`). */
  async function applyLiveUnlocked(state: DesiredState): Promise<'applied' | 'partial' | 'unavailable'> {
    if (ctrl.stopped) return 'unavailable'
    const result = applyLocalFiles(state)
    const currentFingerprint = pluginPolicyFingerprint(state)
    if (currentFingerprint !== ctrl.lastPluginPolicyFingerprint) {
      resetPluginRetryBudget()
      ctrl.lastPluginPolicyFingerprint = currentFingerprint
    }
    const consumedLaunchSnapshot = ctrl.beforeLaunchPluginSnapshot?.fingerprint === currentFingerprint
      ? ctrl.beforeLaunchPluginSnapshot.report
      : undefined
    ctrl.beforeLaunchPluginSnapshot = undefined
    const now = Date.now()
    const plan = planPluginSync(state, dshHome(), DESKTOP_PROFILE)
    let combinedFailures: PluginSyncFailure[]
    if (consumedLaunchSnapshot !== undefined) {
      combinedFailures = recordPluginSyncOutcome(plan, consumedLaunchSnapshot.failures, now)
    } else {
      pruneStalePluginRetries(plan, true)
      const skipInstallNames = new Set(
        plan.install.filter(item => isRetryBlocked('install', item.name, item.spec, now)).map(item => item.name),
      )
      const skipRemoveNames = new Set(
        plan.remove.filter(name => isRetryBlocked('remove', name, name, now)).map(name => name),
      )
      const hostedMap = plan.install.some(item => !skipInstallNames.has(item.name))
        ? await resolveHostedPluginRegistries(state)
        : new Map<string, string>()
      const reportResult = await syncManagedPluginsDetailed(state, dshHome(), options.runPluginCommand, {
        targetProfile: DESKTOP_PROFILE,
        chinese: options.chinese,
        registries: pluginRegistries(state),
        ...(hostedMap.size > 0
          ? {
            registriesForPlugin: (name: string) => {
              const url = hostedMap.get(name)
              return url !== undefined ? [url] : undefined
            },
          }
          : {}),
        skipInstallNames,
        skipRemoveNames,
      })
      if (ctrl.stopped) return 'unavailable'
      const attempted = {
        install: plan.install.filter(item => !skipInstallNames.has(item.name)),
        remove: plan.remove.filter(name => !skipRemoveNames.has(name)),
      }
      combinedFailures = recordPluginSyncOutcome(attempted, reportResult.failures, Date.now())
    }
    if (ctrl.stopped) return 'unavailable'
    const failedNames = new Set(combinedFailures.map(f => f.name).filter(Boolean))
    const installedAfterSync = readLocalInstalledPlugins(dshHome(), DESKTOP_PROFILE)
    const requiredPolicies = new Map((state.plugins?.required ?? []).map(p => [p.name, p]))
    for (const errName of [...ctrl.manualPluginErrors.keys()]) {
      if (failedNames.has(errName)) {
        ctrl.manualPluginErrors.delete(errName)
        continue
      }
      const req = requiredPolicies.get(errName)
      const local = installedAfterSync.get(errName)
      const isSatisfied = req !== undefined
        ? isPluginPolicySatisfied(req, local)
        : (local?.version !== undefined && local.active)
      if (isSatisfied) ctrl.manualPluginErrors.delete(errName)
    }
    ctrl.localProblems = [...result.problems]
    ctrl.lastPluginFailures = [...combinedFailures]
    ctrl.pluginProblems = combinedFailures.map(f => f.message)
    syncProblems()
    ctrl.lastApplication = { revision: state.revision, applied: ctrl.problems.length === 0 }
    for (const problem of ctrl.problems) options.log('[enterprise] ' + problem)
    await report(state, ctrl.problems.length === 0 ? 'applied' : 'partial')
    await uploadDenials()
    options.onStatusChanged?.()
    return ctrl.problems.length === 0 ? 'applied' : 'partial'
  }

  /** Apply a document to the serving runtime's files, then its plugin packages. */
  async function applyLive(state: DesiredState): Promise<'applied' | 'partial' | 'unavailable'> {
    return runSerialized(() => applyLiveUnlocked(state))
  }

  /** Heal local patch/bundle/credential/skill/plugin drift even when revision did not change. */
  async function repairLocalDrift(state: DesiredState, forcePluginSync: boolean): Promise<'applied' | 'partial' | 'unchanged' | 'unavailable'> {
    return runSerialized(async () => {
      if (ctrl.stopped) return 'unavailable'
      if (forcePluginSync) resetPluginRetryBudget()
      const now = Date.now()
      const hasManifest = existsSync(join(dshHome(), 'profiles', DESKTOP_PROFILE, 'package.json'))
      if (hasManifest) {
        const plan = planPluginSync(state, dshHome(), DESKTOP_PROFILE)
        pruneStalePluginRetries(plan, forcePluginSync)
        const hasRunnablePluginWork = plan.install.some(item => !isRetryBlocked('install', item.name, item.spec, now))
          || plan.remove.some(name => !isRetryBlocked('remove', name, name, now))
        if (hasRunnablePluginWork) {
          return await applyLiveUnlocked(state)
        }
        if (plan.install.length === 0 && plan.remove.length === 0) {
          resetPluginRetryBudget()
        }
      } else if (forcePluginSync) {
        resetPluginRetryBudget()
      }
      const result = applyLocalFiles(state)
      const localChanged = JSON.stringify(ctrl.localProblems) !== JSON.stringify(result.problems)
      const nextFailures = pluginScheduler.allFailures()
      const nextPluginProblems = nextFailures.map(f => f.message)
      const pluginChanged = JSON.stringify(ctrl.pluginProblems) !== JSON.stringify(nextPluginProblems)
      ctrl.lastPluginFailures = nextFailures
      ctrl.pluginProblems = nextPluginProblems
      if (!result.changed && !localChanged && !pluginChanged) {
        return 'unchanged'
      }
      ctrl.localProblems = [...result.problems]
      syncProblems()
      ctrl.lastApplication = { revision: state.revision, applied: ctrl.problems.length === 0 }
      for (const problem of ctrl.problems) options.log('[enterprise] ' + problem)
      await report(state, ctrl.problems.length === 0 ? 'applied' : 'partial')
      await uploadDenials()
      options.onStatusChanged?.()
      return ctrl.problems.length === 0 ? 'applied' : 'partial'
    })
  }

  return {
    readCache,
    writeCache,
    accept,
    readRetiredNotice,
    writeRetiredNotice,
    clearRetiredNotice,
    wipe,
    activeEnterpriseCa,
    managedUpdateTrust,
    syncEnterpriseTlsCa,
    applyLocalFiles,
    reapplyLocalFiles,
    ensureSkillBundles,
    resolveHostedPluginRegistries,
    applyLiveUnlocked,
    applyLive,
    repairLocalDrift,
  }
}
