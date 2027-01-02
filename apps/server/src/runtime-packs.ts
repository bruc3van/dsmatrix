/**
 * Local disk-backed hosting for offline Agent runtime zip packages.
 * Enables console administrators to upload and manage Channel B packages so
 * clients download directly from the management server without an external file host.
 * @module @dsmatrix/server/runtime-packs
 */

import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { access, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { basename, join, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { crc32, inflateRaw } from 'node:zlib'
import {
  AGENT_RUNTIME_PLATFORMS,
  AGENT_RUNTIME_PUBLIC_KEYS,
  isSignedDocument,
  verifyDocument,
  type AgentRuntimePlatform,
  type ProfileSpec,
  type PublicKeyRecord,
} from '@dsmatrix/protocol'
import type { ServerConfig } from './config.ts'
import { retryTransaction, type Db } from './db.ts'
import { HttpError } from './http.ts'

const inflateRawAsync = promisify(inflateRaw)

const MAX_MANIFEST_BYTES = 1 * 1024 * 1024
const MAX_TOTAL_ENTRIES = 50_000
const MAX_CD_BYTES = 16 * 1024 * 1024
const EOCD_SIG = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

export interface HostedRuntimePack {
  sha256: string
  platform: AgentRuntimePlatform
  runtimeVersion: string
  pythonVersion: string
  filename: string
  sizeBytes: number
  signed: boolean
  uploadedBy: string | null
  uploadedAt: number
  downloadUrl: string
  filePresent: boolean
}

function readU64LE(buf: Buffer, offset: number): number {
  const val = Number(buf.readBigUInt64LE(offset))
  if (!Number.isSafeInteger(val)) throw new HttpError(400, 'invalid_runtime_pack', 'zip64 offset out of range')
  return val
}

async function readExact(fh: Awaited<ReturnType<typeof open>>, length: number, position: number, fileSize: number): Promise<Buffer> {
  if (!Number.isSafeInteger(length) || length < 0 || !Number.isSafeInteger(position) || position < 0 || position + length > fileSize) {
    throw new HttpError(400, 'invalid_runtime_pack', 'zip read range out of bounds')
  }
  const buf = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await fh.read(buf, filled, length - filled, position + filled)
    if (bytesRead === 0) throw new HttpError(400, 'invalid_runtime_pack', 'unexpected EOF in zip archive')
    filled += bytesRead
  }
  return buf
}

function parseZip64Extra(extra: Buffer, needUncomp: boolean, needComp: boolean, needOffset: boolean): {
  uncompressedSize?: number
  compressedSize?: number
  localHeaderOffset?: number
} {
  let pos = 0
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos)
    const size = extra.readUInt16LE(pos + 2)
    pos += 4
    if (pos + size > extra.length) break
    if (id === 0x0001) {
      let cur = pos
      const out: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } = {}
      if (needUncomp) {
        if (cur + 8 > pos + size) throw new HttpError(400, 'invalid_runtime_pack', 'truncated zip64 uncompressed size')
        out.uncompressedSize = readU64LE(extra, cur)
        cur += 8
      }
      if (needComp) {
        if (cur + 8 > pos + size) throw new HttpError(400, 'invalid_runtime_pack', 'truncated zip64 compressed size')
        out.compressedSize = readU64LE(extra, cur)
        cur += 8
      }
      if (needOffset) {
        if (cur + 8 > pos + size) throw new HttpError(400, 'invalid_runtime_pack', 'truncated zip64 local header offset')
        out.localHeaderOffset = readU64LE(extra, cur)
      }
      return out
    }
    pos += size
  }
  return {}
}

