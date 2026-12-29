/**
 * Content-addressed read-only skill bundle cache shared across runs on the same runner node.
 * Downloads missing bundles using the run-scoped gateway key (`GET /v1/skills/bundles/:sha256`),
 * verifies `sha256(canonicalJson(files))`, and atomically writes `<cacheDir>/skill-bundles/<sha256>.json`
 * containing the raw `files` map expected by `@dsmatrix/runtime-reconciler`.
 */

import { createHash, createPrivateKey, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  API,
  canonicalJson,
  createDeviceProof,
  MAX_SKILL_BUNDLE_BYTES,
  RUNNER_ID_HEADER,
  RUNNER_LEASE_HEADER,
  RUNNER_PROOF_HEADER,
  validateSkillFiles,
  type DesiredState,
} from '@dsmatrix/protocol'

export interface SkillCacheStats {
  hits: number
  fetched: number
  dir: string
}

const SHA256_RE = /^[0-9a-f]{64}$/iu
const BUNDLE_FILE_RE = /^([0-9a-f]{64})\.json$/iu
const MAX_CACHED_JSON_BYTES = MAX_SKILL_BUNDLE_BYTES + 2 * 1024 * 1024
export const DEFAULT_SKILL_CACHE_MAX_FILES = 200
export const DEFAULT_SKILL_CACHE_MAX_BYTES = 256 * 1024 * 1024
const STALE_TMP_AGE_MS = 3_600_000

function touchMtimeBestEffort(targetPath: string): void {
  const now = new Date()
  try {
    utimesSync(targetPath, now, now)
  } catch (_utimeErr) {
    // Read-only mode or platform filesystem may reject utimes on cached bundles.
  }
}

const IGNORABLE_REMOVE_CODES = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES', 'EROFS'])

function tryRemoveCachedFile(targetPath: string): boolean {
  let st
  try {
    st = lstatSync(targetPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== undefined && IGNORABLE_REMOVE_CODES.has(code)) return false
    throw err
  }
  try {
    if (st.isSymbolicLink()) {
      unlinkSync(targetPath)
      return true
    }
    makeWritableBeforeOverwrite(targetPath)
    rmSync(targetPath, { force: true })
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== undefined && IGNORABLE_REMOVE_CODES.has(code)) return false
    throw err
  }
}

function renameWithWinRetry(tmpFile: string, targetFile: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmpFile, targetFile)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
        if (code === 'EPERM' || code === 'EACCES') {
          makeWritableBeforeOverwrite(targetFile)
        }
        const end = Date.now() + 20 * (attempt + 1)
        while (Date.now() < end) { /* short Windows handle-release backoff */ }
        continue
      }
      throw err
    }
  }
}

export function pruneSkillBundleCache(
  dir: string,
  options?: {
    maxFiles?: number
    maxBytes?: number
    keepDigests?: ReadonlySet<string>
    now?: number
  },
): { removedFiles: number; removedBytes: number } {
  if (!existsSync(dir)) return { removedFiles: 0, removedBytes: 0 }
  const maxFiles = Math.max(1, Math.floor(options?.maxFiles ?? DEFAULT_SKILL_CACHE_MAX_FILES))
  const maxBytes = Math.max(1, Math.floor(options?.maxBytes ?? DEFAULT_SKILL_CACHE_MAX_BYTES))
  const now = options?.now ?? Date.now()
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (_readDirErr) {
    return { removedFiles: 0, removedBytes: 0 }
  }

  let removedFiles = 0
  let removedBytes = 0
  const bundles: Array<{ digest: string; fullPath: string; size: number; mtimeMs: number }> = []
  let totalBytes = 0

  for (const name of entries) {
    const fullPath = join(dir, name)
    let st
    try {
      st = lstatSync(fullPath)
    } catch (_statErr) {
      continue
    }
    if (st.isSymbolicLink() || !st.isFile()) continue
    if (name.endsWith('.tmp')) {
      if (now - st.mtimeMs >= STALE_TMP_AGE_MS && tryRemoveCachedFile(fullPath)) {
        removedFiles += 1
        removedBytes += st.size
      }
      continue
    }
    const match = BUNDLE_FILE_RE.exec(name)
    if (match === null || match[1] === undefined) continue
    bundles.push({ digest: match[1].toLowerCase(), fullPath, size: st.size, mtimeMs: st.mtimeMs })
    totalBytes += st.size
  }

  if (bundles.length <= maxFiles && totalBytes <= maxBytes) {
    return { removedFiles, removedBytes }
  }

  bundles.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let remainingFiles = bundles.length
  let remainingBytes = totalBytes
  for (const item of bundles) {
    if (remainingFiles <= maxFiles && remainingBytes <= maxBytes) break
    if (options?.keepDigests?.has(item.digest) === true) continue
    if (!tryRemoveCachedFile(item.fullPath)) continue
    remainingFiles -= 1
    remainingBytes -= item.size
    removedFiles += 1
    removedBytes += item.size
  }
  return { removedFiles, removedBytes }
}

