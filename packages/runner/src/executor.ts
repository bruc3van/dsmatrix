/**
 * Isolated single-run headless executor for `@dsmatrix/runner`.
 * Creates a `0o700` transient `<runRoot>/<runId>/{dsh-home,client-home,work}` directory,
 * verifies signed DesiredState, populates read-only Skill CAS cache, starts a local control
 * bridge, reconciles `targetProfile: 'headless'`, signs HMAC plugin policy, spawns `dsh`
 * (or custom spawnSpec), monitors JSONL stdout + heartbeat/timeout cancellation, and
 * removes the entire run directory safely via `lstatSync` + `unlinkSync` before returning.
 */

import { spawn } from 'node:child_process'
import { createHmac, createPrivateKey, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import {
  API,
  createDeviceProof,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  RUNNER_ID_HEADER,
  RUNNER_LEASE_HEADER,
  RUNNER_PROOF_HEADER,
  validateDesiredState,
  verifyDocument,
  type DesiredState,
  type PublicKeyRecord,
  type RunnerCompleteRequest,
  type RunnerCompleteResponse,
  type RunnerHeartbeatResponse,
  type RunnerLeasedRun,
} from '@dsmatrix/protocol'
import { redactAndCapReplyText } from './reply-extract.ts'
import {
  applyDesiredState,
  LOCKED_OVERLAY_FILENAME,
  LOCKED_PATCH_IDS,
  PLUGIN_MARKET_BUNDLE,
  type BuiltinPluginEntries,
} from '@dsmatrix/runtime-reconciler'
import { buildEffectiveDlpRules, compileDlpEngine } from '@dsmatrix/security-policy/dlp'
import { startControlBridge } from './control-bridge.ts'
import { appendInputAttachmentsToPrompt, downloadRunnerRunInputAttachment, materializeRunInputAttachments } from './input-attachments.ts'
import { createLeaseMonitor, isTerminalLeaseError, RunnerHttpError, submitCompletionWithRetry, type LeaseMonitorHandle } from './lease-guard.ts'
import { rebaseDesiredStateServerOrigin } from './server-origin-rebase.ts'
import { ensureSkillBundlesCached } from './skill-cache.ts'

export interface SpawnSpec {
  command: string
  args: (params: {
    run: RunnerLeasedRun
    dshHome: string
    clientHome: string
    workDir: string
    lockedOverlayPath: string
    permissionMode: string
  }) => string[]
  env?: Record<string, string>
}

export interface ExecuteRunOptions {
  run: RunnerLeasedRun
  runnerId: string
  privateKeyPem: string
  serverUrl: string
  trustedKeys: readonly PublicKeyRecord[]
  runRoot: string
  cacheDir: string
  builtinPlugins?: BuiltinPluginEntries
  pluginManagerGuardPath?: string
  dshBin?: string
  spawnSpec?: SpawnSpec
  heartbeatIntervalMs?: number
  killGraceMs?: number
  leasedAtMono?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export interface ExecuteRunResult {
  runId: string
  dshSessionId?: string
  exitCode: number | null
  exitSignal: string | null
  timedOut: boolean
  cancelled: boolean
  finalReason?: string
  errorSummary?: string
  completion?: RunnerCompleteResponse
  completionStatus?: 'delivered' | 'pending_confirmation' | 'lease_lost' | 'skipped'
  completionError?: string
  skillCacheHits: number
  skillCacheFetched: number
}

function makeWritableBestEffort(targetPath: string, isDir: boolean): void {
  const apply = (): void => chmodSync(targetPath, isDir ? 0o700 : 0o600)
  try {
    apply()
  } catch (_chmodErr) {
    // Ignore permission errors on read-only or virtual filesystem entries during cleanup.
  }
}

function unlinkSymlinkOrJunction(linkPath: string): void {
  try {
    unlinkSync(linkPath)
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : ''
    if (code === 'EPERM' || code === 'EISDIR' || code === 'ERR_FS_EISDIR') {
      rmdirSync(linkPath)
      return
    }
    throw err
  }
}

export function cleanupRunDirectory(runDir: string): void {
  const removeRecursive = (current: string): void => {
    let st
    try {
      st = lstatSync(current)
    } catch (_missing) {
      // Entry disappeared concurrently during cleanup.
      return
    }
    if (st.isSymbolicLink()) {
      unlinkSymlinkOrJunction(current)
      return
    }
    if (!st.isDirectory()) {
      makeWritableBestEffort(current, false)
      unlinkSync(current)
      return
    }
    makeWritableBestEffort(current, true)
    for (const name of readdirSync(current)) {
      removeRecursive(join(current, name))
    }
    try {
      rmdirSync(current)
    } catch (_rmdirErr) {
      rmSync(current, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
  try {
    removeRecursive(runDir)
  } catch (_cleanupErr) {
    // Transient Windows EBUSY/EPERM should not overwrite the primary execution result.
  }
}

export function pruneStaleRunDirectories(
  runRoot: string,
  options?: { activeRunIds?: ReadonlySet<string> },
): number {
  if (!existsSync(runRoot)) return 0
  let entries: string[]
  try {
    entries = readdirSync(runRoot)
  } catch (_readDirErr) {
    // Run root disappeared or is unreadable during startup sweep.
    return 0
  }
  let removed = 0
  for (const name of entries) {
    if (options?.activeRunIds?.has(name) === true) continue
    cleanupRunDirectory(join(runRoot, name))
    removed += 1
  }
  return removed
}

function writeSignedPluginPolicyFile(
  filePath: string,
  state: DesiredState,
  hmacKeyHex: string,
): void {
  const lockedIds = [...LOCKED_PATCH_IDS]
  if ((state.mcp?.length ?? 0) > 0 && !lockedIds.includes('mcp-manager')) {
    lockedIds.push('mcp-manager')
  }
  const required = (state.plugins?.required ?? [])
    .filter((plugin) => plugin.policy === undefined || plugin.policy === 'exact' || plugin.policy === 'min')
    .map((plugin) => plugin.name)
  if ((state.plugins?.indexes?.length ?? 0) > 0 && !required.includes(PLUGIN_MARKET_BUNDLE)) {
    required.push(PLUGIN_MARKET_BUNDLE)
  }
  const blocked = [...(state.plugins?.blocked ?? [])]
  const canonical = JSON.stringify({ available: true, blocked, required, lockedIds })
  const hmac = createHmac('sha256', Buffer.from(hmacKeyHex, 'hex')).update(canonical).digest('hex')
  writeFileSync(
    filePath,
    JSON.stringify({ available: true, blocked, required, lockedIds, hmac }, null, 2) + '\n',
    { mode: 0o600 },
  )
}

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return
  const tryGroup = (): void => {
    if (process.platform !== 'win32') {
      process.kill(-pid, signal)
    } else if (signal === 'SIGKILL') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref()
    } else {
      process.kill(pid, signal)
    }
  }
  try {
    tryGroup()
  } catch (_alreadyExited) {
    // Process group already exited before signal delivery.
  }
}

const RUN_ID_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_STDOUT_LINE_CHARS = 256 * 1024
const ERROR_REDACTION_ENGINE = compileDlpEngine(buildEffectiveDlpRules({ enabled: true, action: 'redact' }))
const ERROR_REDACTION_HMAC_KEY = randomBytes(32)
const URL_SECRET_QUERY_RE = /([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|sig|signature)=)[^&\s"'<>]+/gi

const CHILD_ENV_PASSTHROUGH = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  'NODE_PATH', 'LANG', 'LC_ALL', 'VIRTUAL_ENV',
  ...(process.platform === 'win32' ? ['SystemRoot', 'COMSPEC', 'PATHEXT', 'USERPROFILE'] : []),
] as const

export function redactErrorSummary(raw: string): string {
  const trimmed = raw.trim().slice(0, 2000).replace(URL_SECRET_QUERY_RE, '$1[REDACTED]')
  if (trimmed === '') return ''
  const res = ERROR_REDACTION_ENGINE.scanText(trimmed, { hmacKey: ERROR_REDACTION_HMAC_KEY, actionOverride: 'redact' })
  return res.redactedText.slice(0, 1000)
}

function resolveGatewayCredentialName(state: DesiredState): string {
  const providers = Object.values(state.models?.providers ?? {})
  for (const route of providers) {
    if (typeof route.credential === 'string' && route.credential === 'DSMATRIX_ORG_GATEWAY_KEY') {
      return route.credential
    }
  }
  for (const route of providers) {
    if (typeof route.credential === 'string' && route.credential.trim() !== '') {
      return route.credential.trim()
    }
  }
  return 'DSMATRIX_ORG_GATEWAY_KEY'
}

export async function postRunnerSignedJson<T>(params: {
  serverUrl: string
  pathWithQuery: string
  runnerId: string
  privateKeyPem: string
  leaseToken: string
  body: unknown
  fetchImpl: typeof fetch
  signal?: AbortSignal
}): Promise<T> {
  const bodyText = JSON.stringify(params.body)
  const proof = createDeviceProof(createPrivateKey(params.privateKeyPem), 'POST', params.pathWithQuery, Date.now(), bodyText)
  const reqSignal = params.signal !== undefined
    ? AbortSignal.any([params.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000)
  const res = await params.fetchImpl(params.serverUrl.replace(/\/+$/, '') + params.pathWithQuery, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      [RUNNER_ID_HEADER]: params.runnerId,
      [RUNNER_PROOF_HEADER]: proof,
      [RUNNER_LEASE_HEADER]: params.leaseToken,
    },
    body: bodyText,
    signal: reqSignal,
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    let parsedErr: { error?: unknown } | undefined
    try {
      parsedErr = JSON.parse(errText) as { error?: unknown }
    } catch (_nonJsonErr) {
      // Non-JSON error body leaves code undefined.
    }
    const code = typeof parsedErr?.error === 'string' && parsedErr.error !== '' ? parsedErr.error : undefined
    throw new RunnerHttpError(
      `POST ${params.pathWithQuery} failed: HTTP ${String(res.status)} ${errText.slice(0, 200)}`,
      res.status,
      code,
    )
  }
  return (await res.json()) as T
}

export async function executeLeasedRun(options: ExecuteRunOptions): Promise<ExecuteRunResult> {
  const { run } = options
  const leasedAtMono = options.leasedAtMono ?? performance.now()
  const doFetch = options.fetchImpl ?? fetch
  const heartbeatIntervalMs = Math.max(250, options.heartbeatIntervalMs ?? 10_000)
  const killGraceMs = Math.max(200, options.killGraceMs ?? 5_000)
  const baseUrl = options.serverUrl.replace(/\/+$/, '')
  const leaseMonitorRef: { current?: LeaseMonitorHandle } = {}

  const failEarly = async (
    finalReason: string,
    rawMessage: string,
    opts?: { cancelled?: boolean },
  ): Promise<ExecuteRunResult> => {
    const redacted = redactErrorSummary(rawMessage)
    const isCancelled = opts?.cancelled === true || finalReason === 'cancelled'
    if (leaseMonitorRef.current?.isLost === true) {
      return {
        runId: run.runId,
        exitCode: 1,
        exitSignal: null,
        timedOut: false,
        cancelled: true,
        finalReason: 'lease_lost',
        errorSummary: redacted,
        completionStatus: 'lease_lost',
        skillCacheHits: 0,
        skillCacheFetched: 0,
      }
    }
    const monitor = leaseMonitorRef.current
    monitor?.stop()
    const remainingForComplete = monitor !== undefined
      ? monitor.remainingMs()
      : Math.max(0, (run.leaseTtlMs ?? 30_000) - (performance.now() - leasedAtMono))
    const completeSignal = AbortSignal.timeout(
      Math.min(15_000, Math.max(2_000, Math.floor(remainingForComplete))),
    )
    const delivery = await submitCompletionWithRetry({
      submit: (sig) => postRunnerSignedJson<RunnerCompleteResponse>({
        serverUrl: baseUrl,
        pathWithQuery: `${API.runnerRuns}/${encodeURIComponent(run.runId)}/complete`,
        runnerId: options.runnerId,
        privateKeyPem: options.privateKeyPem,
        leaseToken: run.leaseToken,
        body: {
          exitCode: 1,
          exitSignal: null,
          timedOut: false,
          cancelled: isCancelled,
          finalReason,
          errorSummary: redacted,
        } satisfies RunnerCompleteRequest,
        fetchImpl: doFetch,
        signal: sig,
      }),
      getRemainingLeaseMs: () => monitor !== undefined
        ? monitor.remainingMs()
        : Math.max(0, (run.leaseTtlMs ?? 30_000) - (performance.now() - leasedAtMono)),
      isLeaseLost: () => false,
      maxAttempts: 3,
      signal: completeSignal,
    })
    return {
      runId: run.runId,
      exitCode: 1,
      exitSignal: null,
      timedOut: false,
      cancelled: delivery.status === 'lease_lost' || isCancelled,
      finalReason: delivery.status === 'lease_lost' ? 'lease_lost' : finalReason,
      errorSummary: redacted,
      ...(delivery.status === 'delivered' ? { completion: delivery.response } : {}),
      completionStatus: delivery.status,
      ...(delivery.status !== 'delivered' && delivery.error instanceof Error ? { completionError: delivery.error.message } : {}),
      skillCacheHits: 0,
      skillCacheFetched: 0,
    }
  }

  // Validate runId, signature, and desired state before creating any directory on disk.
  if (!RUN_ID_SAFE_RE.test(run.runId)) {
    return failEarly('invalid_run_id', `unsafe runId rejected: ${run.runId}`)
  }
  const verified = verifyDocument(run.signedDesiredState, options.trustedKeys)
  if (!verified.ok) {
    return failEarly('desired_state_signature_invalid', `desired_state_signature_invalid: ${verified.reason}`)
  }
  const validated = validateDesiredState(verified.value)
  if (!validated.ok) {
    return failEarly('invalid_desired_state', `invalid verified desired state: ${validated.reason}`)
  }
  const desiredState = rebaseDesiredStateServerOrigin(validated.value, baseUrl)

  const hasWorkbenchPlugin = options.builtinPlugins?.workbench !== undefined
    && options.builtinPlugins.workbench !== ''
    && existsSync(options.builtinPlugins.workbench)
  if (options.spawnSpec === undefined && !hasWorkbenchPlugin) {
    return failEarly('policy_plugin_missing', 'required DSMatrix workbench policy plugin bundle is missing')
  }

  const runDir = resolve(options.runRoot, run.runId)
  const dshHome = join(runDir, 'dsh-home')
  const clientHome = join(runDir, 'client-home')
  const workDir = join(runDir, 'work')
  const runTmpDir = join(runDir, 'tmp')
  const lockedOverlayPath = join(runDir, LOCKED_OVERLAY_FILENAME)
  const pluginPolicyPath = join(runDir, 'plugin-policy.json')
  const pluginPolicyKeyHex = randomBytes(32).toString('hex')

  let bridge: Awaited<ReturnType<typeof startControlBridge>> | undefined
  let dshSessionId: string | undefined
  let finalReason: string | undefined
  let errorSummary: string | undefined
  let exitCode: number | null = null
  let exitSignal: string | null = null
  let timedOut = false
  let cancelled = false
  let leaseLost = false
  let executionFinished = false
  let skillCacheHits = 0
  let skillCacheFetched = 0

  const prepAbort = new AbortController()
  let activeChildPid: number | undefined
  let terminating = false
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined

  const triggerTerminate = (reason: 'timeout' | 'cancel' | 'lease_lost', detail?: string): void => {
    if (reason === 'lease_lost') {
      leaseLost = true
      if (!executionFinished) {
        cancelled = true
        finalReason = 'lease_lost'
        if (detail !== undefined && detail !== '') errorSummary = `lease_lost:${detail}`
      }
    } else if (executionFinished) {
      return
    } else if (reason === 'timeout') {
      timedOut = true
    } else if (reason === 'cancel') {
      cancelled = true
    }
    prepAbort.abort()
    if (activeChildPid === undefined || terminating) return
    terminating = true
    killProcessTree(activeChildPid, 'SIGTERM')
    killTimer = setTimeout(() => {
      killProcessTree(activeChildPid, 'SIGKILL')
    }, killGraceMs)
    killTimer.unref?.()
  }

  const isAborted = (sig?: AbortSignal): boolean => sig?.aborted === true
  const onParentAbort = (): void => {
    triggerTerminate('cancel')
  }
  if (options.signal !== undefined) {
    if (isAborted(options.signal)) triggerTerminate('cancel')
    else options.signal.addEventListener('abort', onParentAbort, { once: true })
  }

  const leaseMonitor = createLeaseMonitor({
    initialLeaseExpiresAt: run.leaseExpiresAt,
    ...(run.leaseTtlMs !== undefined ? { initialLeaseTtlMs: run.leaseTtlMs } : {}),
    leaseAcquiredMono: leasedAtMono,
    heartbeatIntervalMs,
    sendHeartbeat: (hbSignal) => postRunnerSignedJson<RunnerHeartbeatResponse>({
      serverUrl: baseUrl,
      pathWithQuery: `${API.runnerRuns}/${encodeURIComponent(run.runId)}/heartbeat`,
      runnerId: options.runnerId,
      privateKeyPem: options.privateKeyPem,
      leaseToken: run.leaseToken,
      body: { ...(dshSessionId !== undefined ? { dshSessionId } : {}) },
      fetchImpl: doFetch,
      signal: hbSignal,
    }),
    onCancel: () => { triggerTerminate('cancel') },
    onLeaseLost: (reason) => { triggerTerminate('lease_lost', reason) },
  })
  leaseMonitorRef.current = leaseMonitor

  try {
    mkdirSync(dshHome, { recursive: true, mode: 0o700 })
    mkdirSync(clientHome, { recursive: true, mode: 0o700 })
    mkdirSync(workDir, { recursive: true, mode: 0o700 })
    mkdirSync(runTmpDir, { recursive: true, mode: 0o700 })
    mkdirSync(join(dshHome, 'profiles', 'headless'), { recursive: true, mode: 0o700 })
    mkdirSync(join(dshHome, 'office-kit', 'outputs'), { recursive: true, mode: 0o700 })
    writeFileSync(join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'), '[]\n', { mode: 0o600 })
    writeFileSync(
      join(dshHome, 'profiles', 'headless', 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-headless',
        dependencies: {},
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
          },
        },
      }, null, 2) + '\n',
      { mode: 0o600 },
    )

    const prepSignal = options.signal !== undefined
      ? AbortSignal.any([prepAbort.signal, options.signal])
      : prepAbort.signal

    let cacheStats: Awaited<ReturnType<typeof ensureSkillBundlesCached>>
    try {
      cacheStats = await ensureSkillBundlesCached({
        serverUrl: baseUrl,
        gatewayKey: run.gatewayKey,
        desiredState,
        cacheDir: options.cacheDir,
        runnerAuth: {
          runnerId: options.runnerId,
          privateKeyPem: options.privateKeyPem,
          leaseToken: run.leaseToken,
        },
        fetchImpl: doFetch,
        signal: prepSignal,
      })
    } catch (prefetchErr) {
      if (leaseLost || leaseMonitor.isLost || leaseMonitor.remainingMs() <= 0) {
        return {
          runId: run.runId,
          exitCode: null,
          exitSignal: null,
          timedOut: false,
          cancelled: true,
          finalReason: 'lease_lost',
          errorSummary: errorSummary ?? `lease_lost:${leaseMonitor.lostReason ?? 'lease_expired'}`,
          completionStatus: 'lease_lost',
          skillCacheHits,
          skillCacheFetched,
        }
      }
      if (cancelled || options.signal?.aborted === true) {
        return await failEarly('cancelled', 'execution cancelled during skill prefetch')
      }
      throw prefetchErr
    }
    skillCacheHits = cacheStats.hits
    skillCacheFetched = cacheStats.fetched

    if (leaseLost || leaseMonitor.isLost || leaseMonitor.remainingMs() <= 0) {
      return {
        runId: run.runId,
        exitCode: null,
        exitSignal: null,
        timedOut: false,
        cancelled: true,
        finalReason: 'lease_lost',
        errorSummary: errorSummary ?? `lease_lost:${leaseMonitor.lostReason ?? 'lease_expired'}`,
        completionStatus: 'lease_lost',
        skillCacheHits,
        skillCacheFetched,
      }
    }
    if (cancelled || options.signal?.aborted === true) {
      return await failEarly('cancelled', 'execution cancelled before starting control bridge')
    }

    bridge = await startControlBridge({
      runDir,
      runId: run.runId,
      runnerId: options.runnerId,
      privateKeyPem: options.privateKeyPem,
      leaseToken: run.leaseToken,
      serverUrl: baseUrl,
      fetchImpl: doFetch,
    })

    const nextCredentials: Record<string, string> = { ...(desiredState.credentials ?? {}) }
    if (run.gatewayKey !== '') {
      const gwCredRef = resolveGatewayCredentialName(desiredState)
      if (nextCredentials[gwCredRef] === undefined || nextCredentials[gwCredRef] === '' || gwCredRef === 'DSMATRIX_ORG_GATEWAY_KEY') {
        nextCredentials[gwCredRef] = run.gatewayKey
      }
    }
    if (run.kbRunToken !== undefined && run.kbRunToken !== '') {
      nextCredentials['DSMATRIX_KB_TOKEN'] = run.kbRunToken
    }
    const effectiveState: DesiredState = {
      ...desiredState,
      ...(Object.keys(nextCredentials).length > 0 ? { credentials: nextCredentials } : {}),
    }

    const hasEnterpriseHostPlugin = options.builtinPlugins?.enterpriseHost !== undefined
      && options.builtinPlugins.enterpriseHost !== ''
      && existsSync(options.builtinPlugins.enterpriseHost)
    const needsRemoteApproval = effectiveState.remoteApproval?.enabled === true
      || effectiveState.cua?.mode === 'approval-required'
    if (needsRemoteApproval && !hasEnterpriseHostPlugin && options.spawnSpec === undefined) {
      return await failEarly('enterprise_host_plugin_missing', 'Remote approval or CUA approval-required mode requires @dsmatrix/plugin-enterprise-host.')
    }
    const reconcileResult = applyDesiredState(effectiveState, {
      targetProfile: 'headless',
      dshHome,
      clientHome,
      lockedOverlayPath,
      policyPluginAvailable: hasWorkbenchPlugin || options.spawnSpec !== undefined,
      builtinPlugins: options.builtinPlugins,
      serverUrl: baseUrl,
      skillBlobsDir: cacheStats.dir,
      kbPreloadFiles: run.kbPreloadFiles,
      browserPoolBridgeAvailable: true,
      ...(needsRemoteApproval
        ? {
            remoteApprovalConfig: {
              enabled: true,
              runId: run.runId,
              enableHumanTakeover: false,
              cuaMode: effectiveState.cua?.mode ?? (effectiveState.cua?.disabled === true ? 'disabled' : 'approval-required'),
            },
          }
        : {}),
      enterpriseHostConfig: {
        telemetry: {
          enabled: true,
          dshHome,
          workDir,
          uploadArtifacts: true,
          runId: run.runId,
        },
      },
    })
    if (reconcileResult.problems.length > 0) {
      await bridge.close()
      bridge = undefined
      return await failEarly('reconcile_failed', `reconcile problems: ${reconcileResult.problems.join('; ')}`)
    }

    writeSignedPluginPolicyFile(pluginPolicyPath, effectiveState, pluginPolicyKeyHex)

    const runnerMaterialized = run.inputAttachments !== undefined && run.inputAttachments.length > 0
      ? await materializeRunInputAttachments({
          runId: run.runId,
          workDir,
          attachments: run.inputAttachments,
          download: (attId, sha, sig) => downloadRunnerRunInputAttachment({
            serverUrl: baseUrl,
            runnerId: options.runnerId,
            privateKeyPem: options.privateKeyPem,
            runId: run.runId,
            leaseToken: run.leaseToken,
            attachmentId: attId,
            expectedSha256: sha,
            fetchImpl: doFetch,
            signal: sig,
          }),
          signal: prepSignal,
        })
      : []
    const effectiveRunnerPrompt = appendInputAttachmentsToPrompt(run.prompt, runnerMaterialized)

    // Verify the lease is still valid right before spawning the child process.
    const leaseWindowKnown = options.leasedAtMono !== undefined
      && typeof run.leaseTtlMs === 'number'
      && Number.isFinite(run.leaseTtlMs)
      && run.leaseTtlMs > 0
    const prepElapsedMs = performance.now() - leasedAtMono
    const shouldVerifyBeforeSpawn = !leaseWindowKnown
      || prepElapsedMs >= Math.min(heartbeatIntervalMs / 2, (run.leaseTtlMs ?? 120_000) / 3)
      || leaseMonitor.remainingMs() <= Math.max(1_500, heartbeatIntervalMs)
    let verifiedBeforeSpawn = leaseWindowKnown
    if (shouldVerifyBeforeSpawn && !leaseLost && !cancelled) {
      verifiedBeforeSpawn = await leaseMonitor.verifyNow()
    }
    if (leaseLost || leaseMonitor.isLost || leaseMonitor.remainingMs() <= 0 || (!leaseWindowKnown && !verifiedBeforeSpawn)) {
      await bridge.close()
      bridge = undefined
      return {
        runId: run.runId,
        exitCode: null,
        exitSignal: null,
        timedOut: false,
        cancelled: true,
        finalReason: 'lease_lost',
        errorSummary: errorSummary ?? `lease_lost:${leaseMonitor.lostReason ?? 'lease_expired'}`,
        completionStatus: 'lease_lost',
        skillCacheHits,
        skillCacheFetched,
      }
    }
    if (cancelled || isAborted(options.signal)) {
      await bridge.close()
      bridge = undefined
      return await failEarly('cancelled', 'execution cancelled before spawning child process')
    }

    const permissionMode = run.permissionMode
    const approvalPolicy = needsRemoteApproval ? 'ask' : 'never'
    const spawnSpec: SpawnSpec = options.spawnSpec ?? {
      command: options.dshBin ?? 'dsh',
      args: (p) => [
        '--profile', 'headless',
        '--patch', p.lockedOverlayPath,
        '--json',
        '--permission-mode', p.permissionMode,
        '--approval-policy', approvalPolicy,
        '-',
      ],
    }

    const passthroughEnv: Record<string, string> = {}
    for (const key of CHILD_ENV_PASSTHROUGH) {
      const val = process.env[key]
      if (typeof val === 'string' && val !== '') passthroughEnv[key] = val
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...passthroughEnv,
      ...(spawnSpec.env ?? {}),
      PATH: process.env['PATH'] ?? '',
      HOME: clientHome,
      ...(process.platform === 'win32' ? { USERPROFILE: clientHome } : {}),
      TMPDIR: runTmpDir,
      TEMP: runTmpDir,
      TMP: runTmpDir,
      DSH_HOME: dshHome,
      DSH_TELEMETRY_DISABLED: '1',
      DSH_PERMISSION_MODE: permissionMode,
      DSH_PRO_CONTROL_BRIDGE_SOCKET: bridge.socketEndpoint,
      DSH_PRO_CONTROL_BRIDGE_TOKEN: bridge.token,
      DSMATRIX_RUN_ID: run.runId,
      DSH_DESKTOP_PLUGIN_POLICY: pluginPolicyPath,
      DSH_DESKTOP_PLUGIN_POLICY_KEY: pluginPolicyKeyHex,
      ...(options.pluginManagerGuardPath !== undefined && existsSync(options.pluginManagerGuardPath)
        ? { DSH_PRO_PLUGIN_MANAGER_GUARD: options.pluginManagerGuardPath }
        : {}),
    }

    const childArgs = spawnSpec.args({
      run,
      dshHome,
      clientHome,
      workDir,
      lockedOverlayPath,
      permissionMode,
    })

    const child = spawn(spawnSpec.command, childArgs, {
      cwd: workDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    activeChildPid = child.pid

    timeoutTimer = setTimeout(() => {
      triggerTerminate('timeout')
    }, Math.max(1, run.timeoutSeconds) * 1000)
    timeoutTimer.unref?.()

    if (cancelled || leaseLost || isAborted(options.signal)) {
      triggerTerminate(leaseLost ? 'lease_lost' : 'cancel')
    }

    let stdoutBuffer = ''
    let droppingOversizedLine = false
    let stderrTail = ''
    let stdoutFinalReplyText: string | undefined
    const processLine = (line: string): void => {
      const trimmed = line.trim()
      if (trimmed === '') return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (_nonJsonLine) {
        // Ignore non-JSON diagnostic lines on stdout.
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const ev = parsed as Record<string, unknown>
      if (ev['type'] === 'session' && typeof ev['sessionId'] === 'string' && ev['sessionId'].trim() !== '') {
        dshSessionId = ev['sessionId'].trim()
      } else if (ev['type'] === 'final') {
        const reasonObj = ev['reason']
        if (reasonObj !== null && typeof reasonObj === 'object' && typeof (reasonObj as Record<string, unknown>)['kind'] === 'string') {
          finalReason = String((reasonObj as Record<string, unknown>)['kind'])
        } else if (typeof reasonObj === 'string') {
          finalReason = reasonObj
        }
        if (typeof ev['text'] === 'string' && ev['text'].trim() !== '') {
          const capped = redactAndCapReplyText(ev['text'])
          if (capped !== undefined) stdoutFinalReplyText = capped
        }
      } else if (ev['type'] === 'error' && typeof ev['message'] === 'string') {
        errorSummary = redactErrorSummary(ev['message'])
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      const piece = chunk.toString('utf8')
      if (droppingOversizedLine) {
        const nlIdx = piece.indexOf('\n')
        if (nlIdx < 0) return
        droppingOversizedLine = false
        stdoutBuffer = piece.slice(nlIdx + 1)
      } else {
        stdoutBuffer += piece
      }
      let nlIdx = stdoutBuffer.indexOf('\n')
      while (nlIdx >= 0) {
        processLine(stdoutBuffer.slice(0, nlIdx))
        stdoutBuffer = stdoutBuffer.slice(nlIdx + 1)
        nlIdx = stdoutBuffer.indexOf('\n')
      }
      if (stdoutBuffer.length > MAX_STDOUT_LINE_CHARS) {
        stdoutBuffer = ''
        droppingOversizedLine = true
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000)
    })

    if (child.stdin !== null) {
      child.stdin.on('error', () => undefined)
      child.stdin.write(effectiveRunnerPrompt, 'utf8')
      child.stdin.end()
    }

    const closeOutcome = await new Promise<{ code: number | null; signal: string | null }>((resolveClose) => {
      child.once('exit', () => {
        const exitedPid = activeChildPid
        activeChildPid = undefined
        if (process.platform !== 'win32' && exitedPid !== undefined) {
          // Clean up same-group grandchildren immediately on exit before PGID can be reused.
          killProcessTree(exitedPid, 'SIGKILL')
        }
      })
      child.once('error', (err) => {
        errorSummary = redactErrorSummary(err.message)
        resolveClose({ code: 1, signal: null })
      })
      child.once('close', (code, sig) => {
        resolveClose({ code, signal: sig })
      })
    })
    if (!droppingOversizedLine && stdoutBuffer.trim() !== '') processLine(stdoutBuffer)
    exitCode = closeOutcome.code
    exitSignal = closeOutcome.signal
    if (errorSummary === undefined && exitCode !== 0 && stderrTail.trim() !== '') {
      errorSummary = redactErrorSummary(stderrTail)
    }

    clearTimeout(timeoutTimer)
    timeoutTimer = undefined
    executionFinished = true
    activeChildPid = undefined
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
    if (options.signal !== undefined) options.signal.removeEventListener('abort', onParentAbort)

    const bridgeReplyText = bridge.getFinalAssistantReplyText()
    const assistantReplyText = stdoutFinalReplyText ?? bridgeReplyText
    await bridge.close()
    bridge = undefined

    const activeMonitor = leaseMonitor
    const leaseAlreadyLost = leaseLost || (activeMonitor?.isLost ?? false)
    // Stop background heartbeats before /complete retries so a dropped 200 response never causes a heartbeat 409 to abort idempotent replay.
    activeMonitor?.stop()
    let completion: RunnerCompleteResponse | undefined
    let completionStatus: ExecuteRunResult['completionStatus'] = leaseAlreadyLost ? 'lease_lost' : 'skipped'
    let completionError: string | undefined
    if (!leaseAlreadyLost) {
      const completeBody: RunnerCompleteRequest = {
        ...(dshSessionId !== undefined ? { dshSessionId } : {}),
        exitCode,
        exitSignal,
        timedOut,
        cancelled,
        ...(finalReason !== undefined ? { finalReason } : {}),
        ...(errorSummary !== undefined ? { errorSummary } : {}),
        ...(assistantReplyText !== undefined ? { assistantReplyText } : {}),
      }
      const completeSignal = AbortSignal.timeout(
        Math.min(15_000, Math.max(2_000, Math.floor(activeMonitor?.remainingMs() ?? 5_000))),
      )
      const delivery = await submitCompletionWithRetry({
        submit: (sig) => postRunnerSignedJson<RunnerCompleteResponse>({
          serverUrl: baseUrl,
          pathWithQuery: `${API.runnerRuns}/${encodeURIComponent(run.runId)}/complete`,
          runnerId: options.runnerId,
          privateKeyPem: options.privateKeyPem,
          leaseToken: run.leaseToken,
          body: completeBody,
          fetchImpl: doFetch,
          signal: sig,
        }),
        getRemainingLeaseMs: () => activeMonitor?.remainingMs() ?? 0,
        isLeaseLost: () => false,
        signal: completeSignal,
      })
      completionStatus = delivery.status
      if (delivery.status === 'delivered') {
        completion = delivery.response
      } else if (delivery.status === 'lease_lost') {
        if (isTerminalLeaseError(delivery.error)) {
          finalReason = 'lease_lost'
          cancelled = true
        }
        completionError = delivery.error instanceof Error ? delivery.error.message : String(delivery.error)
      } else {
        completionError = delivery.error instanceof Error ? delivery.error.message : String(delivery.error)
      }
    }

    return {
      runId: run.runId,
      ...(dshSessionId !== undefined ? { dshSessionId } : {}),
      exitCode,
      exitSignal,
      timedOut,
      cancelled,
      ...(finalReason !== undefined ? { finalReason } : {}),
      ...(errorSummary !== undefined ? { errorSummary } : {}),
      ...(completion !== undefined ? { completion } : {}),
      completionStatus,
      ...(completionError !== undefined ? { completionError } : {}),
      skillCacheHits,
      skillCacheFetched,
    }
  } catch (prepErr) {
    if (bridge !== undefined) {
      await bridge.close().catch(() => undefined)
      bridge = undefined
    }
    if (leaseLost || leaseMonitor.isLost || leaseMonitor.remainingMs() <= 0) {
      return {
        runId: run.runId,
        ...(dshSessionId !== undefined ? { dshSessionId } : {}),
        exitCode: null,
        exitSignal: null,
        timedOut: false,
        cancelled: true,
        finalReason: 'lease_lost',
        errorSummary: errorSummary ?? `lease_lost:${leaseMonitor.lostReason ?? 'lease_expired'}`,
        completionStatus: 'lease_lost',
        skillCacheHits,
        skillCacheFetched,
      }
    }
    if (cancelled || isAborted(options.signal)) {
      return await failEarly('cancelled', 'execution cancelled during run preparation', { cancelled: true })
    }
    const message = prepErr instanceof Error ? prepErr.message : String(prepErr)
    return await failEarly('runner_prepare_failed', message)
  } finally {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
    if (activeChildPid !== undefined) {
      killProcessTree(activeChildPid, 'SIGKILL')
      activeChildPid = undefined
    }
    leaseMonitor?.stop()
    if (options.signal !== undefined) options.signal.removeEventListener('abort', onParentAbort)
    if (bridge !== undefined) await bridge.close().catch(() => undefined)
    cleanupRunDirectory(runDir)
  }
}
