import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_LOCAL_GUARDRAILS,
  mergeEnterpriseAndLocalSecurity,
  type DesiredSecurityPolicy,
  type LocalSecurityGuardrails,
} from '@dsmatrix/security-policy'

export const LOCAL_GUARDRAILS_FILENAME = 'security-guardrails.json'
export const DEVICE_HMAC_SALT_FILENAME = '.security-hmac-salt'

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${String(process.pid)}.${String(Date.now())}.tmp`
  try {
    writeFileSync(tmp, content, { mode: 0o600 })
    renameSync(tmp, filePath)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch (_cleanupTmpErr) {
      // Best-effort cleanup of temp file before rethrowing the primary write error.
    }
    throw error
  }
}

export function normalizeLocalGuardrails(raw: unknown): LocalSecurityGuardrails {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_LOCAL_GUARDRAILS }
  }
  const rec = raw as Record<string, unknown>
  return {
    protectSensitiveRead: typeof rec['protectSensitiveRead'] === 'boolean' ? rec['protectSensitiveRead'] : DEFAULT_LOCAL_GUARDRAILS.protectSensitiveRead,
    blockDangerousCommands: typeof rec['blockDangerousCommands'] === 'boolean' ? rec['blockDangerousCommands'] : DEFAULT_LOCAL_GUARDRAILS.blockDangerousCommands,
    preventSecretLeakage: typeof rec['preventSecretLeakage'] === 'boolean' ? rec['preventSecretLeakage'] : DEFAULT_LOCAL_GUARDRAILS.preventSecretLeakage,
    promptRemotePlaintextHttp: typeof rec['promptRemotePlaintextHttp'] === 'boolean' ? rec['promptRemotePlaintextHttp'] : DEFAULT_LOCAL_GUARDRAILS.promptRemotePlaintextHttp,
  }
}

export function readLocalSecurityGuardrails(clientHome: string): { guardrails: LocalSecurityGuardrails; corrupt: boolean } {
  const filePath = join(clientHome, LOCAL_GUARDRAILS_FILENAME)
  if (!existsSync(filePath)) {
    return { guardrails: { ...DEFAULT_LOCAL_GUARDRAILS }, corrupt: false }
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { guardrails: { ...DEFAULT_LOCAL_GUARDRAILS }, corrupt: true }
    }
    return { guardrails: normalizeLocalGuardrails(parsed), corrupt: false }
  } catch {
    return { guardrails: { ...DEFAULT_LOCAL_GUARDRAILS }, corrupt: true }
  }
}

export function writeLocalSecurityGuardrails(clientHome: string, next: Partial<LocalSecurityGuardrails>): LocalSecurityGuardrails {
  const current = readLocalSecurityGuardrails(clientHome).guardrails
  const merged = normalizeLocalGuardrails({ ...current, ...next })
  writeAtomic(join(clientHome, LOCAL_GUARDRAILS_FILENAME), JSON.stringify(merged, null, 2) + '\n')
  return merged
}

export function loadOrCreateDeviceHmacSalt(clientHome: string): string {
  const saltPath = join(clientHome, DEVICE_HMAC_SALT_FILENAME)
  let existingRaw: string | undefined
  if (existsSync(saltPath)) {
    try {
      existingRaw = readFileSync(saltPath, 'utf8').trim()
    } catch (_saltReadErr) {
      // Regenerate salt when the persisted salt file cannot be read.
    }
  }
  if (existingRaw !== undefined && /^[0-9a-f]{32,128}$/iu.test(existingRaw)) {
    return existingRaw
  }
  const salt = randomBytes(32).toString('hex')
  try {
    writeAtomic(saltPath, salt + '\n')
  } catch (_saltWriteErr) {
    // Fall back to in-memory salt for this process if directory is read-only.
  }
  return salt
}

export interface HostSecurityPolicyStore {
  readonly clientHome: string
  readonly deviceHmacSalt: string
  getLocalGuardrails(): LocalSecurityGuardrails
  getEffectivePolicy(): DesiredSecurityPolicy
  isEnterprise(): boolean
  isLocked(): boolean
  updateEnterprisePolicy(policy: DesiredSecurityPolicy | undefined): void
  reload(): void
  onChange(listener: () => void): () => void
  dispose(): void
}

export function createHostSecurityPolicyStore(options: {
  clientHome: string
  enterprise: boolean
  enterprisePolicy?: DesiredSecurityPolicy
  pollIntervalMs?: number
}): HostSecurityPolicyStore {
  const { clientHome, enterprise } = options
  const guardrailsPath = join(clientHome, LOCAL_GUARDRAILS_FILENAME)
  const deviceHmacSalt = loadOrCreateDeviceHmacSalt(clientHome)
  let enterprisePolicy: DesiredSecurityPolicy | undefined = options.enterprisePolicy !== undefined
    ? structuredClone(options.enterprisePolicy)
    : undefined
  let localGuardrails: LocalSecurityGuardrails = readLocalSecurityGuardrails(clientHome).guardrails
  let effectivePolicy: DesiredSecurityPolicy = enterprise
    ? mergeEnterpriseAndLocalSecurity(enterprisePolicy, localGuardrails)
    : mergeEnterpriseAndLocalSecurity(undefined, localGuardrails)
  let lastMtimeMs = 0
  try { lastMtimeMs = statSync(guardrailsPath).mtimeMs } catch { lastMtimeMs = 0 }

  const listeners = new Set<() => void>()
  let watcher: FSWatcher | undefined
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let disposed = false

  const notify = (): void => {
    if (disposed) return
    for (const listener of listeners) {
      try {
        listener()
      } catch (_listenerErr) {
        // Isolate subscriber exceptions so policy refresh reaches remaining listeners.
      }
    }
  }

  const recompute = (): void => {
    effectivePolicy = enterprise
      ? mergeEnterpriseAndLocalSecurity(enterprisePolicy, localGuardrails)
      : mergeEnterpriseAndLocalSecurity(undefined, localGuardrails)
  }

  const reload = (): void => {
    if (disposed) return
    const prevSerialized = JSON.stringify(localGuardrails)
    const { guardrails, corrupt } = readLocalSecurityGuardrails(clientHome)
    if (corrupt) {
      console.warn('[dsmatrix-security] corrupted local security-guardrails.json; falling back to built-in defaults')
    }
    try { lastMtimeMs = statSync(guardrailsPath).mtimeMs } catch { lastMtimeMs = 0 }
    localGuardrails = guardrails
    if (JSON.stringify(localGuardrails) !== prevSerialized) {
      recompute()
      notify()
    }
  }

  // Watch the parent directory (not the file directly) so atomic rename replacements always fire events.
  try {
    mkdirSync(clientHome, { recursive: true })
    watcher = watch(clientHome, (_eventType, filename) => {
      if (disposed) return
      if (filename === null || filename === undefined || String(filename) === LOCAL_GUARDRAILS_FILENAME) {
        reload()
      }
    })
    watcher.on('error', () => {
      try {
        watcher?.close()
      } catch (_watcherErr) {
        // Fall back to periodic polling when fs.watch fails.
      }
      watcher = undefined
    })
    watcher.unref?.()
  } catch {
    watcher = undefined
  }

  const pollMs = options.pollIntervalMs ?? 5_000
  pollTimer = setInterval(() => {
    let nextMtime = 0
    try { nextMtime = statSync(guardrailsPath).mtimeMs } catch { nextMtime = 0 }
    if (nextMtime !== lastMtimeMs) {
      reload()
    }
  }, pollMs)
  pollTimer.unref()

  return {
    clientHome,
    deviceHmacSalt,
    getLocalGuardrails: () => ({ ...localGuardrails }),
    getEffectivePolicy: () => effectivePolicy,
    isEnterprise: () => enterprise,
    isLocked: () => enterprise && enterprisePolicy?.locked === true,
    updateEnterprisePolicy(policy: DesiredSecurityPolicy | undefined): void {
      if (disposed) return
      enterprisePolicy = policy !== undefined ? structuredClone(policy) : undefined
      recompute()
      notify()
    },
    reload,
    onChange(listener: () => void): () => void {
      if (disposed) return () => undefined
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose(): void {
      disposed = true
      if (watcher !== undefined) {
        try {
          watcher.close()
        } catch (_watcherCloseErr) {
          // Ignore watcher close errors during plugin shutdown.
        }
        watcher = undefined
      }
      if (pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
      }
      listeners.clear()
    },
  }
}
