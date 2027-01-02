import {
  mkdirSync,
  readFileSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import { join } from 'node:path'
import { normalizePathForCompare, resolvePathWithNonExistentTail } from '@dsmatrix/security-policy'
import { writeAtomicFile } from '../../../pro/atomic-file.ts'
import { isFreshQueueFileLock, withQueueFileLock } from './audit-log.ts'

export const PERSONAL_TRUSTED_ALLOWANCES_FILENAME = 'security-trusted-allowances.json'
export const ENV_RULE_IDS: ReadonlySet<string> = new Set(['builtin.env.file', 'builtin.env.local', 'builtin.env.scoped-local'])

export function mergeAllowanceSets(a?: ReadonlySet<string>, b?: ReadonlySet<string>): ReadonlySet<string> | undefined {
  if (a === undefined || a.size === 0) return b !== undefined && b.size > 0 ? b : undefined
  if (b === undefined || b.size === 0) return a
  const merged = new Set<string>(a)
  for (const item of b) merged.add(item)
  return merged
}

const MAX_TRUSTED_ENTRIES = 128
const DEFAULT_POLL_INTERVAL_MS = 500
const TRANSIENT_READ_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const TRANSIENT_ENOENT_RETRY_DELAYS_MS = [10, 20, 40] as const
const ACTIVE_WRITE_LOCK_MAX_AGE_MS = 10_000
const RETRY_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  Atomics.wait(RETRY_WAIT_ARRAY, 0, 0, ms)
}

function isFreshWriteLockPresent(filePath: string): boolean {
  return isFreshQueueFileLock(filePath, ACTIVE_WRITE_LOCK_MAX_AGE_MS)
}

type RawTrustedReadResult =
  | { readonly kind: 'ok'; readonly raw: string }
  | { readonly kind: 'transient' }
  | { readonly kind: 'missing' }

function readRawTrustedFile(filePath: string, preserveOnTransient: boolean): RawTrustedReadResult {
  try {
    return { kind: 'ok', raw: readFileSync(filePath, 'utf8') }
  } catch (readErr) {
    const code = (readErr as NodeJS.ErrnoException).code
    if (!preserveOnTransient) return { kind: 'missing' }
    if (code !== undefined && TRANSIENT_READ_CODES.has(code)) return { kind: 'transient' }
    if (code !== 'ENOENT') return { kind: 'missing' }
    if (process.platform !== 'win32' && !isFreshWriteLockPresent(filePath)) return { kind: 'missing' }
    for (let attempt = 0; attempt < TRANSIENT_ENOENT_RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0 && !isFreshWriteLockPresent(filePath)) break
      const delayMs = TRANSIENT_ENOENT_RETRY_DELAYS_MS[attempt]
      if (delayMs !== undefined) sleepSync(delayMs)
      try {
        return { kind: 'ok', raw: readFileSync(filePath, 'utf8') }
      } catch (retryErr) {
        const retryCode = (retryErr as NodeJS.ErrnoException).code
        if (retryCode !== undefined && TRANSIENT_READ_CODES.has(retryCode)) return { kind: 'transient' }
        if (retryCode !== 'ENOENT') return { kind: 'missing' }
      }
    }
    return isFreshWriteLockPresent(filePath) ? { kind: 'transient' } : { kind: 'missing' }
  }
}

export interface TrustedAllowanceEntry {
  readonly target: string
  readonly displayTarget: string
  readonly ruleId: string
  readonly addedAt: string
}

export interface PersonalTrustedAllowanceState {
  readonly version: 1
  readonly updatedAt: string
  readonly trustedPaths: TrustedAllowanceEntry[]
  readonly trustedWorkspaceEnvs: TrustedAllowanceEntry[]
  readonly trustedHosts: TrustedAllowanceEntry[]
}

export interface PersonalTrustedAllowancesView {
  readonly trustedPaths: TrustedAllowanceEntry[]
  readonly trustedWorkspaceEnvs: TrustedAllowanceEntry[]
  readonly trustedHosts: TrustedAllowanceEntry[]
}

function emptyTrustedState(): PersonalTrustedAllowanceState {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    trustedPaths: [],
    trustedWorkspaceEnvs: [],
    trustedHosts: [],
  }
}

function fileSignature(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${String(st.mtimeMs)}:${String(st.size)}:${String(st.ino)}`
  } catch (_statErr) {
    // Missing or temporarily replaced trusted allowances file maps to empty signature.
    return ''
  }
}

function normalizeTrustedPathKey(rawTarget: string): string {
  const trimmed = rawTarget.trim()
  if (trimmed === '') return ''
  // Persistent trusted allowances are strictly read-only; reject write:/delete: prefixes.
  if (/^(?:write|delete):/iu.test(trimmed)) return ''
  const body = trimmed.startsWith('read:') ? trimmed.slice('read:'.length).trim() : trimmed
  if (body === '') return ''
  const normalized = normalizePathForCompare(body)
  return normalized === '' ? '' : `read:${normalized}`
}

function normalizeTrustedHostname(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const unwrapped = trimmed.replace(/^\[|\]$/gu, '')
  const candidate = unwrapped.includes(':') ? `[${unwrapped}]` : unwrapped
  try {
    const parsed = new URL(`http://${candidate}`)
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  } catch (_badHost) {
    // Fall back to lowercased stripped host string when URL parsing rejects raw host.
    return unwrapped.toLowerCase().replace(/\.+$/u, '')
  }
}

