import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import { join } from 'node:path'
import { isPathInsideRoot, normalizePathForCompare } from '@dsmatrix/security-policy'
import { writeAtomicFile } from '../../../pro/atomic-file.ts'
import { isFreshQueueFileLock, withQueueFileLock } from './audit-log.ts'
import {
  addPersonalTrustedAllowance,
  clearPersonalTrustedAllowances,
  normalizeTrustedWorkspaceDir,
  removePersonalTrustedAllowance,
} from './trusted-allowances.ts'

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

type RawSessionReadResult =
  | { readonly kind: 'ok'; readonly raw: string }
  | { readonly kind: 'transient' }
  | { readonly kind: 'missing' }

function readRawSessionFile(filePath: string, preserveOnTransientReadError: boolean): RawSessionReadResult {
  try {
    return { kind: 'ok', raw: readFileSync(filePath, 'utf8') }
  } catch (readErr) {
    const code = (readErr as NodeJS.ErrnoException).code
    if (!preserveOnTransientReadError) return { kind: 'missing' }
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
    // Preserve in-memory allowances while a writer holding a fresh lock completes replacement.
    return isFreshWriteLockPresent(filePath) ? { kind: 'transient' } : { kind: 'missing' }
  }
}

export const PERSONAL_SESSION_STATE_FILENAME = '.security-session-state.json'
export const SECURITY_SESSION_NONCE_ENV = 'DSMATRIX_SECURITY_SESSION_NONCE'

const MAX_ALLOWED_ENTRIES = 64
const MAX_PENDING_REMEMBERABLES = 30
const DEFAULT_POLL_INTERVAL_MS = 500

export interface SessionAllowanceEntry {
  readonly target: string
  readonly displayTarget: string
  readonly ruleId: string
  readonly addedAt: string
}

export interface RememberablePromptEntry {
  readonly eventId: string
  readonly kind: 'path' | 'host'
  readonly target: string
  readonly displayTarget: string
  readonly ruleId: string
  readonly tool?: string
  readonly workspaceDir?: string
  readonly isEnvRule?: boolean
  readonly at: string
}

export interface PersonalSessionAllowanceState {
  readonly version: 1
  readonly hostPid: number
  readonly sessionNonce?: string
  readonly updatedAt: string
  readonly allowedPaths: SessionAllowanceEntry[]
  readonly allowedHosts: SessionAllowanceEntry[]
  readonly pendingRememberables: RememberablePromptEntry[]
}

export type PersonalSessionAction =
  | { readonly kind: 'remember'; readonly eventId: string }
  | { readonly kind: 'trust'; readonly eventId: string; readonly scope?: 'exact' | 'workspace-env' }
  | { readonly kind: 'forget'; readonly targetKind: 'path' | 'host'; readonly target: string }
  | { readonly kind: 'untrust'; readonly targetKind: 'path' | 'workspace-env' | 'host'; readonly target: string }
  | { readonly kind: 'clear' }
  | { readonly kind: 'clear-trusted' }

export interface PersonalSessionAllowancesView {
  readonly allowedPaths: SessionAllowanceEntry[]
  readonly allowedHosts: SessionAllowanceEntry[]
  readonly rememberableByEventId: Record<string, {
    readonly kind: 'path' | 'host'
    readonly target: string
    readonly displayTarget: string
    readonly workspaceDir?: string
    readonly normalizedWorkspaceDir?: string
    readonly isEnvRule?: boolean
  }>
}

