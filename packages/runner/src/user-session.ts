/**
 * Keyring-free Linux user session client with AES-256-GCM state sealing,
 * RFC 8628 device-code sign-in, Ed25519 device proof signing, and single-flight
 * serialized OAuth `refresh_token` rotation (eliminating concurrent `refresh_reused`).
 */

import { createHash, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import { dirname, join } from 'node:path'
import { readVerifiedScreenshotDataUrl } from './screenshot-response.ts'
import {
  API,
  canonicalJson,
  createDeviceProof,
  DEVICE_CODE_GRANT_TYPE,
  DEVICE_ID_HEADER,
  DEVICE_PROOF_HEADER,
  OAUTH_CLIENT_ID,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  validateDesiredState,
  validateSkillFiles,
  verifyDocument,
  type ApprovalRequestRecord,
  type ClientSkillSubmission,
  type ComputerNodeRecord,
  type CreateApprovalRequestInput,
  type CreateMemberRunRequest,
  type DecideApprovalRequestInput,
  type DesiredState,
  type DeviceCodeStartResponse,
  type DeviceKind,
  type DeviceRunPollResponse,
  type PersonalScheduleSyncChunkRequest,
  type PersonalScheduleSyncChunkResponse,
  type PersonalScheduleSyncRequest,
  type PersonalScheduleSyncResponse,
  type PublicKeyRecord,
  type RunnerCompleteRequest,
  type RunnerEventsBatchRequest,
  type RunnerHeartbeatRequest,
  type SessionCatalogEntry,
  type SessionCatalogSyncRequest,
  type SignedDocument,
  type SkillSubmissionListResponse,
  type TokenResponse,
  type UserPreferencesPayload,
  type UserPreferencesResponse,
  RUNNER_LEASE_HEADER,
} from '@dsmatrix/protocol'
import { resolveMasterKey, sealJson, unsealJson, type SealedEnvelope } from './seal.ts'
import { downloadDeviceRunInputAttachmentHttp } from './input-attachments.ts'

export interface UserPersistedState {
  serverUrl: string
  deviceId: string
  deviceKind: DeviceKind
  organization: { id: string; name: string }
  keys: Array<{ keyId: string; publicKey: string }>
  user: { id: string; name: string; email?: string }
  refreshToken: string
  privateKeyPem: string
  publicKeyDerBase64: string
}

export function deriveManagedMasterKey(ticketSecret: string, workspaceId: string): Buffer {
  const key = hkdfSync(
    'sha256',
    Buffer.from(ticketSecret, 'utf8'),
    Buffer.from(`dsmatrix:web-managed:${workspaceId}`, 'utf8'),
    Buffer.from('user-state-aes-256-gcm', 'utf8'),
    32,
  )
  return Buffer.from(key)
}

function readRunnerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export function resolveUserMasterKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const credsDir = env['CREDENTIALS_DIRECTORY']?.trim()
  if (
    (env['DSMATRIX_RUNNER_MASTER_KEY'] === undefined || env['DSMATRIX_RUNNER_MASTER_KEY'].trim() === '')
    && (env['DSMATRIX_RUNNER_MASTER_KEY_FILE'] === undefined || env['DSMATRIX_RUNNER_MASTER_KEY_FILE'].trim() === '')
    && credsDir !== undefined && credsDir !== ''
  ) {
    const systemdCredPath = join(credsDir, 'dsmatrix-master-key')
    if (existsSync(systemdCredPath)) {
      return resolveMasterKey({ ...env, DSMATRIX_RUNNER_MASTER_KEY_FILE: systemdCredPath })
    }
    throw new Error(`CREDENTIALS_DIRECTORY is set (${credsDir}), but dsmatrix-master-key was not found inside it`)
  }
  return resolveMasterKey(env)
}

function renameWithWinRetry(tmpFile: string, targetFile: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmpFile, targetFile)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
        const end = Date.now() + 20 * (attempt + 1)
        while (Date.now() < end) { /* short backoff */ }
        continue
      }
      throw err
    }
  }
}