export function normalizeTrustedWorkspaceDir(rawDir: string): string {
  const trimmed = rawDir.trim()
  if (trimmed === '') return ''
  const resolved = resolvePathWithNonExistentTail(trimmed, trimmed)
  return resolved.ok ? resolved.resolved : normalizePathForCompare(trimmed)
}

function normalizeEntries(raw: unknown, mode: 'path' | 'workspace-env' | 'host' = 'host'): TrustedAllowanceEntry[] {
  if (!Array.isArray(raw)) return []
  const out: TrustedAllowanceEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= MAX_TRUSTED_ENTRIES) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const rawTarget = typeof rec['target'] === 'string' ? rec['target'].trim() : ''
    let target = rawTarget
    if (mode === 'path') {
      if (!rawTarget.startsWith('read:')) continue
      target = normalizeTrustedPathKey(rawTarget)
    } else if (mode === 'host') {
      target = normalizeTrustedHostname(rawTarget)
    }
    const displayTarget = typeof rec['displayTarget'] === 'string' ? rec['displayTarget'].trim() : target
    const ruleId = typeof rec['ruleId'] === 'string' ? rec['ruleId'].trim() : ''
    const addedAt = typeof rec['addedAt'] === 'string' ? rec['addedAt'] : new Date().toISOString()
    if (target === '' || seen.has(target)) continue
    seen.add(target)
    out.push({ target, displayTarget, ruleId, addedAt })
  }
  return out
}

function readTrustedUnlocked(clientHome: string, preserveOnTransient: true): PersonalTrustedAllowanceState | null
function readTrustedUnlocked(clientHome: string, preserveOnTransient?: false): PersonalTrustedAllowanceState
function readTrustedUnlocked(clientHome: string, preserveOnTransient = false): PersonalTrustedAllowanceState | null {
  const filePath = join(clientHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME)
  const readRes = readRawTrustedFile(filePath, preserveOnTransient)
  if (readRes.kind === 'transient') return null
  if (readRes.kind === 'missing') return emptyTrustedState()
  let parsed: unknown
  try {
    parsed = JSON.parse(readRes.raw)
  } catch (_corruptErr) {
    // Corrupted trusted allowances JSON fails closed to empty allowances.
    return emptyTrustedState()
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyTrustedState()
  }
  const rec = parsed as Record<string, unknown>
  return {
    version: 1,
    updatedAt: typeof rec['updatedAt'] === 'string' ? rec['updatedAt'] : new Date().toISOString(),
    trustedPaths: normalizeEntries(rec['trustedPaths'], 'path'),
    trustedWorkspaceEnvs: normalizeEntries(rec['trustedWorkspaceEnvs'], 'workspace-env'),
    trustedHosts: normalizeEntries(rec['trustedHosts'], 'host'),
  }
}

export function readPersonalTrustedState(clientHome: string): PersonalTrustedAllowanceState {
  return readTrustedUnlocked(clientHome, false)
}

export function toPersonalTrustedAllowancesView(state: PersonalTrustedAllowanceState): PersonalTrustedAllowancesView {
  return {
    trustedPaths: state.trustedPaths,
    trustedWorkspaceEnvs: state.trustedWorkspaceEnvs,
    trustedHosts: state.trustedHosts,
  }
}

export function addPersonalTrustedAllowance(
  clientHome: string,
  input: {
    readonly kind: 'path' | 'workspace-env' | 'host'
    readonly target: string
    readonly displayTarget: string
    readonly ruleId: string
  },
): PersonalTrustedAllowanceState {
  const filePath = join(clientHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME)
  return withQueueFileLock(filePath, () => {
    const current = readTrustedUnlocked(clientHome, false)
    const nowIso = new Date().toISOString()
    const normalizedTarget = input.kind === 'path'
      ? normalizeTrustedPathKey(input.target)
      : input.kind === 'workspace-env'
        ? normalizeTrustedWorkspaceDir(input.target)
        : normalizeTrustedHostname(input.target)
    if (normalizedTarget === '') return current
    const entry: TrustedAllowanceEntry = {
      target: normalizedTarget,
      displayTarget: input.displayTarget.trim() || normalizedTarget,
      ruleId: input.ruleId,
      addedAt: nowIso,
    }
    const nextState: PersonalTrustedAllowanceState = {
      version: 1,
      updatedAt: nowIso,
      trustedPaths: input.kind === 'path'
        ? [entry, ...current.trustedPaths.filter((item) => item.target !== normalizedTarget)].slice(0, MAX_TRUSTED_ENTRIES)
        : current.trustedPaths,
      trustedWorkspaceEnvs: input.kind === 'workspace-env'
        ? [entry, ...current.trustedWorkspaceEnvs.filter((item) => item.target !== normalizedTarget)].slice(0, MAX_TRUSTED_ENTRIES)
        : current.trustedWorkspaceEnvs,
      trustedHosts: input.kind === 'host'
        ? [entry, ...current.trustedHosts.filter((item) => item.target !== normalizedTarget)].slice(0, MAX_TRUSTED_ENTRIES)
        : current.trustedHosts,
    }
    writeAtomicFile(filePath, JSON.stringify(nextState, null, 2) + '\n')
    return nextState
  })
}