function emptyState(hostPid = 0, sessionNonce?: string): PersonalSessionAllowanceState {
  return {
    version: 1,
    hostPid,
    ...(sessionNonce !== undefined && sessionNonce !== '' ? { sessionNonce } : {}),
    updatedAt: new Date().toISOString(),
    allowedPaths: [],
    allowedHosts: [],
    pendingRememberables: [],
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

function fileSignature(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${String(st.mtimeMs)}:${String(st.size)}:${String(st.ino)}`
  } catch (_statErr) {
    // Missing or temporarily rotated state file maps to empty signature.
    return ''
  }
}

function normalizePathAllowanceKey(rawTarget: string): string {
  const trimmed = rawTarget.trim()
  if (trimmed === '') return ''
  // Session path allowances are strictly read-only; reject write:/delete: prefixes.
  if (/^(?:write|delete):/iu.test(trimmed)) return ''
  const body = trimmed.startsWith('read:') ? trimmed.slice('read:'.length).trim() : trimmed
  if (body === '') return ''
  const normalized = normalizePathForCompare(body)
  return normalized === '' ? '' : `read:${normalized}`
}

function normalizeSessionHostname(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const unwrapped = trimmed.replace(/^\[|\]$/gu, '')
  const candidate = unwrapped.includes(':') ? `[${unwrapped}]` : unwrapped
  try {
    const parsed = new URL(`http://${candidate}`)
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  } catch (_badHost) {
    // Fall back to lowercase ASCII stripping when input is not a valid URL host.
    return unwrapped.toLowerCase().replace(/\.+$/u, '')
  }
}

function writeAtomicSessionFile(filePath: string, state: PersonalSessionAllowanceState): void {
  writeAtomicFile(filePath, JSON.stringify(state) + '\n')
}

function normalizeEntries(raw: unknown, mode: 'path' | 'host' = 'host'): SessionAllowanceEntry[] {
  if (!Array.isArray(raw)) return []
  const out: SessionAllowanceEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= MAX_ALLOWED_ENTRIES) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const rawTarget = typeof rec['target'] === 'string' ? rec['target'].trim() : ''
    let target = rawTarget
    if (mode === 'path') {
      if (!rawTarget.startsWith('read:')) continue
      target = normalizePathAllowanceKey(rawTarget)
    } else {
      target = normalizeSessionHostname(rawTarget)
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

function normalizeRememberables(raw: unknown): RememberablePromptEntry[] {
  if (!Array.isArray(raw)) return []
  const out: RememberablePromptEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= MAX_PENDING_REMEMBERABLES) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const eventId = typeof rec['eventId'] === 'string' ? rec['eventId'].trim() : ''
    const kind = rec['kind'] === 'path' || rec['kind'] === 'host' ? rec['kind'] : undefined
    const target = typeof rec['target'] === 'string' ? rec['target'].trim() : ''
    const displayTarget = typeof rec['displayTarget'] === 'string' ? rec['displayTarget'].trim() : target
    const ruleId = typeof rec['ruleId'] === 'string' ? rec['ruleId'].trim() : ''
    const at = typeof rec['at'] === 'string' ? rec['at'] : new Date().toISOString()
    const tool = typeof rec['tool'] === 'string' && rec['tool'].trim() !== '' ? rec['tool'].trim() : undefined
    const workspaceDir = typeof rec['workspaceDir'] === 'string' && rec['workspaceDir'].trim() !== '' ? rec['workspaceDir'].trim() : undefined
    const isEnvRule = rec['isEnvRule'] === true
    if (eventId === '' || kind === undefined || target === '' || seen.has(eventId)) continue
    seen.add(eventId)
    out.push({
      eventId,
      kind,
      target,
      displayTarget,
      ruleId,
      ...(tool !== undefined ? { tool } : {}),
      ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      ...(isEnvRule ? { isEnvRule: true } : {}),
      at,
    })
  }
  return out
}

