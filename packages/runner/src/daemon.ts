/**
 * Runner registration and polling daemon loop for `@dsmatrix/runner`.
 */

import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { join } from 'node:path'
import {
  API,
  createDeviceProof,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  RUNNER_ID_HEADER,
  RUNNER_PROOF_HEADER,
  type PublicKeyRecord,
  type RunnerCompleteRequest,
  type RunnerPollResponse,
  type RunnerRegisterRequest,
  type RunnerRegisterResponse,
} from '@dsmatrix/protocol'
import type { BuiltinPluginEntries } from '@dsmatrix/runtime-reconciler'
import { executeLeasedRun, postRunnerSignedJson, pruneStaleRunDirectories, redactErrorSummary, type ExecuteRunResult, type SpawnSpec } from './executor.ts'
import { readSealedState, writeSealedState, type RunnerPersistedState } from './seal.ts'

export const RUNNER_VERSION = '0.1.0'

const DAEMON_URL_QUERY_RE = /(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]+/giu
const DAEMON_BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu
const DAEMON_DSMATRIX_KEY_RE = /\b(?:sk|kb)-dsmatrix-[A-Za-z0-9._-]{6,}/giu
const DAEMON_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu
const DAEMON_KV_SECRET_RE = /(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTHORIZATION|COOKIE|CREDENTIAL|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/giu

function redactDaemonErrorMessage(raw: string): string {
  const preStripped = raw
    .replace(DAEMON_URL_QUERY_RE, '$1?[REDACTED]')
    .replace(DAEMON_BEARER_RE, '$1 [REDACTED]')
    .replace(DAEMON_DSMATRIX_KEY_RE, '[REDACTED]')
    .replace(DAEMON_JWT_RE, '[REDACTED]')
    .replace(DAEMON_KV_SECRET_RE, '$1[REDACTED]')
  return redactErrorSummary(preStripped)
}

class RunnerPollHttpError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export async function registerRunnerNode(params: {
  serverUrl: string
  token: string
  name: string
  labels?: string[]
  maxConcurrency?: number
  stateFile: string
  masterKey: Buffer
  fetchImpl?: typeof fetch
}): Promise<RunnerPersistedState> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const doFetch = params.fetchImpl ?? fetch
  const baseUrl = params.serverUrl.replace(/\/+$/, '')
  const reqBody: RunnerRegisterRequest = {
    token: params.token,
    name: params.name,
    publicKey: publicKeyBase64,
    ...(params.labels !== undefined ? { labels: params.labels } : {}),
    ...(params.maxConcurrency !== undefined ? { maxConcurrency: params.maxConcurrency } : {}),
    version: RUNNER_VERSION,
  }
  const res = await doFetch(baseUrl + API.runnerRegister, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    },
    body: JSON.stringify(reqBody),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`runner registration failed: HTTP ${String(res.status)} ${errText.slice(0, 200)}`)
  }
  const data = (await res.json()) as RunnerRegisterResponse
  const persisted: RunnerPersistedState = {
    runnerId: data.runnerId,
    tenantId: data.tenantId,
    departmentId: data.departmentId,
    name: data.name,
    labels: data.labels,
    maxConcurrency: data.maxConcurrency,
    serverUrl: baseUrl,
    organization: data.organization,
    keys: data.keys,
    privateKeyPem,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
  writeSealedState(params.stateFile, persisted, params.masterKey)
  return persisted
}