export function writeUserSealedState(stateFile: string, state: UserPersistedState, masterKey: Buffer): void {
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 })
  const envelope = sealJson(state, masterKey)
  const tmpFile = `${stateFile}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmpFile, JSON.stringify(envelope, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    chmodSync(tmpFile, 0o600)
    renameWithWinRetry(tmpFile, stateFile)
    chmodSync(stateFile, 0o600)
  } finally {
    rmSync(tmpFile, { force: true })
  }
}

export function readUserSealedState(stateFile: string, masterKey: Buffer): UserPersistedState {
  if (!existsSync(stateFile)) {
    throw new Error(`user state file not found: ${stateFile}`)
  }
  const envelope = JSON.parse(readFileSync(stateFile, 'utf8')) as SealedEnvelope
  return unsealJson<UserPersistedState>(envelope, masterKey)
}

export interface DeviceCodeLoginOptions {
  serverUrl: string
  stateFile: string
  masterKey: Buffer
  deviceKind?: Exclude<DeviceKind, 'web_managed'>
  clientVersion?: string
  fetchImpl?: typeof fetch
  onVerificationPrompt?: (info: DeviceCodeStartResponse) => void
  pollIntervalOverrideMs?: number
  signal?: AbortSignal
}

function combinedSignal(parent?: AbortSignal, timeoutMs = 20_000): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return parent !== undefined ? AbortSignal.any([parent, timeout]) : timeout
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal?.aborted === true) {
      rejectDelay(new Error('login cancelled'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveDelay()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectDelay(new Error('login cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface ManagedBootstrapOptions {
  serverUrl: string
  workspaceId: string
  bootstrapToken: string
  stateFile: string
  masterKey: Buffer
  clientVersion?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export async function bootstrapManagedWorkspaceSession(options: ManagedBootstrapOptions): Promise<{
  state: UserPersistedState
  accessToken: string
  accessExpiresInSeconds: number
}> {
  const baseUrl = options.serverUrl.replace(/\/+$/u, '')
  const doFetch = options.fetchImpl ?? fetch
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  const bootRes = await doFetch(baseUrl + API.webWorkspaceBootstrap, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    },
    body: JSON.stringify({
      workspaceId: options.workspaceId,
      bootstrapToken: options.bootstrapToken,
      publicKey: publicKeyDerBase64,
      platform: process.platform,
      arch: process.arch,
      clientVersion: options.clientVersion ?? readRunnerVersion(),
    }),
    signal: combinedSignal(options.signal),
  })
  if (!bootRes.ok) {
    const bodyText = await bootRes.text()
    let parsed: { error?: unknown } | undefined
    try {
      parsed = JSON.parse(bodyText) as { error?: unknown }
    } catch (_nonJsonBootstrapErr) {
      // Non-JSON error response leaves errorCode undefined; caller falls back to HTTP status.
    }
    const errorCode = typeof parsed?.error === 'string' && parsed.error !== ''
      ? parsed.error
      : undefined
    throw Object.assign(
      new Error(`Managed workspace bootstrap failed (${String(bootRes.status)}): ${bodyText}`),
      { httpStatus: bootRes.status, ...(errorCode !== undefined ? { errorCode } : {}) },
    )
  }
  const bootData = await bootRes.json() as TokenResponse & {
    deviceId: string
    organization: { id: string; name: string }
    keys: Array<{ keyId: string; publicKey: string }>
  }
  if (typeof bootData.deviceId !== 'string' || bootData.deviceId === '') {
    throw new Error('Managed workspace bootstrap response missing deviceId')
  }
  const persisted: UserPersistedState = {
    serverUrl: baseUrl,
    deviceId: bootData.deviceId,
    deviceKind: 'web_managed',
    organization: bootData.organization,
    keys: bootData.keys,
    user: bootData.user,
    refreshToken: bootData.refresh_token,
    privateKeyPem,
    publicKeyDerBase64,
  }
  writeUserSealedState(options.stateFile, persisted, options.masterKey)
  return {
    state: persisted,
    accessToken: bootData.access_token,
    accessExpiresInSeconds: bootData.expires_in,
  }
}

export async function loginWithDeviceCode(options: DeviceCodeLoginOptions): Promise<UserPersistedState> {
  const baseUrl = options.serverUrl.replace(/\/+$/u, '')
  const doFetch = options.fetchImpl ?? fetch
  const deviceKind = options.deviceKind ?? 'web_cli'

  const startRes = await doFetch(baseUrl + API.deviceCode, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    },
    body: new URLSearchParams({ client_id: OAUTH_CLIENT_ID }).toString(),
    signal: combinedSignal(options.signal),
  })
  if (!startRes.ok) {
    throw new Error(`Device code initiation failed (${String(startRes.status)}): ${await startRes.text()}`)
  }
  const started = await startRes.json() as DeviceCodeStartResponse
  if (!Number.isFinite(started.expires_in) || started.expires_in <= 0) {
    throw new Error('Device code response returned invalid expires_in')
  }
  if (!Number.isFinite(started.interval) || started.interval <= 0) {
    throw new Error('Device code response returned invalid interval')
  }
  options.onVerificationPrompt?.(started)

  const deadline = Date.now() + started.expires_in * 1000
  let intervalMs = options.pollIntervalOverrideMs ?? Math.max(1_000, started.interval * 1000)
  let tokenResp: TokenResponse | undefined

  while (Date.now() < deadline) {
    if (options.signal?.aborted === true) throw new Error('login cancelled')
    await abortableDelay(intervalMs, options.signal)
    const pollRes = await doFetch(baseUrl + API.token, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      },
      body: new URLSearchParams({
        grant_type: DEVICE_CODE_GRANT_TYPE,
        client_id: OAUTH_CLIENT_ID,
        device_code: started.device_code,
      }).toString(),
      signal: combinedSignal(options.signal),
    })
    const bodyText = await pollRes.text()
    if (pollRes.ok) {
      tokenResp = JSON.parse(bodyText) as TokenResponse
      break
    }
    let parsedErr: { error?: unknown } | undefined
    try {
      parsedErr = JSON.parse(bodyText) as { error?: unknown }
    } catch (_nonJson) {
      // Fall through to throw below.
    }
    const errCode = typeof parsedErr?.error === 'string' ? parsedErr.error : ''
    if (errCode === 'authorization_pending') continue
    if (errCode === 'slow_down') {
      intervalMs = Math.min(intervalMs + 5_000, 30_000)
      continue
    }
    throw new Error(`Device code token exchange failed (${String(pollRes.status)}): ${errCode || bodyText}`)
  }
  if (tokenResp === undefined) {
    throw new Error('Device code expired before authorization completed')
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  const enrollRes = await doFetch(baseUrl + API.devices, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${tokenResp.access_token}`,
      'content-type': 'application/json',
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    },
    body: JSON.stringify({
      publicKey: publicKeyDerBase64,
      deviceKind,
      platform: process.platform,
      arch: process.arch,
      hostname: osHostname(),
      clientVersion: options.clientVersion ?? readRunnerVersion(),
    }),
    signal: combinedSignal(options.signal),
  })
  if (!enrollRes.ok) {
    throw new Error(`Device enrollment failed (${String(enrollRes.status)}): ${await enrollRes.text()}`)
  }
  const enrolled = await enrollRes.json() as { deviceId: string }

  const proof = createDeviceProof(privateKey, 'GET', API.enrollment, Date.now(), '')
  const enrollmentRes = await doFetch(baseUrl + API.enrollment, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${tokenResp.access_token}`,
      [DEVICE_ID_HEADER]: enrolled.deviceId,
      [DEVICE_PROOF_HEADER]: proof,
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    },
    signal: combinedSignal(options.signal),
  })
  if (!enrollmentRes.ok) {
    throw new Error(`Enrollment fetch failed (${String(enrollmentRes.status)}): ${await enrollmentRes.text()}`)
  }
  const enrollmentDoc = await enrollmentRes.json() as {
    organization: { id: string; name: string }
    keys: Array<{ keyId: string; publicKey: string }>
  }

  const persisted: UserPersistedState = {
    serverUrl: baseUrl,
    deviceId: enrolled.deviceId,
    deviceKind,
    organization: enrollmentDoc.organization,
    keys: enrollmentDoc.keys,
    user: tokenResp.user,
    refreshToken: tokenResp.refresh_token,
    privateKeyPem,
    publicKeyDerBase64,
  }
  writeUserSealedState(options.stateFile, persisted, options.masterKey)
  return persisted
}

export class UserSessionClient {
  private state: UserPersistedState
  private accessToken: string | undefined
  private accessExpiresAt = 0
  private refreshInFlight: Promise<string> | undefined
  private readonly stateFile: string | undefined
  private readonly masterKey: Buffer | undefined
  private readonly fetchImpl: typeof fetch
  private readonly privateKey

  constructor(options: {
    state: UserPersistedState
    accessToken?: string
    accessExpiresInSeconds?: number
    stateFile?: string
    masterKey?: Buffer
    fetchImpl?: typeof fetch
  }) {
    this.state = { ...options.state }
    this.accessToken = options.accessToken
    if (options.accessToken !== undefined && options.accessExpiresInSeconds !== undefined) {
      this.accessExpiresAt = Date.now() + options.accessExpiresInSeconds * 1000
    }
    this.stateFile = options.stateFile
    this.masterKey = options.masterKey
    this.fetchImpl = options.fetchImpl ?? fetch
    this.privateKey = createPrivateKey(this.state.privateKeyPem)
  }

  currentState(): UserPersistedState {
    return { ...this.state }
  }

  async refreshEnrollmentKeys(): Promise<boolean> {
    try {
      const allowInsecure = process.env['DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH'] === '1'
      const parsedOrigin = new URL(this.state.serverUrl)
      const host = parsedOrigin.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
      const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
      if (parsedOrigin.protocol !== 'https:' && !isLoopback && !allowInsecure) {
        console.warn('[dsmatrix-runner] skipping enrollment key refresh over non-loopback plaintext HTTP; use HTTPS or set DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH=1 on a trusted isolated network')
        return false
      }
      const res = await this.fetchImpl(this.state.serverUrl + API.enrollment, {
        method: 'GET',
        headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
        signal: AbortSignal.timeout(15_000),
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
      if (this.state.keys.length > 0 && !allowInsecure) {
        const pinned = new Set(this.state.keys.map((k) => `${k.keyId}:${k.publicKey}`))
        if (!nextKeys.some((k) => pinned.has(`${k.keyId}:${k.publicKey}`))) {
          console.warn('[dsmatrix-runner] skipping enrollment key refresh: incoming key set has no overlap with currently pinned organisation keys')
          return false
        }
      }
      this.state = { ...this.state, keys: nextKeys }
      if (this.stateFile !== undefined && this.masterKey !== undefined) {
        writeUserSealedState(this.stateFile, this.state, this.masterKey)
      }
      return true
    } catch (_refreshKeysErr) {
      // Best-effort refresh; keep existing pinned keys on network error.
      return false
    }
  }

  /** Single-flight serialized refresh so concurrent 401 calls share one rotation. */
  async refreshAccessToken(): Promise<string> {
    if (this.refreshInFlight !== undefined) return this.refreshInFlight
    const task = (async (): Promise<string> => {
      const res = await this.fetchImpl(this.state.serverUrl + API.token, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: OAUTH_CLIENT_ID,
          refresh_token: this.state.refreshToken,
        }).toString(),
        signal: AbortSignal.timeout(20_000),
      })
      const text = await res.text()
      if (!res.ok) {
        throw Object.assign(new Error(`Token refresh failed (${String(res.status)}): ${text}`), { httpStatus: res.status })
      }
      const next = JSON.parse(text) as TokenResponse
      this.state = {
        ...this.state,
        refreshToken: next.refresh_token,
        user: next.user,
      }
      this.accessToken = next.access_token
      this.accessExpiresAt = Date.now() + Math.max(30, next.expires_in - 30) * 1000
      if (this.stateFile !== undefined && this.masterKey !== undefined) {
        writeUserSealedState(this.stateFile, this.state, this.masterKey)
      }
      return next.access_token
    })().finally(() => {
      if (this.refreshInFlight === task) this.refreshInFlight = undefined
    })
    this.refreshInFlight = task
    return task
  }

  private async ensureAccessToken(): Promise<string> {
    if (this.accessToken !== undefined && Date.now() < this.accessExpiresAt) {
      return this.accessToken
    }
    return this.refreshAccessToken()
  }

  async requestJson<T>(method: string, pathWithQuery: string, body?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
    const rawBody = body === undefined ? '' : JSON.stringify(body)
    const pathname = new URL(pathWithQuery, 'http://localhost').pathname
    const executeOnce = async (token: string): Promise<Response> => {
      const proof = createDeviceProof(this.privateKey, method, pathname, Date.now(), rawBody)
      return this.fetchImpl(this.state.serverUrl + pathWithQuery, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          [DEVICE_ID_HEADER]: this.state.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: rawBody } : {}),
        signal: combinedSignal(options?.signal, options?.timeoutMs ?? 20_000),
      })
    }

    let token = await this.ensureAccessToken()
    let res = await executeOnce(token)
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      // Force single-flight refresh; if another caller already rotated, use its new token.
      if (this.accessToken === token) {
        this.accessToken = undefined
        this.accessExpiresAt = 0
      }
      token = await this.ensureAccessToken()
      res = await executeOnce(token)
    }
    const text = await res.text()
    if (!res.ok) {
      let errorCode: string | undefined
      if (text.trim() !== '') {
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch (_nonJsonErr) {
          // Non-JSON error bodies fall back to HTTP status message.
          parsed = undefined
        }
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rawCode = (parsed as Record<string, unknown>)['error']
          if (typeof rawCode === 'string' && rawCode.trim() !== '') errorCode = rawCode.trim()
        }
      }
      throw Object.assign(
        new Error(`Server ${method} ${pathWithQuery} failed (${String(res.status)}): ${text}`),
        { httpStatus: res.status, ...(errorCode !== undefined ? { code: errorCode } : {}) },
      )
    }
    return (text.trim() === '' ? {} : JSON.parse(text)) as T
  }

  async fetchDesiredState(): Promise<{ signed: SignedDocument<DesiredState>; state: DesiredState }> {
    const signed = await this.requestJson<SignedDocument<DesiredState>>('GET', API.desiredState)
    const verified = verifyDocument(signed, this.state.keys)
    if (!verified.ok) {
      throw new Error(`DesiredState signature verification failed: ${verified.reason}`)
    }
    const validated = validateDesiredState(signed.payload)
    if (!validated.ok) {
      throw new Error(`DesiredState schema invalid at ${validated.path}: ${validated.reason}`)
    }
    return { signed, state: validated.value }
  }

  async watchDesiredState(revision: number, signal?: AbortSignal): Promise<{ revision: number; changed: boolean }> {
    return this.requestJson<{ revision: number; changed: boolean }>(
      'GET',
      `${API.watch}?revision=${String(revision)}`,
      undefined,
      { signal, timeoutMs: 75_000 },
    )
  }

  async fetchSkillBundle(sha256Hex: string): Promise<Record<string, string>> {
    const digest = sha256Hex.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/u.test(digest)) {
      throw new Error(`Invalid skill bundle digest: ${sha256Hex}`)
    }
    const payload = await this.requestJson<unknown>('GET', `${API.skillBundles}/${encodeURIComponent(digest)}`)
    const candidateFiles = payload !== null && typeof payload === 'object' && !Array.isArray(payload) && 'files' in payload
      ? (payload as { files?: unknown }).files
      : undefined
    const filesField = candidateFiles !== null && typeof candidateFiles === 'object' && !Array.isArray(candidateFiles)
      ? candidateFiles
      : payload
    const checked = validateSkillFiles(filesField, '$.files')
    if (!checked.ok) {
      throw new Error(`Invalid skill bundle ${digest}: ${checked.path} ${checked.reason}`)
    }
    const actual = createHash('sha256').update(canonicalJson(checked.value)).digest('hex')
    if (actual !== digest) {
      throw new Error(`Skill bundle digest mismatch for ${digest}: expected ${digest}, got ${actual}`)
    }
    return checked.value
  }

  getSkills(): Promise<unknown> {
    return this.requestJson('GET', API.skills)
  }

  setSkillSubscription(skillId: string, installed: boolean): Promise<unknown> {
    return this.requestJson('PUT', `${API.skills}/${encodeURIComponent(skillId)}/subscription`, { installed })
  }

  listSkillSubmissions(): Promise<SkillSubmissionListResponse> {
    return this.requestJson<SkillSubmissionListResponse>('GET', API.skillSubmissions)
  }

  submitSkill(input: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }): Promise<{ submission: ClientSkillSubmission }> {
    return this.requestJson<{ submission: ClientSkillSubmission }>('POST', API.skillSubmissions, input)
  }

  withdrawSkillSubmission(id: string): Promise<{ ok: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id)) {
      throw Object.assign(new Error('invalid_submission_id'), { status: 400 })
    }
    return this.requestJson<{ ok: boolean }>('DELETE', `${API.skillSubmissions}/${encodeURIComponent(id)}`)
  }

  getMcps(): Promise<unknown> {
    return this.requestJson('GET', API.mcp)
  }

  setMcpSubscription(mcpId: string, installed: boolean): Promise<unknown> {
    return this.requestJson('PUT', `${API.mcp}/${encodeURIComponent(mcpId)}/subscription`, { installed })
  }

  getPlugins(): Promise<unknown> {
    return this.requestJson('GET', API.plugins)
  }

  getQuotas(): Promise<unknown> {
    return this.requestJson('GET', API.quotas)
  }

  getAccount(): Promise<unknown> {
    return this.requestJson('GET', API.account)
  }

  revokeDevice(deviceId: string): Promise<unknown> {
    return this.requestJson('POST', `${API.devices}/${encodeURIComponent(deviceId)}/revoke`, {})
  }

  changePassword(payload: { currentPassword: string; newPassword: string }): Promise<unknown> {
    return this.requestJson('POST', API.changePassword, payload)
  }

  getPreferences(): Promise<UserPreferencesResponse> {
    return this.requestJson<UserPreferencesResponse>('GET', API.preferences)
  }

  updatePreferences(patch: UserPreferencesPayload): Promise<UserPreferencesResponse> {
    return this.requestJson<UserPreferencesResponse>('PUT', API.preferences, patch)
  }

  listSessions(): Promise<{ sessions: SessionCatalogEntry[] }> {
    return this.requestJson<{ sessions: SessionCatalogEntry[] }>('GET', API.sessionsIndex)
  }

  syncSessions(payload: SessionCatalogSyncRequest): Promise<{ ok: true; synced: number }> {
    return this.requestJson<{ ok: true; synced: number }>('PUT', API.sessionsIndex, payload)
  }

  syncPersonalSchedules(payload: PersonalScheduleSyncRequest): Promise<PersonalScheduleSyncResponse> {
    return this.requestJson<PersonalScheduleSyncResponse>('PUT', API.schedulesSync, payload)
  }

  syncPersonalScheduleChunk(payload: PersonalScheduleSyncChunkRequest): Promise<PersonalScheduleSyncChunkResponse> {
    return this.requestJson<PersonalScheduleSyncChunkResponse>('PUT', API.schedulesSyncChunks, payload)
  }

  listComputerNodes(): Promise<{ nodes: ComputerNodeRecord[] }> {
    return this.requestJson<{ nodes: ComputerNodeRecord[] }>('GET', API.computerNodes)
  }

  updateComputerNode(deviceId: string, patch: { deviceKind?: 'desktop' | 'computer_node'; remoteDispatchEnabled?: boolean }): Promise<unknown> {
    return this.requestJson('PATCH', `${API.computerNodes}/${encodeURIComponent(deviceId)}`, patch)
  }

  listSchedules(options?: { cursor?: string; limit?: number; sourceDeviceId?: string }): Promise<{
    schedules: unknown[]
    ownedServiceJobs?: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    totalCount?: number
    sourceDevices?: unknown[]
  }> {
    const params = new URLSearchParams()
    if (options?.cursor !== undefined && options.cursor !== '') params.set('cursor', options.cursor)
    if (options?.sourceDeviceId !== undefined && options.sourceDeviceId !== '') params.set('sourceDeviceId', options.sourceDeviceId)
    if (options?.limit !== undefined && Number.isFinite(options.limit)) params.set('limit', String(Math.floor(options.limit)))
    const qs = params.toString()
    return this.requestJson('GET', qs !== '' ? `${API.schedules}?${qs}` : API.schedules)
  }

  requestVncTicket(approvalId: string): Promise<{ ticket: string; url: string; expiresAt: string }> {
    return this.requestJson<{ ticket: string; url: string; expiresAt: string }>(
      'POST',
      `${API.approvals}/${encodeURIComponent(approvalId)}/vnc-ticket`,
      {},
    )
  }

  async uploadDeviceRunArtifact(runId: string, leaseToken: string, relPath: string, data: Buffer, contentType = 'application/octet-stream'): Promise<unknown> {
    const digest = createHash('sha256').update(data).digest('hex')
    const pathWithQuery = `${API.deviceRuns}/${encodeURIComponent(runId)}/artifacts?relPath=${encodeURIComponent(relPath)}`
    const executeOnce = (token: string): Promise<Response> => {
      const proof = createDeviceProof(this.privateKey, 'POST', pathWithQuery, Date.now(), digest)
      return this.fetchImpl(this.state.serverUrl + pathWithQuery, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          [DEVICE_ID_HEADER]: this.state.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          [RUNNER_LEASE_HEADER]: leaseToken,
          'content-type': contentType,
          'x-dsmatrix-content-sha256': digest,
        },
        body: new Uint8Array(data),
        signal: AbortSignal.timeout(60_000),
      })
    }
    let token = await this.ensureAccessToken()
    let res = await executeOnce(token)
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      if (this.accessToken === token) {
        this.accessToken = undefined
        this.accessExpiresAt = 0
      }
      token = await this.ensureAccessToken()
      res = await executeOnce(token)
    }
    const text = await res.text().catch(() => '')
    if (!res.ok) {
      let parsedErr: { error?: unknown } | undefined
      try {
        parsedErr = JSON.parse(text) as { error?: unknown }
      } catch (_nonJsonErr) {
        // Non-JSON error body leaves errCode undefined.
      }
      const errCode = typeof parsedErr?.error === 'string' && parsedErr.error !== '' ? parsedErr.error : undefined
      throw Object.assign(
        new Error(`Artifact upload failed (${String(res.status)}): ${text}`),
        { httpStatus: res.status, ...(errCode !== undefined ? { code: errCode } : {}) },
      )
    }
    return text.trim() === '' ? {} : JSON.parse(text)
  }

  downloadDeviceRunInputAttachment(runId: string, leaseToken: string, attachmentId: string, expectedSha256: string, signal?: AbortSignal): Promise<Buffer> {
    return downloadDeviceRunInputAttachmentHttp({ serverUrl: this.state.serverUrl, deviceId: this.state.deviceId, privateKey: this.privateKey, runId, leaseToken, attachmentId, expectedSha256, getAccessToken: () => this.ensureAccessToken(), resetAccessTokenIfMatches: (used) => { if (this.accessToken === used) { this.accessToken = undefined; this.accessExpiresAt = 0 } }, fetchImpl: this.fetchImpl, signal })
  }

  listRuns(status?: string, options?: { cursor?: string; ownedCursor?: string; limit?: number }): Promise<{ runs: unknown[]; ownedServiceRuns?: unknown[]; hasMore?: boolean; nextCursor?: string | null; ownedServiceHasMore?: boolean; ownedServiceNextCursor?: string | null }> {
    const p = new URLSearchParams(); if (status) p.set('status', status); if (options?.cursor) p.set('cursor', options.cursor); if (options?.ownedCursor) p.set('ownedCursor', options.ownedCursor); if (options?.limit !== undefined && Number.isFinite(options.limit)) p.set('limit', String(Math.floor(options.limit)))
    return this.requestJson('GET', API.runs + (p.size > 0 ? `?${p.toString()}` : ''))
  }

  getRunDetail(
    runId: string,
    options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams()
    if (options?.eventOrder !== undefined) params.set('eventOrder', options.eventOrder)
    if (options?.eventCursor !== undefined && options.eventCursor !== '') params.set('eventCursor', options.eventCursor)
    if (options?.eventLimit !== undefined && Number.isFinite(options.eventLimit)) params.set('eventLimit', String(Math.floor(options.eventLimit)))
    if (options?.channel !== undefined && options.channel !== '') params.set('channel', options.channel)
    const qs = params.toString()
    return this.requestJson('GET', `${API.runs}/${encodeURIComponent(runId)}${qs !== '' ? `?${qs}` : ''}`)
  }

  createRun(payload: CreateMemberRunRequest): Promise<unknown> {
    return this.requestJson('POST', API.runs, payload)
  }

  cancelRun(runId: string, reason?: string): Promise<unknown> {
    return this.requestJson('POST', `${API.runs}/${encodeURIComponent(runId)}/cancel`, reason !== undefined ? { reason } : {})
  }

  pollDeviceRun(signal?: AbortSignal): Promise<DeviceRunPollResponse> {
    return this.requestJson<DeviceRunPollResponse>('POST', API.deviceRunsPoll, { skillBlobs: true }, { signal })
  }

  async heartbeatDeviceRun(runId: string, leaseToken: string, body: RunnerHeartbeatRequest, signal?: AbortSignal): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }> {
    return this.requestJsonWithHeaders('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/heartbeat`, body, { [RUNNER_LEASE_HEADER]: leaseToken }, signal)
  }

  async postDeviceRunEvents(runId: string, leaseToken: string, body: RunnerEventsBatchRequest): Promise<{ accepted: number; duplicates: number }> {
    return this.requestJsonWithHeaders('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/events`, body, { [RUNNER_LEASE_HEADER]: leaseToken })
  }

  async completeDeviceRun(runId: string, leaseToken: string, body: RunnerCompleteRequest): Promise<unknown> {
    return this.requestJsonWithHeaders('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/complete`, body, { [RUNNER_LEASE_HEADER]: leaseToken })
  }

  listApprovals(status?: string, options?: { cursor?: string; limit?: number; sort?: 'created_desc' | 'expires_asc' }): Promise<{ approvals: ApprovalRequestRecord[]; hasMore?: boolean; nextCursor?: string | null }> {
    const p = new URLSearchParams(); if (status) p.set('status', status); if (options?.cursor) p.set('cursor', options.cursor); if (options?.limit !== undefined && Number.isFinite(options.limit)) p.set('limit', String(Math.floor(options.limit))); if (options?.sort) p.set('sort', options.sort)
    return this.requestJson('GET', API.approvals + (p.size > 0 ? `?${p.toString()}` : ''))
  }

  createApproval(input: CreateApprovalRequestInput): Promise<ApprovalRequestRecord> {
    return this.requestJson<ApprovalRequestRecord>('POST', API.approvals, input)
  }

  getApproval(id: string, waitMs = 0, signal?: AbortSignal): Promise<ApprovalRequestRecord> {
    const query = waitMs > 0 ? `?waitMs=${String(waitMs)}` : ''
    return this.requestJson<ApprovalRequestRecord>('GET', `${API.approvals}/${encodeURIComponent(id)}${query}`, undefined, {
      signal,
      timeoutMs: Math.max(20_000, waitMs + 10_000),
    })
  }

  decideApproval(id: string, input: DecideApprovalRequestInput): Promise<ApprovalRequestRecord> {
    return this.requestJson<ApprovalRequestRecord>('POST', `${API.approvals}/${encodeURIComponent(id)}/decision`, input)
  }

  async uploadApprovalScreenshot(png: Buffer, signal?: AbortSignal): Promise<{ sha256: string; sizeBytes: number }> {
    const digest = createHash('sha256').update(png).digest('hex')
    const path = `${API.approvals}/screenshot`
    const executeOnce = (token: string): Promise<Response> => {
      const proof = createDeviceProof(this.privateKey, 'POST', path, Date.now(), digest)
      return this.fetchImpl(this.state.serverUrl + path, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          [DEVICE_ID_HEADER]: this.state.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          'content-type': 'image/png',
          'x-dsmatrix-content-sha256': digest,
        },
        body: new Uint8Array(png),
        signal: combinedSignal(signal, 20_000),
      })
    }
    let token = await this.ensureAccessToken()
    let res = await executeOnce(token)
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      if (this.accessToken === token) {
        this.accessToken = undefined
        this.accessExpiresAt = 0
      }
      token = await this.ensureAccessToken()
      res = await executeOnce(token)
    }
    if (!res.ok) {
      throw new Error(`Screenshot upload failed (${String(res.status)}): ${await res.text()}`)
    }
    return await res.json() as { sha256: string; sizeBytes: number }
  }

  async fetchApprovalScreenshotDataUrl(id: string, signal?: AbortSignal): Promise<string | null> {
    const path = `${API.approvals}/${encodeURIComponent(id)}/screenshot`
    const executeOnce = (token: string): Promise<Response> => {
      const proof = createDeviceProof(this.privateKey, 'GET', path, Date.now(), '')
      return this.fetchImpl(this.state.serverUrl + path, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          [DEVICE_ID_HEADER]: this.state.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        },
        signal: combinedSignal(signal, 15_000),
      })
    }
    let token = await this.ensureAccessToken()
    let res = await executeOnce(token)
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      if (this.accessToken === token) {
        this.accessToken = undefined
        this.accessExpiresAt = 0
      }
      token = await this.ensureAccessToken()
      res = await executeOnce(token)
    }
    return readVerifiedScreenshotDataUrl(res)
  }

  requestArtifactDownloadTicket(artifactId: string): Promise<{ ticket: string; url: string; expiresAt: string }> {
    return this.requestJson('POST', `${API.artifacts}/${encodeURIComponent(artifactId)}/download-ticket`, {})
  }

  getWorkspace(): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', API.workspace)
  }

  getPersonalIm(): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', API.imPersonal)
  }

  createPersonalImBindCode(provider: string, accountId?: string): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', `${API.imPersonal}/bind-code`, {
      provider,
      ...(accountId !== undefined && accountId !== '' ? { accountId } : {}),
    })
  }

  startPersonalWeixinQr(): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', `${API.imPersonal}/weixin/qr/start`, {})
  }

  pollPersonalWeixinQr(qrId: string): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', `${API.imPersonal}/weixin/qr/poll/${encodeURIComponent(qrId)}`)
  }

  unbindPersonalImAccount(accountId: string): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>('DELETE', `${API.imPersonal}/accounts/${encodeURIComponent(accountId)}`)
  }

  async escalateWorkspace(payload: Record<string, unknown>, signal?: AbortSignal): Promise<{ status: number; data: Record<string, unknown> }> {
    return this.requestRawJson('POST', API.workspaceEscalate, payload, signal, 25_000)
  }

  async ackWorkspaceEscalation(payload: Record<string, unknown>, signal?: AbortSignal): Promise<{ status: number; data: Record<string, unknown> }> {
    return this.requestRawJson('POST', API.workspaceEscalateAck, payload, signal, 10_000)
  }

  async reportWorkspaceGuiActivity(signal?: AbortSignal): Promise<void> {
    await this.requestRawJson('POST', API.workspaceGuiActivity, {}, signal, 5_000).catch(() => undefined)
  }

  async browserProxy(
    action: 'navigate' | 'interact' | 'screenshot' | 'close',
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const pathMap = {
      navigate: API.browserNavigate,
      interact: API.browserInteract,
      screenshot: API.browserScreenshot,
      close: API.browserClose,
    } as const
    return this.requestRawJson('POST', pathMap[action], payload, signal, 45_000)
  }

  private async requestRawJson(
    method: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    timeoutMs = 20_000,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const rawBody = body === undefined ? '' : JSON.stringify(body)
    const pathname = new URL(path, 'http://localhost').pathname
    const executeOnce = (token: string): Promise<Response> => {
      const proof = createDeviceProof(this.privateKey, method, pathname, Date.now(), rawBody)
      return this.fetchImpl(this.state.serverUrl + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          [DEVICE_ID_HEADER]: this.state.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: rawBody } : {}),
        signal: combinedSignal(signal, timeoutMs),
      })
    }
    let token = await this.ensureAccessToken()
    let res = await executeOnce(token)
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      if (this.accessToken === token) {
        this.accessToken = undefined
        this.accessExpiresAt = 0
      }
      token = await this.ensureAccessToken()
      res = await executeOnce(token)
    }
    const text = await res.text()
    let parsed: Record<string, unknown> = {}
    if (text.trim() !== '') {
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch (_nonJsonErr) {
        // Non-JSON response returns empty object with status code.
      }
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>
      }
    }
    return { status: res.status, data: parsed }
  }

  private async requestJsonWithHeaders<T>(
    method: string,
    path: string,
    body: unknown,
    extraHeaders: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    const rawBody = body === undefined ? '' : JSON.stringify(body)
    const pathname = new URL(path, 'http://localhost').pathname
    const executeOnce = (token: string): Promise<Response> => {
      const proof = createDeviceProof(this.privateKey, method, pathname, Date.now(), rawBody)
      return this.fetchImpl(this.state.serverUrl + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          [DEVICE_ID_HEADER]: this.state.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          ...extraHeaders,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: rawBody } : {}),
        signal: combinedSignal(signal, 20_000),
      })
    }
    let token = await this.ensureAccessToken()
    let res = await executeOnce(token)
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      if (this.accessToken === token) {
        this.accessToken = undefined
        this.accessExpiresAt = 0
      }
      token = await this.ensureAccessToken()
      res = await executeOnce(token)
    }
    if (!res.ok) {
      const errText = await res.text()
      let parsed: { error?: unknown } | undefined
      try {
        parsed = JSON.parse(errText) as { error?: unknown }
      } catch (_nonJsonErr) {
        // Non-JSON error body leaves errCode undefined.
      }
      const errCode = typeof parsed?.error === 'string' && parsed.error !== '' ? parsed.error : undefined
      throw Object.assign(
        new Error(`${method} ${path} failed (${String(res.status)}): ${errText}`),
        { httpStatus: res.status, ...(errCode !== undefined ? { code: errCode } : {}) },
      )
    }
    return await res.json() as T
  }
}