function readStateUnlocked(
  clientHome: string,
  options?: {
    readonly verifyHostAlive?: boolean
    readonly expectedHostPid?: number
    readonly expectedSessionNonce?: string
    readonly preserveOnTransientReadError?: false
  },
): PersonalSessionAllowanceState
function readStateUnlocked(
  clientHome: string,
  options: {
    readonly verifyHostAlive?: boolean
    readonly expectedHostPid?: number
    readonly expectedSessionNonce?: string
    readonly preserveOnTransientReadError: true
  },
): PersonalSessionAllowanceState | null
function readStateUnlocked(
  clientHome: string,
  options: {
    readonly verifyHostAlive?: boolean
    readonly expectedHostPid?: number
    readonly expectedSessionNonce?: string
    readonly preserveOnTransientReadError?: boolean
  } = {},
): PersonalSessionAllowanceState | null {
  const filePath = join(clientHome, PERSONAL_SESSION_STATE_FILENAME)
  const readResult = readRawSessionFile(filePath, options.preserveOnTransientReadError === true)
  if (readResult.kind === 'transient') return null
  if (readResult.kind === 'missing') {
    return emptyState(options.expectedHostPid ?? 0, options.expectedSessionNonce)
  }
  const raw = readResult.raw
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_corruptErr) {
    // Corrupted session state degrades fail-closed to empty allowances.
    return emptyState(options.expectedHostPid ?? 0, options.expectedSessionNonce)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyState(options.expectedHostPid ?? 0, options.expectedSessionNonce)
  }
  const rec = parsed as Record<string, unknown>
  const hostPid = typeof rec['hostPid'] === 'number' && Number.isInteger(rec['hostPid']) ? rec['hostPid'] : 0
  const sessionNonce = typeof rec['sessionNonce'] === 'string' && rec['sessionNonce'].trim() !== ''
    ? rec['sessionNonce'].trim()
    : undefined
  if (options.expectedHostPid !== undefined && hostPid !== options.expectedHostPid) {
    return emptyState(options.expectedHostPid, options.expectedSessionNonce)
  }
  if (options.expectedSessionNonce !== undefined && options.expectedSessionNonce !== '' && sessionNonce !== options.expectedSessionNonce) {
    return emptyState(0, options.expectedSessionNonce)
  }
  if (options.verifyHostAlive !== false && !isProcessAlive(hostPid)) {
    return emptyState(0)
  }
  return {
    version: 1,
    hostPid,
    ...(sessionNonce !== undefined ? { sessionNonce } : {}),
    updatedAt: typeof rec['updatedAt'] === 'string' ? rec['updatedAt'] : new Date().toISOString(),
    allowedPaths: normalizeEntries(rec['allowedPaths'], 'path'),
    allowedHosts: normalizeEntries(rec['allowedHosts'], 'host'),
    pendingRememberables: normalizeRememberables(rec['pendingRememberables']),
  }
}

export function readPersonalSessionState(
  clientHome: string,
  options: {
    readonly verifyHostAlive?: boolean
    readonly expectedHostPid?: number
    readonly expectedSessionNonce?: string
  } = {},
): PersonalSessionAllowanceState {
  return readStateUnlocked(clientHome, options)
}

export function toPersonalSessionAllowancesView(state: PersonalSessionAllowanceState): PersonalSessionAllowancesView {
  const rememberableByEventId: PersonalSessionAllowancesView['rememberableByEventId'] = {}
  for (const item of state.pendingRememberables) {
    const normalizedWorkspaceDir = item.workspaceDir !== undefined
      ? normalizeTrustedWorkspaceDir(item.workspaceDir)
      : ''
    rememberableByEventId[item.eventId] = {
      kind: item.kind,
      target: item.target,
      displayTarget: item.displayTarget,
      ...(item.workspaceDir !== undefined ? { workspaceDir: item.workspaceDir } : {}),
      ...(normalizedWorkspaceDir !== '' ? { normalizedWorkspaceDir } : {}),
      ...(item.isEnvRule === true ? { isEnvRule: true } : {}),
    }
  }
  return {
    allowedPaths: state.allowedPaths,
    allowedHosts: state.allowedHosts,
    rememberableByEventId,
  }
}

export function initPersonalSessionState(
  clientHome: string,
  hostPid: number,
  sessionNonce?: string,
): PersonalSessionAllowanceState {
  const filePath = join(clientHome, PERSONAL_SESSION_STATE_FILENAME)
  const initial = emptyState(hostPid, sessionNonce)
  try {
    withQueueFileLock(filePath, () => {
      writeAtomicSessionFile(filePath, initial)
    })
  } catch (_initErr) {
    // Keep guard startup non-blocking if session state file cannot be initialized.
  }
  return initial
}

export function clearPersonalSessionStateFile(clientHome: string): void {
  const filePath = join(clientHome, PERSONAL_SESSION_STATE_FILENAME)
  try {
    rmSync(filePath, { force: true })
  } catch (_rmErr) {
    // Ignore cleanup errors on shutdown or mode switch.
  }
}