interface ZipManifestEntry {
  method: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

async function findManifestInCentralDirectory(
  fh: Awaited<ReturnType<typeof open>>,
  cdOffset: number,
  cdSize: number,
  totalEntries: number,
  totalSize: number,
): Promise<ZipManifestEntry | undefined> {
  const cdBuf = await readExact(fh, cdSize, cdOffset, totalSize)
  let pos = 0
  let manifestEntry: ZipManifestEntry | undefined

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdBuf.length) {
      throw new HttpError(400, 'invalid_runtime_pack', 'truncated central directory header')
    }
    if (cdBuf.readUInt32LE(pos) !== CD_SIG) {
      throw new HttpError(400, 'invalid_runtime_pack', 'corrupt central directory header')
    }
    const flags = cdBuf.readUInt16LE(pos + 8)
    const method = cdBuf.readUInt16LE(pos + 10)
    const entryCrc = cdBuf.readUInt32LE(pos + 16)
    let compSize = cdBuf.readUInt32LE(pos + 20)
    let uncompSize = cdBuf.readUInt32LE(pos + 24)
    const nameLen = cdBuf.readUInt16LE(pos + 28)
    const extraLen = cdBuf.readUInt16LE(pos + 30)
    const commentLen = cdBuf.readUInt16LE(pos + 32)
    let lfhOff = cdBuf.readUInt32LE(pos + 42)
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdBuf.length) {
      throw new HttpError(400, 'invalid_runtime_pack', 'truncated central directory entry fields')
    }
    if ((flags & 0x0001) !== 0) {
      throw new HttpError(400, 'invalid_runtime_pack', 'encrypted zip entries are not allowed')
    }
    const nameBuf = cdBuf.subarray(pos + 46, pos + 46 + nameLen)
    const name = (flags & 0x0800) !== 0 ? nameBuf.toString('utf8') : nameBuf.toString('latin1')
    if (name.toLowerCase() === 'runtime.json') {
      if (name !== 'runtime.json' || manifestEntry !== undefined) {
        throw new HttpError(400, 'invalid_runtime_pack', 'duplicate or case-mismatched runtime.json entry')
      }
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || lfhOff === 0xffffffff) {
        const z64Extra = parseZip64Extra(
          cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen),
          uncompSize === 0xffffffff,
          compSize === 0xffffffff,
          lfhOff === 0xffffffff,
        )
        if (uncompSize === 0xffffffff && z64Extra.uncompressedSize === undefined) {
          throw new HttpError(400, 'invalid_runtime_pack', 'missing zip64 uncompressed size')
        }
        if (compSize === 0xffffffff && z64Extra.compressedSize === undefined) {
          throw new HttpError(400, 'invalid_runtime_pack', 'missing zip64 compressed size')
        }
        if (lfhOff === 0xffffffff && z64Extra.localHeaderOffset === undefined) {
          throw new HttpError(400, 'invalid_runtime_pack', 'missing zip64 local header offset')
        }
        uncompSize = z64Extra.uncompressedSize ?? uncompSize
        compSize = z64Extra.compressedSize ?? compSize
        lfhOff = z64Extra.localHeaderOffset ?? lfhOff
      }
      if (method === 0 && compSize !== uncompSize) {
        throw new HttpError(400, 'invalid_runtime_pack', 'stored runtime.json size mismatch')
      }
      manifestEntry = { method, crc32: entryCrc, compressedSize: compSize, uncompressedSize: uncompSize, localHeaderOffset: lfhOff }
    }
    pos = headerEnd
  }

  return manifestEntry
}

