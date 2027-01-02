/**
 * Local disk-backed hosting for desktop client installers and auto-generated
 * `dsmatrix-latest.json` update feeds, enabling intranet / restricted enterprise
 * environments to keep client versions aligned with the management server.
 * @module @dsmatrix/server/client-releases
 */

import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { access, mkdir, rename, rm } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { basename, join, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  CLIENT_UPDATE_PLATFORMS,
  CLIENT_VERSION_RE,
  type ClientUpdatePlatform,
} from '@dsmatrix/protocol'
import type { ServerConfig } from './config.ts'
import { retryTransaction, type Db } from './db.ts'
import { HttpError } from './http.ts'

export interface ClientPlatformMeta {
  ext: string
  contentType: string
  defaultSuffix: string
}

export const CLIENT_PLATFORM_META: Record<ClientUpdatePlatform, ClientPlatformMeta> = {
  'mac-arm64': { ext: '.dmg', contentType: 'application/x-apple-diskimage', defaultSuffix: 'mac-arm64.dmg' },
  'mac-x64': { ext: '.dmg', contentType: 'application/x-apple-diskimage', defaultSuffix: 'mac-x64.dmg' },
  'win-x64': { ext: '.exe', contentType: 'application/vnd.microsoft.portable-executable', defaultSuffix: 'win-x64.exe' },
  'win-arm64': { ext: '.exe', contentType: 'application/vnd.microsoft.portable-executable', defaultSuffix: 'win-arm64.exe' },
  'linux-deb-x64': { ext: '.deb', contentType: 'application/vnd.debian.binary-package', defaultSuffix: 'linux-amd64.deb' },
  'linux-deb-arm64': { ext: '.deb', contentType: 'application/vnd.debian.binary-package', defaultSuffix: 'linux-arm64.deb' },
  'linux-x64': { ext: '.AppImage', contentType: 'application/octet-stream', defaultSuffix: 'linux-x86_64.AppImage' },
  'linux-arm64': { ext: '.AppImage', contentType: 'application/octet-stream', defaultSuffix: 'linux-arm64.AppImage' },
}

const FILENAME_PLATFORM_MATCHERS: Array<{ platform: ClientUpdatePlatform; suffixes: readonly string[] }> = [
  { platform: 'mac-arm64', suffixes: ['-mac-arm64.dmg'] },
  { platform: 'mac-x64', suffixes: ['-mac-x64.dmg'] },
  { platform: 'win-arm64', suffixes: ['-win-arm64.exe'] },
  { platform: 'win-x64', suffixes: ['-win-x64.exe'] },
  { platform: 'linux-deb-arm64', suffixes: ['-linux-arm64.deb'] },
  { platform: 'linux-deb-x64', suffixes: ['-linux-amd64.deb', '-linux-x64.deb'] },
  { platform: 'linux-arm64', suffixes: ['-linux-arm64.appimage'] },
  { platform: 'linux-x64', suffixes: ['-linux-x86_64.appimage', '-linux-x64.appimage'] },
]

export function isClientUpdatePlatform(value: unknown): value is ClientUpdatePlatform {
  return typeof value === 'string' && (CLIENT_UPDATE_PLATFORMS as readonly string[]).includes(value)
}

export function normalizeClientVersion(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_release_version')
  const cleaned = value.trim().replace(/^v/i, '')
  if (cleaned === '' || cleaned.length > 64 || !CLIENT_VERSION_RE.test(cleaned)) {
    throw new HttpError(400, 'invalid_release_version')
  }
  return cleaned
}

/** Auto-detect `{ version, platform }` from a standard release artifact name. */
export function parseClientInstallerFilename(rawFilename: string): { version: string; platform: ClientUpdatePlatform } | undefined {
  const name = basename(rawFilename.trim())
  const lower = name.toLowerCase()
  const prefixes = ['dsmatrix-']
  const prefix = prefixes.find(item => lower.startsWith(item))
  if (prefix === undefined) return undefined
  for (const matcher of FILENAME_PLATFORM_MATCHERS) {
    for (const suffix of matcher.suffixes) {
      if (!lower.endsWith(suffix)) continue
      const version = name.slice(prefix.length, name.length - suffix.length)
      if (CLIENT_VERSION_RE.test(version)) return { version, platform: matcher.platform }
    }
  }
  return undefined
}