function makeWritableBeforeOverwrite(targetPath: string): void {
  let st
  try {
    st = lstatSync(targetPath)
  } catch (_missingErr) {
    return
  }
  if (st.isSymbolicLink()) return
  try {
    chmodSync(targetPath, 0o600)
  } catch (_chmodErr) {
    // Ignore permission errors on filesystems without POSIX mode bits.
  }
}

export function verifyCachedSkillBundleFile(
  targetPath: string,
  expectedDigest: string,
  expectedMeta?: { fileCount: number; totalBytes: number },
): boolean {
  try {
    const st = lstatSync(targetPath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CACHED_JSON_BYTES) return false
    const parsed: unknown = JSON.parse(readFileSync(targetPath, 'utf8'))
    const checked = validateSkillFiles(parsed, '$.files')
    if (!checked.ok) return false
    if (expectedMeta !== undefined) {
      const entries = Object.entries(checked.value)
      const totalBytes = entries.reduce((sum, [, text]) => sum + Buffer.byteLength(text, 'utf8'), 0)
      if (entries.length !== expectedMeta.fileCount || totalBytes !== expectedMeta.totalBytes) return false
    }
    const actual = createHash('sha256').update(canonicalJson(checked.value)).digest('hex')
    return actual === expectedDigest
  } catch (_corruptCache) {
    // Re-fetch corrupt or unreadable cache entry from the server.
    return false
  }
}