export function clearPersonalSessionStateFileIfOwned(
  clientHome: string,
  hostPid: number,
  sessionNonce?: string,
): boolean {
  const filePath = join(clientHome, PERSONAL_SESSION_STATE_FILENAME)
  if (!existsSync(filePath)) return false
  try {
    return withQueueFileLock(filePath, () => {
      if (!existsSync(filePath)) return false
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      } catch (_badJson) {
        // Leave unreadable file untouched when ownership cannot be confirmed.
        return false
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      const rec = parsed as Record<string, unknown>
      const filePid = typeof rec['hostPid'] === 'number' && Number.isInteger(rec['hostPid']) ? rec['hostPid'] : 0
      const fileNonce = typeof rec['sessionNonce'] === 'string' && rec['sessionNonce'].trim() !== ''
        ? rec['sessionNonce'].trim()
        : undefined
      if (filePid !== hostPid) return false
      if (sessionNonce !== undefined && sessionNonce !== '' && fileNonce !== sessionNonce) return false
      rmSync(filePath, { force: true })
      return true
    })
  } catch (_cleanupErr) {
    // Ignore ownership cleanup errors during shutdown.
    return false
  }
}

export function recordRememberablePrompt(
  clientHome: string,
  hostPid: number,
  entry: RememberablePromptEntry,
  sessionNonce?: string,
): PersonalSessionAllowanceState {
  const filePath = join(clientHome, PERSONAL_SESSION_STATE_FILENAME)
  try {
    return withQueueFileLock(filePath, () => {
      const current = readStateUnlocked(clientHome, {
        expectedHostPid: hostPid,
        ...(sessionNonce !== undefined && sessionNonce !== '' ? { expectedSessionNonce: sessionNonce } : {}),
        verifyHostAlive: false,
      })
      const nextPending = [entry, ...current.pendingRememberables.filter((p) => p.eventId !== entry.eventId)]
        .slice(0, MAX_PENDING_REMEMBERABLES)
      const nextState: PersonalSessionAllowanceState = {
        version: 1,
        hostPid,
        ...(sessionNonce !== undefined && sessionNonce !== '' ? { sessionNonce } : {}),
        updatedAt: new Date().toISOString(),
        allowedPaths: current.allowedPaths,
        allowedHosts: current.allowedHosts,
        pendingRememberables: nextPending,
      }
      writeAtomicSessionFile(filePath, nextState)
      return nextState
    })
  } catch (_writeErr) {
    // Non-fatal: prompt decision still proceeds if state file cannot be written.
    return readStateUnlocked(clientHome, {
      expectedHostPid: hostPid,
      ...(sessionNonce !== undefined && sessionNonce !== '' ? { expectedSessionNonce: sessionNonce } : {}),
      verifyHostAlive: false,
    })
  }
}

export function syncPersonalSessionSetsToDisk(
  clientHome: string,
  hostPid: number,
  allowedPaths: readonly SessionAllowanceEntry[],
  allowedHosts: readonly SessionAllowanceEntry[],
  sessionNonce?: string,
): void {
  const filePath = join(clientHome, PERSONAL_SESSION_STATE_FILENAME)
  try {
    withQueueFileLock(filePath, () => {
      const current = readStateUnlocked(clientHome, {
        expectedHostPid: hostPid,
        ...(sessionNonce !== undefined && sessionNonce !== '' ? { expectedSessionNonce: sessionNonce } : {}),
        verifyHostAlive: false,
      })
      const nextState: PersonalSessionAllowanceState = {
        version: 1,
        hostPid,
        ...(sessionNonce !== undefined && sessionNonce !== '' ? { sessionNonce } : {}),
        updatedAt: new Date().toISOString(),
        allowedPaths: allowedPaths.slice(0, MAX_ALLOWED_ENTRIES),
        allowedHosts: allowedHosts.slice(0, MAX_ALLOWED_ENTRIES),
        pendingRememberables: current.pendingRememberables,
      }
      writeAtomicSessionFile(filePath, nextState)
    })
  } catch (_writeErr) {
    // Ignore disk write failure while keeping in-memory session sets active.
  }
}