/** Extract and validate `runtime.json` from a ZIP file using bounded tail/header reads. */
export async function readRuntimeManifestPayloadFromZip(zipPath: string): Promise<{
  payload: Record<string, unknown>
  parsedDoc: unknown
}> {
  const fileStat = await stat(zipPath)
  const totalSize = fileStat.size
  if (totalSize < 22) throw new HttpError(400, 'invalid_runtime_pack', 'file is not a zip archive')

  const fh = await open(zipPath, 'r')
  try {
    const tailLen = Math.min(totalSize, 65_557)
    const tailStart = totalSize - tailLen
    const tail = await readExact(fh, tailLen, tailStart, totalSize)

    let eocdOffset = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
        eocdOffset = i
        break
      }
    }
    if (eocdOffset < 0) throw new HttpError(400, 'invalid_runtime_pack', 'zip end-of-central-directory missing')
    if (tail.readUInt16LE(eocdOffset + 4) !== 0 || tail.readUInt16LE(eocdOffset + 6) !== 0) {
      throw new HttpError(400, 'invalid_runtime_pack', 'multi-disk zip archives are not supported')
    }

    let cdSize = tail.readUInt32LE(eocdOffset + 12)
    let cdOffset = tail.readUInt32LE(eocdOffset + 16)
    let totalEntries = tail.readUInt16LE(eocdOffset + 10)

    const eocdAbsPos = tailStart + eocdOffset
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff || totalEntries === 0xffff) {
      if (eocdAbsPos < 20) throw new HttpError(400, 'invalid_runtime_pack', 'zip64 locator missing')
      const locator = await readExact(fh, 20, eocdAbsPos - 20, totalSize)
      if (locator.readUInt32LE(0) !== ZIP64_EOCD_LOCATOR_SIG) {
        throw new HttpError(400, 'invalid_runtime_pack', 'zip64 locator missing')
      }
      if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) > 1) {
        throw new HttpError(400, 'invalid_runtime_pack', 'multi-disk zip64 archive is not supported')
      }
      const z64Off = readU64LE(locator, 8)
      const z64 = await readExact(fh, 56, z64Off, totalSize)
      if (z64.readUInt32LE(0) !== ZIP64_EOCD_SIG) throw new HttpError(400, 'invalid_runtime_pack', 'invalid zip64 eocd')
      if (z64.readUInt32LE(16) !== 0 || z64.readUInt32LE(20) !== 0) {
        throw new HttpError(400, 'invalid_runtime_pack', 'multi-disk zip64 eocd is not supported')
      }
      totalEntries = readU64LE(z64, 32)
      cdSize = readU64LE(z64, 40)
      cdOffset = readU64LE(z64, 48)
    }

    if (totalEntries > MAX_TOTAL_ENTRIES || cdSize > MAX_CD_BYTES || cdOffset + cdSize > totalSize) {
      throw new HttpError(400, 'invalid_runtime_pack', 'zip central directory bounds exceeded')
    }

    const manifestEntry = await findManifestInCentralDirectory(fh, cdOffset, cdSize, totalEntries, totalSize)

    if (manifestEntry === undefined) throw new HttpError(400, 'invalid_runtime_pack', 'zip is missing runtime.json')
    if (manifestEntry.uncompressedSize > MAX_MANIFEST_BYTES || manifestEntry.compressedSize > MAX_MANIFEST_BYTES) {
      throw new HttpError(400, 'invalid_runtime_pack', 'runtime.json exceeds size limit')
    }

    const lfh = await readExact(fh, 30, manifestEntry.localHeaderOffset, totalSize)
    if (lfh.readUInt32LE(0) !== LFH_SIG) throw new HttpError(400, 'invalid_runtime_pack', 'invalid local file header')
    if ((lfh.readUInt16LE(6) & 0x0001) !== 0) {
      throw new HttpError(400, 'invalid_runtime_pack', 'encrypted runtime.json is not allowed')
    }
    const dataOffset = manifestEntry.localHeaderOffset + 30 + lfh.readUInt16LE(26) + lfh.readUInt16LE(28)
    const compBuf = await readExact(fh, manifestEntry.compressedSize, dataOffset, totalSize)

    let rawJsonBuf: Buffer
    if (manifestEntry.method === 0) {
      rawJsonBuf = compBuf
    } else if (manifestEntry.method === 8) {
      try {
        rawJsonBuf = await inflateRawAsync(compBuf, { maxOutputLength: MAX_MANIFEST_BYTES })
      } catch {
        throw new HttpError(400, 'invalid_runtime_pack', 'corrupt compressed runtime.json')
      }
    } else {
      throw new HttpError(400, 'invalid_runtime_pack', 'unsupported compression method for runtime.json')
    }

    if (crc32(rawJsonBuf) !== manifestEntry.crc32 || rawJsonBuf.length !== manifestEntry.uncompressedSize) {
      throw new HttpError(400, 'invalid_runtime_pack', 'runtime.json checksum mismatch')
    }

    let parsedDoc: unknown
    try {
      parsedDoc = JSON.parse(rawJsonBuf.toString('utf8')) as unknown
    } catch {
      throw new HttpError(400, 'invalid_runtime_pack', 'runtime.json is not valid JSON')
    }

    let payload: unknown = parsedDoc
    if (isSignedDocument(parsedDoc)) {
      payload = parsedDoc.payload
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new HttpError(400, 'invalid_runtime_pack', 'invalid runtime manifest payload')
    }
    return { payload: payload as Record<string, unknown>, parsedDoc }
  } finally {
    await fh.close()
  }
}

