/**
 * Shared artifact fence, MIME inference, and authenticated control-bridge binary
 * upload helpers for `@dsmatrix/plugin-enterprise-host` (`telemetry`,
 * `host-session-runner`, and `browser-pool-tools`).
 * Zero static imports of `@deepseek-ai/*`, `zod`, or `electron`.
 */

import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { basename, isAbsolute, relative, sep } from 'node:path'
import type { ControlBridgeCredentials } from './bridge-client.ts'

export const FORBIDDEN_ARTIFACT_BASENAMES = new Set([
  '.credentials.yaml',
  '.env',
  '.env.local',
  '.dsmatrix-managed.json',
  'runner-state.enc.json',
  'user-state.enc.json',
  'plugin-policy.json',
  '.dsmatrix-plugin-policy.json',
  'cordis.patch.yml',
  'enterprise-locked.patch.yml',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
  '.pgpass',
  '.envrc',
])

const FORBIDDEN_ARTIFACT_PATH_SUFFIXES = [
  '/.aws/credentials',
  '/.aws/config',
  '/.kube/config',
  '/.git/config',
  '/.ssh/config',
  '/.docker/config.json',
  '/.config/gh/hosts.yml',
] as const

const FORBIDDEN_ARTIFACT_PATH_SEGMENTS = [
  '/.ssh/',
  '/.gnupg/',
] as const

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  zip: 'application/zip',
  mp4: 'video/mp4',
}

const READ_CHUNK_BYTES = 64 * 1024

export function isPathInsideRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

export function isSensitiveArtifactName(filePath: string): boolean {
  const normalized = '/' + filePath.replaceAll('\\', '/').toLowerCase().replace(/^\/+/u, '')
  for (const segment of FORBIDDEN_ARTIFACT_PATH_SEGMENTS) {
    if (normalized.includes(segment)) return true
  }
  for (const suffix of FORBIDDEN_ARTIFACT_PATH_SUFFIXES) {
    if (normalized.endsWith(suffix)) return true
  }
  const base = basename(filePath).toLowerCase()
  if (FORBIDDEN_ARTIFACT_BASENAMES.has(base)) return true
  if (base.startsWith('.env.')) return true
  if (base.startsWith('.vnc-pass-')) return true
  if (base.startsWith('.dsmatrix-managed') && base.endsWith('.json')) return true
  if (
    base.endsWith('.pem')
    || base.endsWith('.key')
    || base.endsWith('.p12')
    || base.endsWith('.pfx')
    || base.endsWith('.jks')
    || base.endsWith('.keystore')
  ) return true
  return false
}