export function applyPersonalSessionAction(
  clientHome: string,
  action: PersonalSessionAction,
  options: { readonly expectedSessionNonce?: string } = {},
): { readonly ok: boolean; readonly error?: string; readonly state: PersonalSessionAllowanceState } {
  if (action.kind === 'untrust') {
    removePersonalTrustedAllowance(clientHome, action.targetKind, action.target)
    return {
      ok: true,
      state: readStateUnlocked(clientHome, {
        verifyHostAlive: true,
        ...(options.expectedSessionNonce !== undefined && options.expectedSessionNonce !== ''
          ? { expectedSessionNonce: options.expectedSessionNonce }
          : {}),
      }),
    }
  }
  if (action.kind === 'clear-trusted') {
    clearPersonalTrustedAllowances(clientHome)
    return {
      ok: true,
      state: readStateUnlocked(clientHome, {
        verifyHostAlive: true,
        ...(options.expectedSessionNonce !== undefined && options.expectedSessionNonce !== ''
          ? { expectedSessionNonce: options.expectedSessionNonce }
          : {}),
      }),
    }
  }
  const filePath = join(clientHome, PERSONAL_SESSION_STATE_FILENAME)
  return withQueueFileLock(filePath, () => {
    const current = readStateUnlocked(clientHome, {
      verifyHostAlive: true,
      ...(options.expectedSessionNonce !== undefined && options.expectedSessionNonce !== ''
        ? { expectedSessionNonce: options.expectedSessionNonce }
        : {}),
    })
    if (current.hostPid <= 0) {
      return { ok: false, error: 'session_not_active', state: current }
    }
    if (action.kind === 'clear') {
      const nextState: PersonalSessionAllowanceState = {
        ...current,
        updatedAt: new Date().toISOString(),
        allowedPaths: [],
        allowedHosts: [],
      }
      writeAtomicSessionFile(filePath, nextState)
      return { ok: true, state: nextState }
    }
    if (action.kind === 'forget') {
      const nextPaths = action.targetKind === 'path'
        ? current.allowedPaths.filter((item) => item.target !== action.target)
        : current.allowedPaths
      const nextHosts = action.targetKind === 'host'
        ? current.allowedHosts.filter((item) => item.target !== action.target)
        : current.allowedHosts
      const nextState: PersonalSessionAllowanceState = {
        ...current,
        updatedAt: new Date().toISOString(),
        allowedPaths: nextPaths,
        allowedHosts: nextHosts,
      }
      writeAtomicSessionFile(filePath, nextState)
      return { ok: true, state: nextState }
    }
    const candidate = current.pendingRememberables.find((item) => item.eventId === action.eventId)
    if (candidate === undefined) {
      return { ok: false, error: 'rememberable_event_not_found', state: current }
    }
    if (action.kind === 'trust') {
      if (action.scope === 'workspace-env') {
        if (
          candidate.kind !== 'path'
          || candidate.isEnvRule !== true
          || candidate.workspaceDir === undefined
          || candidate.workspaceDir.trim() === ''
          || !isPathInsideRoot(candidate.workspaceDir, candidate.displayTarget)
        ) {
          return { ok: false, error: 'invalid_session_action', state: current }
        }
        addPersonalTrustedAllowance(clientHome, {
          kind: 'workspace-env',
          target: candidate.workspaceDir,
          displayTarget: candidate.workspaceDir,
          ruleId: candidate.ruleId,
        })
        return { ok: true, state: current }
      }
      const normalizedTrusted = candidate.kind === 'path'
        ? normalizePathAllowanceKey(candidate.target)
        : normalizeSessionHostname(candidate.target)
      if (normalizedTrusted === '') {
        return { ok: false, error: 'invalid_session_action', state: current }
      }
      addPersonalTrustedAllowance(clientHome, {
        kind: candidate.kind,
        target: normalizedTrusted,
        displayTarget: candidate.displayTarget,
        ruleId: candidate.ruleId,
      })
      return { ok: true, state: current }
    }
    const nowIso = new Date().toISOString()
    const normalizedTarget = candidate.kind === 'path'
      ? normalizePathAllowanceKey(candidate.target)
      : normalizeSessionHostname(candidate.target)
    if (normalizedTarget === '') {
      return { ok: false, error: 'invalid_session_action', state: current }
    }
    const entry: SessionAllowanceEntry = {
      target: normalizedTarget,
      displayTarget: candidate.displayTarget,
      ruleId: candidate.ruleId,
      addedAt: nowIso,
    }
    const nextPaths = candidate.kind === 'path'
      ? [entry, ...current.allowedPaths.filter((item) => item.target !== normalizedTarget)].slice(0, MAX_ALLOWED_ENTRIES)
      : current.allowedPaths
    const nextHosts = candidate.kind === 'host'
      ? [entry, ...current.allowedHosts.filter((item) => item.target !== normalizedTarget)].slice(0, MAX_ALLOWED_ENTRIES)
      : current.allowedHosts
    const nextState: PersonalSessionAllowanceState = {
      ...current,
      updatedAt: nowIso,
      allowedPaths: nextPaths,
      allowedHosts: nextHosts,
    }
    writeAtomicSessionFile(filePath, nextState)
    return { ok: true, state: nextState }
  })
}

