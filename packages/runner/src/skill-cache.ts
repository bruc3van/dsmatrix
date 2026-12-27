/**
 * Content-addressed read-only skill bundle cache shared across runs on the same runner node.
 * Downloads missing bundles using the run-scoped gateway key (`GET /v1/skills/bundles/:sha256`),
 * verifies `sha256(canonicalJson(files))`, and atomically writes `<cacheDir>/skill-bundles/<sha256>.json`
 * containing the raw `files` map expected by `@dsmatrix/runtime-reconciler`.
 */

import { createHash, createPrivateKey, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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
const MAX_CACHED_JSON_BYTES = MAX_SKILL_BUNDLE_BYTES + 2 * 1024 * 1024

function makeWritableBeforeOverwrite(targetPath: string): void {
  if (!existsSync(targetPath)) return
  try {
    chmodSync(targetPath, 0o600)
  } catch (_chmodErr) {
    // Ignore permission errors on filesystems without POSIX mode bits.
  }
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
}): Promise<SkillCacheStats> {
  const dir = join(params.cacheDir, 'skill-bundles')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const baseUrl = params.serverUrl.replace(/\/+$/, '')
  const doFetch = params.fetchImpl ?? fetch
  const seen = new Set<string>()
  let hits = 0
  let fetched = 0

  for (const skill of params.desiredState.skills ?? []) {
    const bundle = skill.bundle
    const digest = typeof bundle?.sha256 === 'string' ? bundle.sha256.toLowerCase() : ''
    if (bundle === undefined || !SHA256_RE.test(digest) || seen.has(digest)) continue
    seen.add(digest)
    const targetPath = join(dir, `${digest}.json`)
    if (existsSync(targetPath)) {
      const verifyCached = (): boolean => {
        const st = lstatSync(targetPath)
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CACHED_JSON_BYTES) return false
        const parsed: unknown = JSON.parse(readFileSync(targetPath, 'utf8'))
        const checked = validateSkillFiles(parsed, '$.files')
        if (!checked.ok) return false
        const entries = Object.entries(checked.value)
        const totalBytes = entries.reduce((sum, [, text]) => sum + Buffer.byteLength(text, 'utf8'), 0)
        if (entries.length !== bundle.fileCount || totalBytes !== bundle.totalBytes) return false
        const actual = createHash('sha256').update(canonicalJson(checked.value)).digest('hex')
        return actual === digest
      }
      let cacheValid = false
      try {
        cacheValid = verifyCached()
      } catch (_corruptCache) {
        // Re-fetch corrupt cache entry from the server.
      }
      if (cacheValid) {
        hits += 1
        continue
      }
      // Remove tampered or symlinked entry before writing verified bundle.
      makeWritableBeforeOverwrite(targetPath)
      rmSync(targetPath, { force: true })
    }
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
    const res = await doFetch(`${baseUrl}${pathWithQuery}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      throw new Error(`failed to fetch skill bundle ${digest}: HTTP ${String(res.status)}`)
    }
    const rawText = await res.text()
    if (Buffer.byteLength(rawText, 'utf8') > MAX_CACHED_JSON_BYTES) {
      throw new Error(`skill bundle ${digest} exceeds maximum allowed size`)
    }
    const payload: unknown = JSON.parse(rawText)
    const filesField = (payload !== null && typeof payload === 'object' && 'files' in payload)
      ? (payload as { files?: unknown }).files
      : payload
    const checked = validateSkillFiles(filesField, '$.files')
    if (!checked.ok) {
      throw new Error(`invalid skill bundle ${digest}: ${checked.reason}`)
    }
    const entries = Object.entries(checked.value)
    const totalBytes = entries.reduce((sum, [, text]) => sum + Buffer.byteLength(text, 'utf8'), 0)
    if (entries.length !== bundle.fileCount || totalBytes !== bundle.totalBytes) {
      throw new Error(`skill bundle metadata mismatch for ${digest}`)
    }
    const canonical = canonicalJson(checked.value)
    const actual = createHash('sha256').update(canonical).digest('hex')
    if (actual !== digest) {
      throw new Error(`skill bundle digest mismatch for ${digest}: got ${actual}`)
    }
    const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmpPath, canonical, { mode: 0o400 })
      makeWritableBeforeOverwrite(targetPath)
      renameSync(tmpPath, targetPath)
    } finally {
      rmSync(tmpPath, { force: true })
    }
    fetched += 1
  }

  return { hits, fetched, dir }
}