export async function pollOnceForRun(params: {
  state: RunnerPersistedState
  availableSlots: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<RunnerPollResponse> {
  const doFetch = params.fetchImpl ?? fetch
  const pathWithQuery = API.runnerPoll
  const bodyText = JSON.stringify({
    version: RUNNER_VERSION,
    availableSlots: params.availableSlots,
    skillBlobs: true,
  })
  const proof = createDeviceProof(createPrivateKey(params.state.privateKeyPem), 'POST', pathWithQuery, Date.now(), bodyText)
  const reqSignal = params.signal !== undefined
    ? AbortSignal.any([params.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000)
  const res = await doFetch(params.state.serverUrl.replace(/\/+$/, '') + pathWithQuery, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      [RUNNER_ID_HEADER]: params.state.runnerId,
      [RUNNER_PROOF_HEADER]: proof,
    },
    body: bodyText,
    signal: reqSignal,
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    let parsed: { error?: unknown } | undefined
    try {
      parsed = JSON.parse(errText) as { error?: unknown }
    } catch (_nonJsonErr) {
      // Non-JSON error body; keep empty code.
    }
    const code = typeof parsed?.error === 'string' ? parsed.error : ''
    throw new RunnerPollHttpError(res.status, code, `runner poll failed: HTTP ${String(res.status)} ${errText.slice(0, 200)}`)
  }
  return (await res.json()) as RunnerPollResponse
}

function isLoopbackServerUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

function hasKeyContinuity(existing: readonly PublicKeyRecord[], next: readonly PublicKeyRecord[]): boolean {
  if (existing.length === 0) return true
  const existingSet = new Set(existing.map((k) => `${k.keyId}:${k.publicKey}`))
  return next.some((k) => existingSet.has(`${k.keyId}:${k.publicKey}`))
}

let lastKeyRefreshWarnAt = 0
function warnKeyRefreshSkipped(reason: string): void {
  const now = Date.now()
  if (now - lastKeyRefreshWarnAt < 60_000) return
  lastKeyRefreshWarnAt = now
  console.warn(`[dsmatrix-runner] skipping unauthenticated key refresh: ${reason}`)
}

async function refreshTrustedKeys(params: {
  state: RunnerPersistedState
  stateFile: string
  masterKey: Buffer
  fetchImpl: typeof fetch
  signal?: AbortSignal
}): Promise<boolean> {
  const baseUrl = params.state.serverUrl.replace(/\/+$/, '')
  const allowInsecure = process.env['DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH'] === '1'
  // Never replace pinned org trust anchors over unauthenticated non-loopback plaintext HTTP.
  if (!baseUrl.startsWith('https://') && !isLoopbackServerUrl(baseUrl) && !allowInsecure) {
    warnKeyRefreshSkipped('serverUrl uses plaintext non-loopback HTTP; switch to HTTPS or set DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH=1 on a trusted isolated network')
    return false
  }
  const runRefresh = async (): Promise<boolean> => {
    const reqSignal = params.signal !== undefined
      ? AbortSignal.any([params.signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000)
    const res = await params.fetchImpl(baseUrl + API.enrollment, {
      method: 'GET',
      signal: reqSignal,
    })
    if (!res.ok) return false
    const body = (await res.json()) as { keys?: unknown }
    if (!Array.isArray(body.keys) || body.keys.length === 0) return false
    const nextKeys = body.keys.filter((k): k is PublicKeyRecord =>
      k !== null && typeof k === 'object'
      && typeof (k as Record<string, unknown>)['keyId'] === 'string'
      && typeof (k as Record<string, unknown>)['publicKey'] === 'string',
    )
    if (nextKeys.length === 0) return false
    if (!hasKeyContinuity(params.state.keys, nextKeys) && !allowInsecure) {
      warnKeyRefreshSkipped('incoming /v1/enrollment key set has no overlap with currently pinned organisation keys')
      return false
    }
    params.state.keys = nextKeys
    writeSealedState(params.stateFile, params.state, params.masterKey)
    return true
  }
  try {
    return await runRefresh()
  } catch (_refreshFailed) {
    // Key refresh is best-effort; retain currently sealed keys until next poll cycle.
    return false
  }
}

export interface DaemonOptions {
  stateFile: string
  masterKey: Buffer
  runRoot?: string
  cacheDir?: string
  builtinPlugins?: BuiltinPluginEntries
  pluginManagerGuardPath?: string
  dshBin?: string
  spawnSpec?: SpawnSpec
  heartbeatIntervalMs?: number
  killGraceMs?: number
  pollIntervalMs?: number
  maxConcurrency?: number
  once?: boolean
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  onRunComplete?: (result: ExecuteRunResult) => void
}

export async function runRunnerDaemon(options: DaemonOptions): Promise<ExecuteRunResult[]> {
  const state = readSealedState(options.stateFile, options.masterKey)
  const runRoot = options.runRoot ?? join(options.stateFile, '..', 'runs')
  const cacheDir = options.cacheDir ?? join(options.stateFile, '..', 'cache')
  // Sweep crash-orphaned transient run directories from previous daemon incarnations.
  pruneStaleRunDirectories(runRoot)
  const serverCap = Math.max(1, state.maxConcurrency)
  const maxConcurrency = options.maxConcurrency !== undefined
    ? Math.max(1, Math.min(serverCap, Math.floor(options.maxConcurrency)))
    : serverCap
  const doFetch = options.fetchImpl ?? fetch
  const active = new Set<Promise<void>>()
  const results: ExecuteRunResult[] = []
  let stopping = false
  let pollBackoffMs = 1000
  const abortController = new AbortController()

  const onStop = (): void => {
    stopping = true
    abortController.abort()
  }
  if (options.signal !== undefined) {
    if (options.signal.aborted) onStop()
    else options.signal.addEventListener('abort', onStop, { once: true })
  }

  const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => {
    if (stopping) {
      resolveSleep()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolveSleep()
    }
    const timer = setTimeout(() => {
      abortController.signal.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    abortController.signal.addEventListener('abort', onAbort, { once: true })
  })

  try {
    while (!stopping) {
      const availableSlots = maxConcurrency - active.size
      if (availableSlots < 1) {
        await Promise.race([...active])
        continue
      }
      let polled: RunnerPollResponse
      const pollStartedMono = performance.now()
      try {
        polled = await pollOnceForRun({
          state,
          availableSlots,
          fetchImpl: doFetch,
          signal: abortController.signal,
        })
        pollBackoffMs = 1000
      } catch (pollErr) {
        if (pollErr instanceof RunnerPollHttpError && pollErr.status === 401 && pollErr.code === 'runner_revoked') {
          throw pollErr
        }
        if (options.once === true) throw pollErr
        const waitMs = pollBackoffMs
        pollBackoffMs = Math.min(30_000, pollBackoffMs * 2)
        console.warn('[dsmatrix-runner] poll failed, retrying in', waitMs, 'ms:', pollErr instanceof Error ? pollErr.message : String(pollErr))
        await sleep(waitMs)
        continue
      }
      if (stopping) break
      if (polled.run !== null) {
        const leased = polled.run
        const task = executeLeasedRun({
          run: leased,
          leasedAtMono: pollStartedMono,
          runnerId: state.runnerId,
          privateKeyPem: state.privateKeyPem,
          serverUrl: state.serverUrl,
          trustedKeys: state.keys,
          runRoot,
          cacheDir,
          builtinPlugins: options.builtinPlugins,
          pluginManagerGuardPath: options.pluginManagerGuardPath,
          dshBin: options.dshBin,
          spawnSpec: options.spawnSpec,
          heartbeatIntervalMs: options.heartbeatIntervalMs,
          killGraceMs: options.killGraceMs,
          fetchImpl: doFetch,
          signal: abortController.signal,
        }).then(async (result) => {
          if (result.finalReason === 'desired_state_signature_invalid') {
            await refreshTrustedKeys({ state, stateFile: options.stateFile, masterKey: options.masterKey, fetchImpl: doFetch, signal: abortController.signal })
          }
          if (result.completionStatus === 'pending_confirmation') {
            console.warn('[dsmatrix-runner] run executed but completion delivery pending:', leased.runId, result.completionError ?? '')
          }
          if (options.once === true) results.push(result)
          options.onRunComplete?.(result)
        }).catch(async (runErr: unknown) => {
          const rawMsg = runErr instanceof Error ? runErr.message : String(runErr)
          const msg = redactDaemonErrorMessage(rawMsg)
          console.error('[dsmatrix-runner] run execution threw unexpectedly:', leased.runId, msg)
          await postRunnerSignedJson({
            serverUrl: state.serverUrl,
            pathWithQuery: `${API.runnerRuns}/${encodeURIComponent(leased.runId)}/complete`,
            runnerId: state.runnerId,
            privateKeyPem: state.privateKeyPem,
            leaseToken: leased.leaseToken,
            body: {
              exitCode: 1,
              exitSignal: null,
              timedOut: false,
              cancelled: false,
              finalReason: 'runner_internal_error',
              errorSummary: msg.slice(0, 500),
            } satisfies RunnerCompleteRequest,
            fetchImpl: doFetch,
          }).catch(() => undefined)
        }).finally(() => {
          active.delete(task)
        })
        active.add(task)
        if (options.once === true) {
          await task
          break
        }
        continue
      }
      if (options.once === true) break
      await sleep(options.pollIntervalMs ?? polled.pollIntervalMs ?? 3000)
    }
    if (active.size > 0) await Promise.allSettled([...active])
    return results
  } finally {
    if (options.signal !== undefined) options.signal.removeEventListener('abort', onStop)
  }
}