export interface HostedClientAsset {
  version: string
  platform: ClientUpdatePlatform
  filename: string
  sha256: string
  sizeBytes: number
  uploadedBy: string | null
  uploadedAt: number
  downloadUrl: string
  filePresent: boolean
}

export interface HostedClientRelease {
  version: string
  notes: string
  status: 'draft' | 'published' | 'archived'
  publishedAt: number | null
  createdBy: string | null
  createdAt: number
  updatedAt: number
  assets: HostedClientAsset[]
}

export interface ClientUpdateFeedDocument {
  version: string
  pubDate?: string
  notes?: string
  platforms: Record<string, { url: string; sha256: string }>
}

const MAX_RELEASE_NOTES_CHARS = 32_000

export function createClientReleaseStore(db: Db, tenantId: string, config: ServerConfig, onRevisionBump?: () => void) {
  function tenantDir(): string {
    const root = resolve(config.clientReleasesDir)
    const dir = resolve(root, tenantId)
    if (!dir.startsWith(root + sep)) {
      throw new Error('resolved tenant client releases directory escapes base directory')
    }
    return dir
  }

  function diskPathFor(sha256: string): string {
    return join(tenantDir(), sha256.toLowerCase() + '.bin')
  }

  function downloadUrlFor(sha256: string, filename: string): string {
    const base = config.publicUrl.replace(/\/$/, '')
    return `${base}/v1/client-updates/files/${sha256.toLowerCase()}/${encodeURIComponent(filename)}`
  }

  function safeFilename(requested: string | undefined, version: string, platform: ClientUpdatePlatform): string {
    const meta = CLIENT_PLATFORM_META[platform]
    const extLower = meta.ext.toLowerCase()
    const clean = basename(requested ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')
    if (clean !== '' && clean.toLowerCase().endsWith(extLower) && clean.length > meta.ext.length) {
      const stem = clean.slice(0, -meta.ext.length).slice(0, 120)
      return stem + meta.ext
    }
    return `dsmatrix-${version}-${meta.defaultSuffix}`
  }

  function validateRequestedExtension(requested: string | undefined, platform: ClientUpdatePlatform): void {
    if (requested === undefined || requested.trim() === '') return
    const meta = CLIENT_PLATFORM_META[platform]
    const clean = basename(requested.trim())
    if (!clean.toLowerCase().endsWith(meta.ext.toLowerCase())) {
      throw new HttpError(400, 'invalid_client_installer', `installer filename must end with ${meta.ext} for ${platform}`)
    }
  }

  // Per-digest mutex serializes disk placement, rollback cleanup, and unreferenced pruning so concurrent uploads/deletes of identical installers never drop a live .bin file.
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
      'SELECT COUNT(*) AS n FROM client_release_assets WHERE tenant_id = $1 AND sha256 = $2',
      [tenantId, sha256.toLowerCase()],
    )
    if (Number(ref?.n ?? 0) === 0) {
      await rm(diskPathFor(sha256), { force: true }).catch(() => undefined)
    }
  }

  async function pruneUnreferencedFile(sha256: string): Promise<void> {
    await withSha256Lock(sha256, () => pruneUnreferencedFileLocked(sha256))
  }

  async function saveRelease(rawVersion: unknown, input: { notes?: unknown }, createdBy: string): Promise<HostedClientRelease> {
    const version = normalizeClientVersion(rawVersion)
    const notes = typeof input.notes === 'string' ? input.notes.slice(0, MAX_RELEASE_NOTES_CHARS) : ''
    const now = Date.now()
    await retryTransaction(db, async (tx) => {
      const existing = await tx.get<{ status: string }>(
        'SELECT status FROM client_releases WHERE tenant_id = $1 AND version = $2',
        [tenantId, version],
      )
      if (existing === undefined) {
        await tx.run(
          'INSERT INTO client_releases (tenant_id, version, notes, status, published_at, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, NULL, $5, $6, $6)',
          [tenantId, version, notes, 'draft', createdBy, now],
        )
      } else {
        await tx.run(
          'UPDATE client_releases SET notes = $1, updated_at = $2 WHERE tenant_id = $3 AND version = $4',
          [notes, now, tenantId, version],
        )
      }
    })
    const saved = (await list()).find(item => item.version === version)
    if (saved === undefined) throw new HttpError(404, 'client_release_not_found')
    return saved
  }

  async function uploadAssetFromStream(
    req: IncomingMessage,
    params: { version: unknown; platform: unknown; filename?: string; notes?: string; idleTimeoutMs?: number },
    uploadedBy: string,
  ): Promise<HostedClientAsset> {
    let version: string
    let platform: ClientUpdatePlatform
    try {
      version = normalizeClientVersion(params.version)
      if (!isClientUpdatePlatform(params.platform)) {
        throw new HttpError(400, 'invalid_client_platform')
      }
      platform = params.platform
      validateRequestedExtension(params.filename, platform)

      const contentLengthHeader = req.headers['content-length']
      if (typeof contentLengthHeader === 'string') {
        const declared = Number(contentLengthHeader)
        if (Number.isFinite(declared) && declared > config.clientReleaseMaxBytes) {
          throw new HttpError(413, 'package_too_large', 'client installer exceeds configured maximum size')
        }
      }
    } catch (err) {
      req.resume()
      throw err
    }

    const dir = tenantDir()
    await mkdir(dir, { recursive: true })
    const tmpPath = join(dir, '.tmp-' + randomBytes(8).toString('hex') + '.bin')
    const out = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 })
    const hash = createHash('sha256')
    const idleTimeoutMs = params.idleTimeoutMs ?? 120_000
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
        if (sizeBytes > config.clientReleaseMaxBytes) {
          clearIdleTimer()
          callback(new HttpError(413, 'package_too_large', 'client installer exceeds configured maximum size'))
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
      if (sizeBytes === 0) throw new HttpError(400, 'invalid_client_installer', 'empty upload body')
      const sha256 = hash.digest('hex')
      const filename = safeFilename(params.filename, version, platform)
      const finalPath = diskPathFor(sha256)
      const now = Date.now()
      let replacedSha256: string | undefined

      await withSha256Lock(sha256, async () => {
        if (!existsSync(finalPath)) {
          await rename(tmpPath, finalPath)
          movedToFinal = true
        }
        try {
          let bumped = false
          await retryTransaction(db, async (tx) => {
            bumped = false
            replacedSha256 = undefined
            const release = await tx.get<{ status: string }>(
              'SELECT status FROM client_releases WHERE tenant_id = $1 AND version = $2',
              [tenantId, version],
            )
            if (release === undefined) {
              const notes = typeof params.notes === 'string' ? params.notes.slice(0, MAX_RELEASE_NOTES_CHARS) : ''
              await tx.run(
                'INSERT INTO client_releases (tenant_id, version, notes, status, published_at, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, NULL, $5, $6, $6)',
                [tenantId, version, notes, 'draft', uploadedBy, now],
              )
            } else {
              if (typeof params.notes === 'string') {
                await tx.run(
                  'UPDATE client_releases SET notes = $1, updated_at = $2 WHERE tenant_id = $3 AND version = $4',
                  [params.notes.slice(0, MAX_RELEASE_NOTES_CHARS), now, tenantId, version],
                )
              } else {
                await tx.run(
                  'UPDATE client_releases SET updated_at = $1 WHERE tenant_id = $2 AND version = $3',
                  [now, tenantId, version],
                )
              }
            }
            const prevAsset = await tx.get<{ sha256: string }>(
              'SELECT sha256 FROM client_release_assets WHERE tenant_id = $1 AND version = $2 AND platform = $3',
              [tenantId, version, platform],
            )
            if (prevAsset !== undefined && prevAsset.sha256 !== sha256) replacedSha256 = prevAsset.sha256
            await tx.run(
              'DELETE FROM client_release_assets WHERE tenant_id = $1 AND version = $2 AND platform = $3',
              [tenantId, version, platform],
            )
            await tx.run(
              'INSERT INTO client_release_assets (tenant_id, version, platform, filename, sha256, size_bytes, uploaded_by, uploaded_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
              [tenantId, version, platform, filename, sha256, sizeBytes, uploadedBy, now],
            )
            if (release?.status === 'published') {
              await tx.run('UPDATE tenants SET config_revision = config_revision + 1 WHERE id = $1', [tenantId])
              bumped = true
            }
          })
          if (bumped) onRevisionBump?.()
        } catch (err) {
          await pruneUnreferencedFileLocked(sha256)
          throw err
        }
      })

      if (replacedSha256 !== undefined) await pruneUnreferencedFile(replacedSha256)

      return {
        version,
        platform,
        filename,
        sha256,
        sizeBytes,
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

  async function list(): Promise<HostedClientRelease[]> {
    const releases = await db.all<{
      version: string
      notes: string
      status: 'draft' | 'published' | 'archived'
      published_at: number | null
      created_by: string | null
      created_at: number
      updated_at: number
    }>(
      'SELECT version, notes, status, published_at, created_by, created_at, updated_at FROM client_releases WHERE tenant_id = $1 ORDER BY created_at DESC',
      [tenantId],
    )
    const assets = await db.all<{
      version: string
      platform: ClientUpdatePlatform
      filename: string
      sha256: string
      size_bytes: number
      uploaded_by: string | null
      uploaded_at: number
    }>(
      'SELECT version, platform, filename, sha256, size_bytes, uploaded_by, uploaded_at FROM client_release_assets WHERE tenant_id = $1 ORDER BY platform',
      [tenantId],
    )
    const byVersion = new Map<string, HostedClientAsset[]>()
    for (const row of assets) {
      const filePresent = await access(diskPathFor(row.sha256)).then(() => true, () => false)
      const listForVersion = byVersion.get(row.version) ?? []
      listForVersion.push({
        version: row.version,
        platform: row.platform,
        filename: row.filename,
        sha256: row.sha256,
        sizeBytes: Number(row.size_bytes),
        uploadedBy: row.uploaded_by,
        uploadedAt: Number(row.uploaded_at),
        downloadUrl: downloadUrlFor(row.sha256, row.filename),
        filePresent,
      })
      byVersion.set(row.version, listForVersion)
    }
    const rank = (status: string): number => (status === 'published' ? 0 : status === 'draft' ? 1 : 2)
    return releases
      .map(row => ({
        version: row.version,
        notes: row.notes ?? '',
        status: row.status,
        publishedAt: row.published_at === null ? null : Number(row.published_at),
        createdBy: row.created_by,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        assets: byVersion.get(row.version) ?? [],
      }))
      .sort((a, b) => rank(a.status) - rank(b.status) || b.createdAt - a.createdAt)
  }

  async function publishRelease(rawVersion: unknown): Promise<HostedClientRelease> {
    const version = normalizeClientVersion(rawVersion)
    const now = Date.now()
    await retryTransaction(db, async (tx) => {
      const release = await tx.get<{ version: string }>(
        'SELECT version FROM client_releases WHERE tenant_id = $1 AND version = $2',
        [tenantId, version],
      )
      if (release === undefined) throw new HttpError(404, 'client_release_not_found')
      const assets = await tx.all<{ sha256: string }>(
        'SELECT sha256 FROM client_release_assets WHERE tenant_id = $1 AND version = $2',
        [tenantId, version],
      )
      let hasPresentAsset = false
      for (const asset of assets) {
        if (await access(diskPathFor(asset.sha256)).then(() => true, () => false)) {
          hasPresentAsset = true
          break
        }
      }
      if (!hasPresentAsset) throw new HttpError(400, 'client_release_no_assets')
      await tx.run(
        "UPDATE client_releases SET status = 'archived', updated_at = $1 WHERE tenant_id = $2 AND status = 'published' AND version <> $3",
        [now, tenantId, version],
      )
      await tx.run(
        "UPDATE client_releases SET status = 'published', published_at = $1, updated_at = $1 WHERE tenant_id = $2 AND version = $3",
        [now, tenantId, version],
      )
      await tx.run('UPDATE tenants SET config_revision = config_revision + 1 WHERE id = $1', [tenantId])
    })
    onRevisionBump?.()
    const published = (await list()).find(item => item.version === version)
    if (published === undefined) throw new HttpError(404, 'client_release_not_found')
    return published
  }

  async function unpublishRelease(): Promise<{ version: string | null }> {
    const now = Date.now()
    let previous: string | null = null
    await retryTransaction(db, async (tx) => {
      const current = await tx.get<{ version: string }>(
        "SELECT version FROM client_releases WHERE tenant_id = $1 AND status = 'published'",
        [tenantId],
      )
      if (current === undefined) return
      previous = current.version
      await tx.run(
        "UPDATE client_releases SET status = 'archived', updated_at = $1 WHERE tenant_id = $2 AND status = 'published'",
        [now, tenantId],
      )
      await tx.run('UPDATE tenants SET config_revision = config_revision + 1 WHERE id = $1', [tenantId])
    })
    if (previous !== null) onRevisionBump?.()
    return { version: previous }
  }

  async function deleteAsset(rawVersion: unknown, rawPlatform: unknown): Promise<{ version: string; platform: ClientUpdatePlatform; filename: string; sha256: string }> {
    const version = normalizeClientVersion(rawVersion)
    if (!isClientUpdatePlatform(rawPlatform)) throw new HttpError(400, 'invalid_client_platform')
    const platform = rawPlatform
    let removed: { filename: string; sha256: string } | undefined
    let bumped = false
    await retryTransaction(db, async (tx) => {
      bumped = false
      const release = await tx.get<{ status: string }>(
        'SELECT status FROM client_releases WHERE tenant_id = $1 AND version = $2',
        [tenantId, version],
      )
      if (release === undefined) throw new HttpError(404, 'client_release_not_found')
      const asset = await tx.get<{ filename: string; sha256: string }>(
        'SELECT filename, sha256 FROM client_release_assets WHERE tenant_id = $1 AND version = $2 AND platform = $3',
        [tenantId, version, platform],
      )
      if (asset === undefined) throw new HttpError(404, 'client_asset_not_found')
      if (release.status === 'published') {
        const remaining = await tx.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM client_release_assets WHERE tenant_id = $1 AND version = $2 AND platform <> $3',
          [tenantId, version, platform],
        )
        if (Number(remaining?.n ?? 0) === 0) throw new HttpError(409, 'client_release_published_empty')
      }
      await tx.run(
        'DELETE FROM client_release_assets WHERE tenant_id = $1 AND version = $2 AND platform = $3',
        [tenantId, version, platform],
      )
      await tx.run('UPDATE client_releases SET updated_at = $1 WHERE tenant_id = $2 AND version = $3', [Date.now(), tenantId, version])
      if (release.status === 'published') {
        await tx.run('UPDATE tenants SET config_revision = config_revision + 1 WHERE id = $1', [tenantId])
        bumped = true
      }
      removed = asset
    })
    if (bumped) onRevisionBump?.()
    if (removed === undefined) throw new HttpError(404, 'client_asset_not_found')
    await pruneUnreferencedFile(removed.sha256)
    return { version, platform, filename: removed.filename, sha256: removed.sha256 }
  }

  async function deleteRelease(rawVersion: unknown): Promise<{ version: string; assetsRemoved: number }> {
    const version = normalizeClientVersion(rawVersion)
    let sha256s: string[] = []
    await retryTransaction(db, async (tx) => {
      const release = await tx.get<{ status: string }>(
        'SELECT status FROM client_releases WHERE tenant_id = $1 AND version = $2',
        [tenantId, version],
      )
      if (release === undefined) throw new HttpError(404, 'client_release_not_found')
      if (release.status === 'published') throw new HttpError(409, 'client_release_is_published')
      const assets = await tx.all<{ sha256: string }>(
        'SELECT sha256 FROM client_release_assets WHERE tenant_id = $1 AND version = $2',
        [tenantId, version],
      )
      sha256s = assets.map(item => item.sha256)
      await tx.run('DELETE FROM client_release_assets WHERE tenant_id = $1 AND version = $2', [tenantId, version])
      await tx.run('DELETE FROM client_releases WHERE tenant_id = $1 AND version = $2', [tenantId, version])
    })
    for (const digest of new Set(sha256s)) await pruneUnreferencedFile(digest)
    return { version, assetsRemoved: sha256s.length }
  }

  async function publishedVersion(): Promise<string | undefined> {
    const row = await db.get<{ version: string }>(
      "SELECT version FROM client_releases WHERE tenant_id = $1 AND status = 'published'",
      [tenantId],
    )
    if (row === undefined) return undefined
    const assets = await db.all<{ sha256: string }>(
      'SELECT sha256 FROM client_release_assets WHERE tenant_id = $1 AND version = $2',
      [tenantId, row.version],
    )
    for (const asset of assets) {
      const present = await access(diskPathFor(asset.sha256)).then(() => true, () => false)
      if (present) return row.version
    }
    return undefined
  }

  async function publishedFeed(): Promise<ClientUpdateFeedDocument> {
    const release = await db.get<{ version: string; notes: string; published_at: number | null }>(
      "SELECT version, notes, published_at FROM client_releases WHERE tenant_id = $1 AND status = 'published'",
      [tenantId],
    )
    if (release === undefined) {
      return { version: '0.0.0', platforms: {} }
    }
    const rows = await db.all<{ platform: ClientUpdatePlatform; filename: string; sha256: string }>(
      'SELECT platform, filename, sha256 FROM client_release_assets WHERE tenant_id = $1 AND version = $2 ORDER BY platform',
      [tenantId, release.version],
    )
    const platforms: Record<string, { url: string; sha256: string }> = {}
    for (const row of rows) {
      const filePresent = await access(diskPathFor(row.sha256)).then(() => true, () => false)
      if (!filePresent) continue
      platforms[row.platform] = {
        url: downloadUrlFor(row.sha256, row.filename),
        sha256: row.sha256,
      }
    }
    if (Object.keys(platforms).length === 0) {
      return { version: '0.0.0', platforms: {} }
    }
    return {
      version: release.version,
      ...release.published_at !== null && { pubDate: new Date(Number(release.published_at)).toISOString() },
      ...release.notes.trim() !== '' && { notes: release.notes },
      platforms,
    }
  }

  async function publishedRelease(): Promise<HostedClientRelease | undefined> {
    const release = await db.get<{
      version: string
      notes: string
      status: 'draft' | 'published' | 'archived'
      published_at: number | null
      created_by: string | null
      created_at: number
      updated_at: number
    }>(
      "SELECT version, notes, status, published_at, created_by, created_at, updated_at FROM client_releases WHERE tenant_id = $1 AND status = 'published'",
      [tenantId],
    )
    if (release === undefined) return undefined
    const rows = await db.all<{
      version: string
      platform: ClientUpdatePlatform
      filename: string
      sha256: string
      size_bytes: number
      uploaded_by: string | null
      uploaded_at: number
    }>(
      'SELECT version, platform, filename, sha256, size_bytes, uploaded_by, uploaded_at FROM client_release_assets WHERE tenant_id = $1 AND version = $2 ORDER BY platform',
      [tenantId, release.version],
    )
    const assets: HostedClientAsset[] = []
    for (const row of rows) {
      const filePresent = await access(diskPathFor(row.sha256)).then(() => true, () => false)
      if (!filePresent) continue
      assets.push({
        version: row.version,
        platform: row.platform,
        filename: row.filename,
        sha256: row.sha256,
        sizeBytes: Number(row.size_bytes),
        uploadedBy: row.uploaded_by,
        uploadedAt: Number(row.uploaded_at),
        downloadUrl: downloadUrlFor(row.sha256, row.filename),
        filePresent: true,
      })
    }
    if (assets.length === 0) return undefined
    return {
      version: release.version,
      notes: release.notes ?? '',
      status: release.status,
      publishedAt: release.published_at === null ? null : Number(release.published_at),
      createdBy: release.created_by,
      createdAt: Number(release.created_at),
      updatedAt: Number(release.updated_at),
      assets,
    }
  }

  async function resolveDownload(rawSha256: string, options?: { publishedOnly?: boolean }): Promise<{
    sha256: string
    filename: string
    sizeBytes: number
    filePath: string
    contentType: string
  } | undefined> {
    if (!/^[0-9a-f]{64}$/i.test(rawSha256)) return undefined
    const sha256 = rawSha256.toLowerCase()
    const row = options?.publishedOnly === true
      ? await db.get<{ platform: ClientUpdatePlatform; filename: string; size_bytes: number }>(
        `SELECT a.platform, a.filename, a.size_bytes
         FROM client_release_assets a
         JOIN client_releases r ON r.tenant_id = a.tenant_id AND r.version = a.version
         WHERE a.tenant_id = $1 AND a.sha256 = $2 AND r.status = 'published'
         LIMIT 1`,
        [tenantId, sha256],
      )
      : await db.get<{ platform: ClientUpdatePlatform; filename: string; size_bytes: number }>(
        'SELECT platform, filename, size_bytes FROM client_release_assets WHERE tenant_id = $1 AND sha256 = $2 LIMIT 1',
        [tenantId, sha256],
      )
    if (row === undefined) return undefined
    const meta = CLIENT_PLATFORM_META[row.platform]
    return {
      sha256,
      filename: row.filename,
      sizeBytes: Number(row.size_bytes),
      filePath: diskPathFor(sha256),
      contentType: meta?.contentType ?? 'application/octet-stream',
    }
  }

  async function resolveAssetByVersionPlatform(rawVersion: unknown, rawPlatform: unknown): Promise<{
    sha256: string
    filename: string
    sizeBytes: number
    filePath: string
    contentType: string
  } | undefined> {
    const version = normalizeClientVersion(rawVersion)
    if (!isClientUpdatePlatform(rawPlatform)) throw new HttpError(400, 'invalid_client_platform')
    const row = await db.get<{ platform: ClientUpdatePlatform; filename: string; sha256: string; size_bytes: number }>(
      'SELECT platform, filename, sha256, size_bytes FROM client_release_assets WHERE tenant_id = $1 AND version = $2 AND platform = $3 LIMIT 1',
      [tenantId, version, rawPlatform],
    )
    if (row === undefined) return undefined
    const meta = CLIENT_PLATFORM_META[row.platform]
    return {
      sha256: row.sha256,
      filename: row.filename,
      sizeBytes: Number(row.size_bytes),
      filePath: diskPathFor(row.sha256),
      contentType: meta?.contentType ?? 'application/octet-stream',
    }
  }

  return {
    dir: tenantDir,
    saveRelease,
    uploadAssetFromStream,
    list,
    publishRelease,
    unpublishRelease,
    deleteAsset,
    deleteRelease,
    publishedVersion,
    publishedRelease,
    publishedFeed,
    resolveDownload,
    resolveAssetByVersionPlatform,
  }
}

export type ClientReleaseStore = ReturnType<typeof createClientReleaseStore>