export function removePersonalTrustedAllowance(
  clientHome: string,
  targetKind: 'path' | 'workspace-env' | 'host',
  target: string,
): PersonalTrustedAllowanceState {
  const filePath = join(clientHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME)
  return withQueueFileLock(filePath, () => {
    const current = readTrustedUnlocked(clientHome, false)
    const normTarget = targetKind === 'path'
      ? normalizeTrustedPathKey(target)
      : targetKind === 'workspace-env'
        ? normalizeTrustedWorkspaceDir(target)
        : normalizeTrustedHostname(target)
    const matchesTarget = (item: TrustedAllowanceEntry): boolean => item.target === target || (normTarget !== '' && item.target === normTarget)
    const nextState: PersonalTrustedAllowanceState = {
      version: 1,
      updatedAt: new Date().toISOString(),
      trustedPaths: targetKind === 'path'
        ? current.trustedPaths.filter((item) => !matchesTarget(item))
        : current.trustedPaths,
      trustedWorkspaceEnvs: targetKind === 'workspace-env'
        ? current.trustedWorkspaceEnvs.filter((item) => !matchesTarget(item))
        : current.trustedWorkspaceEnvs,
      trustedHosts: targetKind === 'host'
        ? current.trustedHosts.filter((item) => !matchesTarget(item))
        : current.trustedHosts,
    }
    writeAtomicFile(filePath, JSON.stringify(nextState, null, 2) + '\n')
    return nextState
  })
}

export function clearPersonalTrustedAllowances(clientHome: string): PersonalTrustedAllowanceState {
  const filePath = join(clientHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME)
  return withQueueFileLock(filePath, () => {
    const nextState = emptyTrustedState()
    writeAtomicFile(filePath, JSON.stringify(nextState, null, 2) + '\n')
    return nextState
  })
}

export interface HostTrustedAllowanceTracker {
  readonly trustedPaths: ReadonlySet<string>
  readonly trustedEnvWorkspaces: ReadonlySet<string>
  readonly trustedHosts: ReadonlySet<string>
  reload(): void
  dispose(): void
}

export function createHostTrustedAllowanceTracker(options: {
  readonly clientHome: string
  readonly pollIntervalMs?: number
}): HostTrustedAllowanceTracker {
  const { clientHome } = options
  const filePath = join(clientHome, PERSONAL_TRUSTED_ALLOWANCES_FILENAME)
  const pathsSet = new Set<string>()
  const workspacesSet = new Set<string>()
  const hostsSet = new Set<string>()
  let disposed = false
  let lastSig = ''

  const applyFromState = (state: PersonalTrustedAllowanceState): void => {
    pathsSet.clear()
    for (const item of state.trustedPaths) pathsSet.add(item.target)
    workspacesSet.clear()
    for (const item of state.trustedWorkspaceEnvs) workspacesSet.add(item.target)
    hostsSet.clear()
    for (const item of state.trustedHosts) hostsSet.add(item.target)
  }

  const reload = (): void => {
    if (disposed) return
    const sigBefore = fileSignature(filePath)
    const state = readTrustedUnlocked(clientHome, true)
    if (state === null) return
    lastSig = sigBefore
    applyFromState(state)
  }

  applyFromState(readTrustedUnlocked(clientHome, false))
  lastSig = fileSignature(filePath)

  let watcher: FSWatcher | undefined
  try {
    mkdirSync(clientHome, { recursive: true })
    watcher = watch(clientHome, (_eventType, filename) => {
      if (disposed) return
      if (filename === null || filename === undefined || String(filename) === PERSONAL_TRUSTED_ALLOWANCES_FILENAME) {
        reload()
      }
    })
    watcher.on('error', () => {
      try {
        watcher?.close()
      } catch (_closeErr) {
        // Polling fallback remains active when watcher fails.
      }
      watcher = undefined
    })
    watcher.unref?.()
  } catch (_watchErr) {
    // Polling fallback handles environments where fs.watch is unavailable.
    watcher = undefined
  }

  const pollTimer = setInterval(() => {
    const nextSig = fileSignature(filePath)
    if (nextSig !== lastSig) reload()
  }, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
  pollTimer.unref()

  return {
    trustedPaths: pathsSet,
    trustedEnvWorkspaces: workspacesSet,
    trustedHosts: hostsSet,
    reload,
    dispose(): void {
      if (disposed) return
      disposed = true
      pathsSet.clear()
      workspacesSet.clear()
      hostsSet.clear()
      if (watcher !== undefined) {
        try {
          watcher.close()
        } catch (_closeErr) {
          // Ignore watcher close errors during shutdown.
        }
        watcher = undefined
      }
      clearInterval(pollTimer)
    },
  }
}