export function parsePersonalSessionAction(raw: unknown): PersonalSessionAction | undefined {
  const rec = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
  if (rec === undefined) return undefined
  if (rec['kind'] === 'clear') return { kind: 'clear' }
  if (rec['kind'] === 'clear-trusted') return { kind: 'clear-trusted' }
  if (rec['kind'] === 'remember' && typeof rec['eventId'] === 'string' && rec['eventId'].trim() !== '') {
    return { kind: 'remember', eventId: rec['eventId'].trim() }
  }
  if (rec['kind'] === 'trust' && typeof rec['eventId'] === 'string' && rec['eventId'].trim() !== '') {
    const rawScope = rec['scope']
    if (rawScope !== undefined && rawScope !== 'exact' && rawScope !== 'workspace-env') return undefined
    return {
      kind: 'trust',
      eventId: rec['eventId'].trim(),
      ...(rawScope !== undefined ? { scope: rawScope } : {}),
    }
  }
  if (
    rec['kind'] === 'forget'
    && (rec['targetKind'] === 'path' || rec['targetKind'] === 'host')
    && typeof rec['target'] === 'string'
    && rec['target'].trim() !== ''
  ) {
    return { kind: 'forget', targetKind: rec['targetKind'], target: rec['target'].trim() }
  }
  if (
    rec['kind'] === 'untrust'
    && (rec['targetKind'] === 'path' || rec['targetKind'] === 'workspace-env' || rec['targetKind'] === 'host')
    && typeof rec['target'] === 'string'
    && rec['target'].trim() !== ''
  ) {
    return { kind: 'untrust', targetKind: rec['targetKind'], target: rec['target'].trim() }
  }
  return undefined
}

export interface HostSessionAllowanceTracker {
  readonly sessionNonce: string
  readonly allowedPaths: ReadonlySet<string>
  readonly allowedHosts: ReadonlySet<string>
  recordPrompt(entry: RememberablePromptEntry): void
  rememberPath(normalizedPath: string, displayTarget?: string, ruleId?: string): void
  rememberHost(hostname: string, ruleId?: string): void
  clear(): void
  snapshot(): { readonly paths: string[]; readonly hosts: string[] }
  reload(): void
  dispose(): void
}