export async function readRuntimeManifestFromZip(
  zipPath: string,
  publicKeys: readonly PublicKeyRecord[] = AGENT_RUNTIME_PUBLIC_KEYS,
): Promise<{
  platform: AgentRuntimePlatform
  runtimeVersion: string
  pythonVersion: string
  signed: boolean
}> {
  const { payload: rec, parsedDoc } = await readRuntimeManifestPayloadFromZip(zipPath)
  let signed = false
  let verifiedRec = rec
  if (isSignedDocument(parsedDoc)) {
    const verified = verifyDocument(parsedDoc, publicKeys)
    if (!verified.ok) {
      throw new HttpError(400, 'invalid_runtime_pack_signature', 'runtime pack signature verification failed')
    }
    signed = true
    verifiedRec = verified.value as Record<string, unknown>
  }
  if (verifiedRec['schema'] !== 'dsmatrix/agent-runtime-manifest' || verifiedRec['version'] !== 1) {
    throw new HttpError(400, 'invalid_runtime_pack', 'unsupported runtime manifest schema or version')
  }
  const platform = verifiedRec['platform']
  if (typeof platform !== 'string' || !(AGENT_RUNTIME_PLATFORMS as readonly string[]).includes(platform)) {
    throw new HttpError(400, 'invalid_runtime_pack', 'unsupported runtime pack platform')
  }
  const typedPlatform = platform as AgentRuntimePlatform
  const runtimeVersion = verifiedRec['runtimeVersion']
  const pythonVersion = verifiedRec['pythonVersion']
  if (typeof runtimeVersion !== 'string' || !/^\d+\.\d+\.\d+-r\d+$/.test(runtimeVersion)) {
    throw new HttpError(400, 'invalid_runtime_pack', 'invalid runtimeVersion')
  }
  if (typeof pythonVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(pythonVersion)) {
    throw new HttpError(400, 'invalid_runtime_pack', 'invalid pythonVersion')
  }
  if (!Array.isArray(verifiedRec['entries']) || verifiedRec['entries'].length === 0 || verifiedRec['entries'].length > MAX_TOTAL_ENTRIES) {
    throw new HttpError(400, 'invalid_runtime_pack', 'invalid manifest entries')
  }

  return { platform: typedPlatform, runtimeVersion, pythonVersion, signed }
}