export function inferArtifactMimeType(filePath: string): string {
  const base = basename(filePath).toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return 'application/octet-stream'
  const ext = base.slice(dot + 1)
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

export interface UploadArtifactOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export function uploadBufferToBridgeArtifact(
  creds: ControlBridgeCredentials,
  artifactPath: string,
  relPath: string,
  data: Buffer,
  contentType = 'application/octet-stream',
  optionsOrTimeout?: number | UploadArtifactOptions,
): Promise<{ ok: boolean; status: number }> {
  const timeoutMs = typeof optionsOrTimeout === 'number'
    ? optionsOrTimeout
    : (optionsOrTimeout?.timeoutMs ?? 30_000)
  const signal = typeof optionsOrTimeout === 'object' ? optionsOrTimeout.signal : undefined
  if (signal?.aborted === true) {
    return Promise.reject(new Error('artifact_upload_aborted'))
  }
  const sha256 = createHash('sha256').update(data).digest('hex')
  const normalizedPath = `${artifactPath}${artifactPath.includes('?') ? '&' : '?'}relPath=${encodeURIComponent(relPath)}`
  const headers: Record<string, string> = {
    authorization: `Bearer ${creds.token}`,
    'content-type': contentType,
    'content-length': String(data.byteLength),
    'x-artifact-rel-path': encodeURIComponent(relPath),
    'x-dsmatrix-content-sha256': sha256,
  }
  const isHttp = creds.endpoint.startsWith('http://') || creds.endpoint.startsWith('https://')
  const isHttps = creds.endpoint.startsWith('https://')
  return new Promise((resolveReq, rejectReq) => {
    let settled = false
    const finishResolve = (res: { ok: boolean; status: number }): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolveReq(res)
    }
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      rejectReq(err)
    }
    const reqOpts: http.RequestOptions = isHttp
      ? (() => {
          const target = new URL(normalizedPath, creds.endpoint)
          return {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: target.pathname + target.search,
            method: 'POST',
            headers,
            timeout: timeoutMs,
          }
        })()
      : {
          socketPath: creds.endpoint,
          path: normalizedPath,
          method: 'POST',
          headers,
          timeout: timeoutMs,
        }
    const requester = isHttps ? https.request : http.request
    const req = requester(reqOpts, (res) => {
      res.resume()
      res.once('error', (err) => finishReject(err))
      res.once('aborted', () => finishReject(new Error('artifact_upload_response_aborted')))
      res.once('close', () => {
        if (!res.complete) finishReject(new Error('artifact_upload_response_closed'))
      })
      res.once('end', () => {
        const status = res.statusCode ?? 0
        finishResolve({ ok: status >= 200 && status < 300, status })
      })
    })
    const onAbort = (): void => {
      req.destroy(new Error('artifact_upload_aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.once('timeout', () => req.destroy(new Error('artifact_upload_timeout')))
    req.once('error', (err) => finishReject(err))
    req.end(data)
  })
}

export interface BoundedArtifactFile {
  readonly data: Buffer
  readonly digest: string
  readonly contentType: string
}

export function readBoundedFileForArtifact(
  realPath: string,
  allowedRoots?: readonly string[],
  maxBytes = 20 * 1024 * 1024,
): BoundedArtifactFile | undefined {
  let fd: number | undefined
  try {
    if (allowedRoots !== undefined && allowedRoots.length === 0) return undefined
    // Windows lacks O_NOFOLLOW; verify lstat immediately before opening.
    if (typeof constants.O_NOFOLLOW !== 'number') {
      const lst = lstatSync(realPath)
      if (!lst.isFile() || lst.isSymbolicLink()) return undefined
    }
    const verifiedReal = realpathSync(realPath)
    if (isSensitiveArtifactName(verifiedReal)) return undefined
    if (allowedRoots !== undefined && !allowedRoots.some((root) => isPathInsideRoot(verifiedReal, root))) {
      return undefined
    }
    const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0)
    fd = openSync(realPath, openFlags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return undefined
    const chunks: Buffer[] = []
    let total = 0
    const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1))
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.byteLength, null)
      if (n <= 0) break
      total += n
      if (total > maxBytes) return undefined
      chunks.push(Buffer.from(scratch.subarray(0, n)))
    }
    if (total === 0) return undefined
    const data = Buffer.concat(chunks, total)
    const digest = createHash('sha256').update(data).digest('hex')
    const contentType = inferArtifactMimeType(realPath)
    return { data, digest, contentType }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch (_closeErr) {
        // Ignore fd close failure during artifact upload cleanup.
      }
    }
  }
}

export async function uploadFileToBridgeArtifact(
  creds: ControlBridgeCredentials,
  artifactPath: string,
  realPath: string,
  relPath: string,
  maxBytes = 20 * 1024 * 1024,
  options?: UploadArtifactOptions & { readonly allowedRoots?: readonly string[] },
): Promise<{ ok: boolean; status: number; digest?: string } | undefined> {
  const file = readBoundedFileForArtifact(realPath, options?.allowedRoots, maxBytes)
  if (file === undefined) return undefined
  const res = await uploadBufferToBridgeArtifact(creds, artifactPath, relPath, file.data, file.contentType, options)
  return { ...res, digest: file.digest }
}