export function createHostSessionAllowanceTracker(options: {
  readonly clientHome: string
  readonly hostPid?: number
  readonly sessionNonce?: string
  readonly pollIntervalMs?: number
}): HostSessionAllowanceTracker {
  const { clientHome } = options
  const hostPid = options.hostPid ?? process.pid
  const envNonce = process.env[SECURITY_SESSION_NONCE_ENV]?.trim()
  const sessionNonce = options.sessionNonce?.trim() || (envNonce && envNonce !== '' ? envNonce : randomBytes(16).toString('hex'))
  const filePath = join(clientHome, PERSONAL_SESSION_STATE_FILENAME)
  const pathsSet = new Set<string>()
  const hostsSet = new Set<string>()
  let pathEntries: SessionAllowanceEntry[] = []
  let hostEntries: SessionAllowanceEntry[] = []
  let disposed = false
  let lastSig = ''

  initPersonalSessionState(clientHome, hostPid, sessionNonce)
  lastSig = fileSignature(filePath)

  const applyFromState = (state: PersonalSessionAllowanceState): void => {
    pathEntries = [...state.allowedPaths]
    hostEntries = [...state.allowedHosts]
    pathsSet.clear()
    for (const item of pathEntries) pathsSet.add(item.target)
    hostsSet.clear()
    for (const item of hostEntries) hostsSet.add(item.target)
  }

  const syncMemorySets = (): void => {
    pathsSet.clear()
    for (const item of pathEntries) pathsSet.add(item.target)
    hostsSet.clear()
    for (const item of hostEntries) hostsSet.add(item.target)
  }

  const reload = (): void => {
    if (disposed) return
    const sigBefore = fileSignature(filePath)
    const state = readStateUnlocked(clientHome, {
      expectedHostPid: hostPid,
      expectedSessionNonce: sessionNonce,
      verifyHostAlive: false,
      preserveOnTransientReadError: true,
    })
    if (state === null) return
    lastSig = sigBefore
    applyFromState(state)
  }

  let watcher: FSWatcher | undefined
  try {
    mkdirSync(clientHome, { recursive: true })
    watcher = watch(clientHome, (_eventType, filename) => {
      if (disposed) return
      if (filename === null || filename === undefined || String(filename) === PERSONAL_SESSION_STATE_FILENAME) {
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
    sessionNonce,
    allowedPaths: pathsSet,
    allowedHosts: hostsSet,
    recordPrompt(entry: RememberablePromptEntry): void {
      if (disposed) return
      const nextState = recordRememberablePrompt(clientHome, hostPid, entry, sessionNonce)
      applyFromState(nextState)
      lastSig = fileSignature(filePath)
    },
    rememberPath(normalizedPath: string, displayTarget = normalizedPath, ruleId = 'manual'): void {
      if (disposed || normalizedPath.trim() === '') return
      const key = normalizePathAllowanceKey(normalizedPath)
      if (key === '') return
      pathEntries = [
        { target: key, displayTarget, ruleId, addedAt: new Date().toISOString() },
        ...pathEntries.filter((item) => item.target !== key),
      ].slice(0, MAX_ALLOWED_ENTRIES)
      syncMemorySets()
      syncPersonalSessionSetsToDisk(clientHome, hostPid, pathEntries, hostEntries, sessionNonce)
      lastSig = fileSignature(filePath)
    },
    rememberHost(hostname: string, ruleId = 'network.plaintext-http'): void {
      if (disposed || hostname.trim() === '') return
      const key = normalizeSessionHostname(hostname)
      if (key === '') return
      hostEntries = [
        { target: key, displayTarget: key, ruleId, addedAt: new Date().toISOString() },
        ...hostEntries.filter((item) => item.target !== key),
      ].slice(0, MAX_ALLOWED_ENTRIES)
      syncMemorySets()
      syncPersonalSessionSetsToDisk(clientHome, hostPid, pathEntries, hostEntries, sessionNonce)
      lastSig = fileSignature(filePath)
    },
    clear(): void {
      pathsSet.clear()
      hostsSet.clear()
      pathEntries = []
      hostEntries = []
      if (!disposed) {
        syncPersonalSessionSetsToDisk(clientHome, hostPid, [], [], sessionNonce)
        lastSig = fileSignature(filePath)
      }
    },
    snapshot(): { readonly paths: string[]; readonly hosts: string[] } {
      return { paths: [...pathsSet], hosts: [...hostsSet] }
    },
    reload,
    dispose(): void {
      if (disposed) return
      disposed = true
      pathsSet.clear()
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
      clearPersonalSessionStateFileIfOwned(clientHome, hostPid, sessionNonce)
    },
  }
}