export function createRuntimePackStore(db: Db, tenantId: string, config: ServerConfig) {
  function tenantDir(): string {
    const root = resolve(config.runtimePacksDir)
    const dir = resolve(root, tenantId)
    if (!dir.startsWith(root + sep)) {
      throw new Error('resolved tenant runtime pack directory escapes base directory')
    }
    return dir
  }

  function diskPathFor(sha256: string): string {
    return join(tenantDir(), sha256.toLowerCase() + '.zip')
  }

  function downloadUrlFor(sha256: string, filename: string): string {
    const base = config.publicUrl.replace(/\/$/, '')
    return `${base}/v1/runtime-packs/${sha256.toLowerCase()}/${encodeURIComponent(filename)}`
  }

  function safeFilename(requested: string | undefined, runtimeVersion: string, platform: AgentRuntimePlatform): string {
    const clean = basename(requested ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')
    if (clean !== '' && clean.toLowerCase().endsWith('.zip') && clean.length > 4) {
      const stem = clean.slice(0, -4).slice(0, 116)
      return stem + '.zip'
    }
    return `dsmatrix-agent-runtime-${runtimeVersion}-${platform}.zip`
  }

  // Per-digest mutex serializes disk placement, rollback cleanup, and removal so concurrent uploads/deletes of identical packs never drop a live .zip file.
  const digestLocks = new Map<string, Promise<void>>()

  async function withSha256Lock<T>(sha256: string, fn: () => Promise<T>): Promise<T> {
    const key = sha256.toLowerCase()
    const prev = digestLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>(resolve => { release = resolve })
    const tail = prev.then(() => next)
    digestLocks.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (digestLocks.get(key) === tail) digestLocks.delete(key)
    }
  }

  async function pruneUnreferencedFileLocked(sha256: string): Promise<void> {
    const ref = await db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM agent_runtime_packages WHERE tenant_id = $1 AND sha256 = $2',
      [tenantId, sha256.toLowerCase()],
    )
    if (Number(ref?.n ?? 0) === 0) {
      await rm(diskPathFor(sha256), { force: true }).catch(() => undefined)
    }
  }

  async function uploadFromStream(
    req: IncomingMessage,
    requestedFilename: string | undefined,
    uploadedBy: string,
    options?: { idleTimeoutMs?: number; publicKeys?: readonly PublicKeyRecord[] },
  ): Promise<HostedRuntimePack> {
    const contentLengthHeader = req.headers['content-length']
    if (typeof contentLengthHeader === 'string') {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > config.runtimePackMaxBytes) {
        req.resume()
        throw new HttpError(413, 'package_too_large', 'runtime pack exceeds configured maximum size')
      }
    }

    const dir = tenantDir()
    await mkdir(dir, { recursive: true })
    const tmpPath = join(dir, '.tmp-' + randomBytes(8).toString('hex') + '.zip')
    const out = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 })
    const hash = createHash('sha256')
    const idleTimeoutMs = options?.idleTimeoutMs ?? 120_000
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
    }
    let sizeBytes = 0
    const meter = new Transform({
      transform(rawChunk, _encoding, callback) {
        armIdleTimer()
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array)
        sizeBytes += chunk.length
        if (sizeBytes > config.runtimePackMaxBytes) {
          clearIdleTimer()
          callback(new HttpError(413, 'package_too_large', 'runtime pack exceeds configured maximum size'))
          return
        }
        hash.update(chunk)
        callback(null, chunk)
      },
      flush(callback) {
        clearIdleTimer()
        callback()
      },
      destroy(err, callback) {
        clearIdleTimer()
        callback(err)
      },
    })
    const armIdleTimer = (): void => {
      clearIdleTimer()
      if (idleTimeoutMs <= 0) return
      idleTimer = setTimeout(() => {
        meter.destroy(new HttpError(408, 'upload_timeout', 'upload stream stalled'))
      }, idleTimeoutMs)
      idleTimer.unref()
    }
    armIdleTimer()

    let movedToFinal = false
    try {
      await pipeline(req, meter, out)
      if (sizeBytes === 0) throw new HttpError(400, 'invalid_runtime_pack', 'empty upload body')
      const sha256 = hash.digest('hex')
      const meta = await readRuntimeManifestFromZip(tmpPath, options?.publicKeys ?? AGENT_RUNTIME_PUBLIC_KEYS)
      const filename = safeFilename(requestedFilename, meta.runtimeVersion, meta.platform)
      const finalPath = diskPathFor(sha256)
      const now = Date.now()
      await withSha256Lock(sha256, async () => {
        if (!existsSync(finalPath)) {
          await rename(tmpPath, finalPath)
          movedToFinal = true
        }
        try {
          await retryTransaction(db, async (tx) => {
            await tx.run('DELETE FROM agent_runtime_packages WHERE tenant_id = $1 AND sha256 = $2', [tenantId, sha256])
            await tx.run(
              'INSERT INTO agent_runtime_packages (tenant_id, sha256, platform, runtime_version, python_version, filename, size_bytes, signed, uploaded_by, uploaded_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
              [tenantId, sha256, meta.platform, meta.runtimeVersion, meta.pythonVersion, filename, sizeBytes, meta.signed ? 1 : 0, uploadedBy, now],
            )
          })
        } catch (err) {
          await pruneUnreferencedFileLocked(sha256)
          throw err
        }
      })

      return {
        sha256,
        platform: meta.platform,
        runtimeVersion: meta.runtimeVersion,
        pythonVersion: meta.pythonVersion,
        filename,
        sizeBytes,
        signed: meta.signed,
        uploadedBy,
        uploadedAt: now,
        downloadUrl: downloadUrlFor(sha256, filename),
        filePresent: true,
      }
    } finally {
      if (!out.closed) {
        out.destroy()
        await new Promise<void>(resolveClose => {
          if (out.closed) { resolveClose(); return }
          out.once('close', () => { resolveClose() })
          setTimeout(resolveClose, 500)
        })
      }
      if (!movedToFinal) {
        await rm(tmpPath, { force: true }).catch(() => undefined)
      }
    }
  }

  async function list(): Promise<HostedRuntimePack[]> {
    const rows = await db.all<{
      sha256: string
      platform: AgentRuntimePlatform
      runtime_version: string
      python_version: string
      filename: string
      size_bytes: number
      signed: number
      uploaded_by: string | null
      uploaded_at: number
    }>(
      'SELECT sha256, platform, runtime_version, python_version, filename, size_bytes, signed, uploaded_by, uploaded_at FROM agent_runtime_packages WHERE tenant_id = $1 ORDER BY uploaded_at DESC',
      [tenantId],
    )
    return Promise.all(rows.map(async (row) => {
      const filePresent = await access(diskPathFor(row.sha256)).then(() => true, () => false)
      return {
        sha256: row.sha256,
        platform: row.platform,
        runtimeVersion: row.runtime_version,
        pythonVersion: row.python_version,
        filename: row.filename,
        sizeBytes: Number(row.size_bytes),
        signed: Number(row.signed) === 1,
        uploadedBy: row.uploaded_by,
        uploadedAt: Number(row.uploaded_at),
        downloadUrl: downloadUrlFor(row.sha256, row.filename),
        filePresent,
      }
    }))
  }

  async function resolveDownload(rawSha256: string): Promise<{
    sha256: string
    filename: string
    sizeBytes: number
    filePath: string
  } | undefined> {
    if (!/^[0-9a-f]{64}$/i.test(rawSha256)) return undefined
    const sha256 = rawSha256.toLowerCase()
    const row = await db.get<{ filename: string; size_bytes: number }>(
      'SELECT filename, size_bytes FROM agent_runtime_packages WHERE tenant_id = $1 AND sha256 = $2',
      [tenantId, sha256],
    )
    if (row === undefined) return undefined
    const filePath = diskPathFor(sha256)
    return { sha256, filename: row.filename, sizeBytes: Number(row.size_bytes), filePath }
  }

  async function remove(rawSha256: string, force = false): Promise<{
    sha256: string
    filename: string
    platform: string
    runtimeVersion: string
  }> {
    if (!/^[0-9a-f]{64}$/i.test(rawSha256)) throw new HttpError(404, 'runtime_pack_not_found')
    const sha256 = rawSha256.toLowerCase()
    const existing = await withSha256Lock(sha256, async () => {
      const row = await retryTransaction(db, async (tx) => {
        const found = await tx.get<{ filename: string; platform: string; runtime_version: string }>(
          'SELECT filename, platform, runtime_version FROM agent_runtime_packages WHERE tenant_id = $1 AND sha256 = $2',
          [tenantId, sha256],
        )
        if (found === undefined) throw new HttpError(404, 'runtime_pack_not_found')

        if (!force) {
          const activeProfiles = await tx.all<{ id: string; name: string; spec: string }>(
            'SELECT p.id, p.name, v.spec FROM profiles p JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version WHERE p.tenant_id = $1 AND p.archived_at IS NULL ORDER BY p.name',
            [tenantId],
          )
          const affected = activeProfiles.filter((profileRow) => {
            const parsed = JSON.parse(profileRow.spec) as ProfileSpec
            return Object.values(parsed.agentRuntime?.packages ?? {}).some(pkg => pkg?.sha256?.toLowerCase() === sha256)
          })
          if (affected.length > 0) {
            throw new HttpError(409, 'runtime_pack_in_use', 'runtime pack is referenced by profiles', {
              profiles: affected.map(p => ({ id: p.id, name: p.name })),
            })
          }
        }

        const removed = await tx.run('DELETE FROM agent_runtime_packages WHERE tenant_id = $1 AND sha256 = $2', [tenantId, sha256])
        if (removed === 0) throw new HttpError(404, 'runtime_pack_not_found')
        return found
      })
      await pruneUnreferencedFileLocked(sha256)
      return row
    })

    return {
      sha256,
      filename: existing.filename,
      platform: existing.platform,
      runtimeVersion: existing.runtime_version,
    }
  }

  return { dir: tenantDir, uploadFromStream, list, resolveDownload, remove }
}

export type RuntimePackStore = ReturnType<typeof createRuntimePackStore>