export function writeSkillBundleAtomic(
  targetPath: string,
  expectedDigest: string,
  filesField: unknown,
  expectedMeta?: { fileCount: number; totalBytes: number },
  options?: { mode?: number },
): void {
  const checked = validateSkillFiles(filesField, '$.files')
  if (!checked.ok) {
    throw new Error(`invalid skill bundle ${expectedDigest}: ${checked.reason}`)
  }
  if (expectedMeta !== undefined) {
    const entries = Object.entries(checked.value)
    const totalBytes = entries.reduce((sum, [, text]) => sum + Buffer.byteLength(text, 'utf8'), 0)
    if (entries.length !== expectedMeta.fileCount || totalBytes !== expectedMeta.totalBytes) {
      throw new Error(`skill bundle metadata mismatch for ${expectedDigest}`)
    }
  }
  const canonical = canonicalJson(checked.value)
  const actual = createHash('sha256').update(canonical).digest('hex')
  if (actual !== expectedDigest) {
    throw new Error(`skill bundle digest mismatch for ${expectedDigest}: got ${actual}`)
  }
  const mode = options?.mode ?? 0o400
  const tmpPath = `${targetPath}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmpPath, canonical, { mode, flag: 'wx' })
    let existingSt
    try {
      existingSt = lstatSync(targetPath)
    } catch (_absentTarget) {
      // Target path does not exist yet; proceed directly to atomic rename.
    }
    if (existingSt?.isSymbolicLink() === true) {
      unlinkSync(targetPath)
    } else if (existingSt !== undefined) {
      makeWritableBeforeOverwrite(targetPath)
    }
    renameWithWinRetry(tmpPath, targetPath)
  } finally {
    tryRemoveCachedFile(tmpPath)
  }
}

export async function ensureSkillBundlesInDir(params: {
  dir: string
  desiredState: DesiredState
  fetchBundle: (digest: string, signal?: AbortSignal) => Promise<unknown>
  fileMode?: number
  signal?: AbortSignal
}): Promise<SkillCacheStats> {
  mkdirSync(params.dir, { recursive: true, mode: 0o700 })
  const seen = new Set<string>()
  let hits = 0
  let fetched = 0

  const isAborted = (sig?: AbortSignal): boolean => sig?.aborted === true
  for (const skill of params.desiredState.skills ?? []) {
    if (isAborted(params.signal)) {
      throw new Error('skill_prefetch_aborted')
    }
    const bundle = skill.bundle
    const digest = typeof bundle?.sha256 === 'string' ? bundle.sha256.toLowerCase() : ''
    if (bundle === undefined || !SHA256_RE.test(digest) || seen.has(digest)) continue
    seen.add(digest)
    const expectedMeta = typeof bundle.fileCount === 'number' && typeof bundle.totalBytes === 'number'
      ? { fileCount: bundle.fileCount, totalBytes: bundle.totalBytes }
      : undefined
    const targetPath = join(params.dir, `${digest}.json`)
    if (existsSync(targetPath)) {
      if (verifyCachedSkillBundleFile(targetPath, digest, expectedMeta)) {
        touchMtimeBestEffort(targetPath)
        hits += 1
        continue
      }
      // Remove tampered, truncated, or symlinked entry before writing verified bundle.
      tryRemoveCachedFile(targetPath)
    }
    const fetchedFiles = await params.fetchBundle(digest, params.signal)
    if (isAborted(params.signal)) {
      throw new Error('skill_prefetch_aborted')
    }
    writeSkillBundleAtomic(
      targetPath,
      digest,
      fetchedFiles,
      expectedMeta,
      params.fileMode !== undefined ? { mode: params.fileMode } : undefined,
    )
    fetched += 1
  }

  pruneSkillBundleCache(params.dir, { keepDigests: seen })
  return { hits, fetched, dir: params.dir }
}

export async function ensureSkillBundlesCached(params: {
  serverUrl: string
  gatewayKey: string
  desiredState: DesiredState
  cacheDir: string
  runnerAuth?: {
    runnerId: string
    privateKeyPem: string
    leaseToken: string
  }
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<SkillCacheStats> {
  const dir = join(params.cacheDir, 'skill-bundles')
  const baseUrl = params.serverUrl.replace(/\/+$/, '')
  const doFetch = params.fetchImpl ?? fetch
  return ensureSkillBundlesInDir({
    dir,
    desiredState: params.desiredState,
    fileMode: 0o400,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
    fetchBundle: async (digest, signal) => {
      const pathWithQuery = `${API.skillBundles}/${digest}`
      const headers: Record<string, string> = {}
      if (params.gatewayKey !== '') {
        headers['authorization'] = `Bearer ${params.gatewayKey}`
      } else if (params.runnerAuth !== undefined) {
        const proof = createDeviceProof(createPrivateKey(params.runnerAuth.privateKeyPem), 'GET', pathWithQuery, Date.now(), '')
        headers[RUNNER_ID_HEADER] = params.runnerAuth.runnerId
        headers[RUNNER_PROOF_HEADER] = proof
        headers[RUNNER_LEASE_HEADER] = params.runnerAuth.leaseToken
      } else {
        throw new Error(`no credentials available to fetch skill bundle ${digest}`)
      }
      const reqSignal = signal !== undefined
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000)
      const res = await doFetch(`${baseUrl}${pathWithQuery}`, {
        method: 'GET',
        headers,
        signal: reqSignal,
      })
      if (!res.ok) {
        throw new Error(`failed to fetch skill bundle ${digest}: HTTP ${String(res.status)}`)
      }
      const rawText = await res.text()
      if (Buffer.byteLength(rawText, 'utf8') > MAX_CACHED_JSON_BYTES) {
        throw new Error(`skill bundle ${digest} exceeds maximum allowed size`)
      }
      const payload: unknown = JSON.parse(rawText)
      return (payload !== null && typeof payload === 'object' && 'files' in payload)
        ? (payload as { files?: unknown }).files
        : payload
    },
  })
}
