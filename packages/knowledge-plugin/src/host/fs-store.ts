import { type KnowledgeAttachmentRef, type KnowledgeCreationPolicy, normalizePosixPath } from '../shared/types.ts'
import { AUDIT_YIELD_EVERY, type DesiredSpacesFile, type DesiredSpaceSummary, isInsideDir, isLockError, isValidSha256, isValidSlug, type LedgerDocument, type LedgerFileEntry, type LedgerSpaceEntry, LOCK_RETRY_DELAYS_MS, MAX_PRUNE_DEPTH, MAX_PRUNE_ENTRIES, SAFE_SPACE_ID_RE, type ServerSpaceSummaryResponse, sleep, type SyncEngineHost, yieldEventLoop } from './sync-types.ts'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, open, opendir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export function makeTreeWritable(target: string): void {
  let info
  try { info = lstatSync(target) } catch { return }
  if (info.isSymbolicLink()) return
  if (info.isDirectory()) {
    try { chmodSync(target, 0o755) } catch (_chmodErr) { /* best-effort writable bit before delete */ }
    let entries: string[] = []
    try { entries = readdirSync(target) } catch { return }
    for (const name of entries) {
      makeTreeWritable(join(target, name))
    }
    return
  }
  // On POSIX, unlinking only needs parent directory write permission; chmod on a hardlink strips 0o444 from `.objects/`.
  if (process.platform === 'win32') {
    try { chmodSync(target, 0o644) } catch (_chmodErr) { /* best-effort writable bit before delete */ }
  }
}

export async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt <= LOCK_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await rename(src, dest)
      return
    } catch (error) {
      const delay = LOCK_RETRY_DELAYS_MS[attempt]
      if (!isLockError(error) || delay === undefined) throw error
      if (process.platform === 'win32' && existsSync(dest)) {
        try { chmodSync(dest, 0o644) } catch (_chmodErr) { /* best-effort writable bit before retry */ }
      }
      await sleep(delay)
    }
  }
}

export async function makeReadOnly(path: string): Promise<void> {
  await chmod(path, 0o444).catch(() => undefined)
}

export async function makeWritableAndRemove(path: string): Promise<void> {
  const info = await lstat(path).catch(() => undefined)
  if (info === undefined) return
  if (info.isSymbolicLink()) {
    await removeSymlinkOrJunction(path)
    return
  }
  if (process.platform === 'win32') {
    await chmod(path, 0o644).catch(() => undefined)
  }
  await rm(path, { force: true })
}

export async function removeSymlinkOrJunction(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'ENOENT') return
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR' || code === 'EACCES' || code === 'ERR_FS_EISDIR')) {
      try {
        await rmdir(path)
      } catch (rmdirErr) {
        if ((rmdirErr as { code?: unknown } | null)?.code === 'ENOENT') return
        throw rmdirErr
      }
      return
    }
    throw error
  }
}

export function ensureSafeParentDirectories(root: string, target: string, createMissing: boolean): void {
  const normalizedRoot = resolve(root)
  const parent = dirname(resolve(target))
  const rel = relative(normalizedRoot, parent)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
    throw new Error('path escapes knowledge space')
  }

  let rootInfo
  try {
    rootInfo = lstatSync(normalizedRoot)
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
    if (!createMissing) return
    mkdirSync(normalizedRoot, { recursive: true })
    rootInfo = lstatSync(normalizedRoot)
  }
  if (rootInfo.isSymbolicLink()) throw new Error('knowledge space directory must not be a symbolic link')
  if (!rootInfo.isDirectory()) throw new Error('knowledge space path is not a directory')

  let current = normalizedRoot
  const segments = rel === '' ? [] : rel.split(sep).filter(Boolean)
  for (const segment of segments) {
    current = join(current, segment)
    let info
    try {
      info = lstatSync(current)
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error
      if (!createMissing) break
      mkdirSync(current)
      info = lstatSync(current)
    }
    if (info.isSymbolicLink()) throw new Error('knowledge space parent directory must not be a symbolic link')
    if (!info.isDirectory()) throw new Error('knowledge space parent path is not a directory')
  }
}

export function computePhysicalBytes(spaces: Iterable<LedgerSpaceEntry>): number {
  const uniqueObjects = new Map<string, number>()
  let extraCopyBytes = 0
  for (const space of spaces) {
    for (const file of Object.values(space.files)) {
      if (!uniqueObjects.has(file.sha256)) {
        uniqueObjects.set(file.sha256, file.sizeBytes)
      }
      if (file.linkMode === 'copy') {
        extraCopyBytes += file.sizeBytes
      }
    }
  }
  let total = extraCopyBytes
  for (const bytes of uniqueObjects.values()) total += bytes
  return total
}

export const HARDLINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'ENOSYS', 'EACCES', 'EINVAL', 'EROFS'])

export async function materializeFromObject(objectPath: string, destPath: string, spaceRoot: string): Promise<'hardlink' | 'copy'> {
  ensureSafeParentDirectories(spaceRoot, destPath, true)
  const existing = await lstat(destPath).catch(() => undefined)
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      await removeSymlinkOrJunction(destPath)
    } else if (existing.isDirectory()) {
      if (!isInsideDir(spaceRoot, destPath)) {
        throw new Error('destination path is a directory')
      }
      const handle = await opendir(destPath)
      let hasEntries = false
      try {
        hasEntries = (await handle.read()) !== null
      } finally {
        await handle.close().catch(() => undefined)
      }
      if (hasEntries) {
        throw new Error('destination path is a directory')
      }
      await rmdir(destPath)
    } else if (process.platform === 'win32') {
      // Windows requires clearing the read-only attribute before replacing a file; restore CAS read-only in finally.
      await chmod(destPath, 0o644).catch(() => undefined)
    }
  }
  const tmp = destPath + '.kb-' + randomBytes(6).toString('hex') + '.tmp'
  let linkMode: 'hardlink' | 'copy' = 'hardlink'
  try {
    try {
      await link(objectPath, tmp)
    } catch (linkErr) {
      const code = (linkErr as { code?: unknown } | null)?.code
      if (typeof code !== 'string' || !HARDLINK_FALLBACK_CODES.has(code)) {
        throw linkErr
      }
      linkMode = 'copy'
      try {
        await copyFile(objectPath, tmp, constants.COPYFILE_FICLONE)
      } catch (_cowErr) {
        // CoW clone unsupported on this filesystem; fall back to standard file copy.
        await copyFile(objectPath, tmp)
      }
    }
    if (process.platform !== 'win32') {
      await makeReadOnly(tmp)
    }
    try {
      await renameWithRetry(tmp, destPath)
    } catch (error) {
      await makeWritableAndRemove(tmp).catch(() => undefined)
      throw error
    }
    if (process.platform === 'win32') {
      await makeReadOnly(destPath)
    }
    return linkMode
  } finally {
    if (process.platform === 'win32') {
      await makeReadOnly(objectPath)
    }
  }
}

export async function sha256File(path: string): Promise<string> {
  const fh = await open(path, 'r')
  try {
    const hash = createHash('sha256')
    const stream = fh.createReadStream()
    for await (const chunk of stream) {
      hash.update(chunk as Buffer)
    }
    return hash.digest('hex')
  } finally {
    await fh.close().catch(() => undefined)
  }
}

  export function applySubscriptionOverrides(ctx: SyncEngineHost, list: readonly DesiredSpaceSummary[]): DesiredSpaceSummary[] {
    return list.map((space) => {
      const override = ctx.subscriptionOverrides.get(space.id)
      if (override === undefined) return space
      if (space.subscribed === override) {
        ctx.subscriptionOverrides.delete(space.id)
        return space
      }
      return { ...space, subscribed: override }
    })
  }

  export function readDesiredCatalogFromDisk(ctx: SyncEngineHost): { hash: string; spaces: DesiredSpaceSummary[]; creationPolicy?: KnowledgeCreationPolicy; parseError?: string } {
    let raw: string
    try {
      raw = readFileSync(ctx.desiredFile, 'utf8')
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'ENOENT') return { hash: 'missing', spaces: [] }
      return { hash: 'error', spaces: [], parseError: error instanceof Error ? error.message : String(error) }
    }
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex')
    try {
      const parsed = JSON.parse(raw) as DesiredSpacesFile | DesiredSpaceSummary[]
      const list = Array.isArray(parsed) ? parsed : parsed.spaces
      const creationPolicy = !Array.isArray(parsed) && parsed !== null && typeof parsed === 'object'
        ? parsed.creationPolicy
        : undefined
      if (!Array.isArray(list)) return { hash, spaces: [], parseError: 'invalid desired-spaces structure', ...(creationPolicy !== undefined ? { creationPolicy } : {}) }
      return {
        hash,
        spaces: list,
        ...(creationPolicy !== undefined ? { creationPolicy } : {}),
      }
    } catch (error) {
      return { hash, spaces: [], parseError: error instanceof Error ? error.message : String(error) }
    }
  }

  export function readDesiredCatalog(ctx: SyncEngineHost): { spaces: DesiredSpaceSummary[]; creationPolicy?: KnowledgeCreationPolicy; parseError?: string } {
    const disk = ctx.readDesiredCatalogFromDisk()
    if (ctx.serverCatalogOverlay !== undefined) {
      if (ctx.serverCatalogOverlay.baseDesiredHash === disk.hash) {
        return {
          spaces: ctx.applySubscriptionOverrides(ctx.serverCatalogOverlay.spaces),
          ...(ctx.serverCatalogOverlay.creationPolicy !== undefined ? { creationPolicy: ctx.serverCatalogOverlay.creationPolicy } : {}),
        }
      }
      ctx.serverCatalogOverlay = undefined
    }
    return {
      spaces: ctx.applySubscriptionOverrides(disk.spaces),
      ...(disk.creationPolicy !== undefined ? { creationPolicy: disk.creationPolicy } : {}),
      ...(disk.parseError !== undefined ? { parseError: disk.parseError } : {}),
    }
  }

  export function readDesiredSpaces(ctx: SyncEngineHost): DesiredSpaceSummary[] {
    return ctx.readDesiredCatalog().spaces
  }

  export function toDesiredSpaceSummary(ctx: SyncEngineHost, space: ServerSpaceSummaryResponse): DesiredSpaceSummary {
    return {
      id: space.id,
      slug: space.slug,
      name: space.name,
      ...(space.description !== undefined && space.description !== '' ? { description: space.description } : {}),
      ...(space.spaceType !== undefined ? { spaceType: space.spaceType } : {}),
      ...(space.isManager === true ? { isManager: true } : {}),
      permission: space.permission,
      syncPolicy: space.effectiveSyncMode ?? space.syncPolicy,
      subscribed: space.subscribed,
      ...(space.allowContributions !== undefined ? { allowContributions: space.allowContributions } : {}),
      ...(space.manifestRevision !== undefined ? { manifestRevision: space.manifestRevision } : {}),
      ...(space.manifestHash !== undefined ? { manifestHash: space.manifestHash } : {}),
      ...(space.maintainPrefixes !== undefined && space.maintainPrefixes.some(p => p !== '')
        ? { maintainPrefixes: space.maintainPrefixes.filter(p => p !== '') }
        : {}),
      ...(typeof space.autoSyncMaxFileBytes === 'number' && Number.isSafeInteger(space.autoSyncMaxFileBytes) && space.autoSyncMaxFileBytes > 0
        ? { autoSyncMaxFileBytes: space.autoSyncMaxFileBytes }
        : {}),
    }
  }

  export function spaceLedgerPath(ctx: SyncEngineHost, spaceId: string): string {
    if (!SAFE_SPACE_ID_RE.test(spaceId)) {
      throw new Error('invalid knowledge space id for ledger')
    }
    return join(ctx.ledgerDir, `${spaceId}.json`)
  }

  export function readLedgerSync(ctx: SyncEngineHost, fresh = false): LedgerDocument {
    if (!fresh && ctx.ledgerLoaded) {
      const spaces: Record<string, LedgerSpaceEntry> = {}
      for (const [id, entry] of ctx.ledgerSpaces.entries()) spaces[id] = entry
      return { version: 1, spaces }
    }
    const loaded = new Map<string, LedgerSpaceEntry>()
    if (existsSync(ctx.ledgerDir)) {
      let names: string[] = []
      try {
        names = readdirSync(ctx.ledgerDir)
      } catch (_readDirErr) {
        // Ignore unreadable ledger directory; treat as empty ledger.
        names = []
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const filePath = join(ctx.ledgerDir, name)
        let parsed: Partial<LedgerSpaceEntry> | undefined
        try {
          parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<LedgerSpaceEntry>
        } catch (_parseErr) {
          // Ignore corrupt individual space ledger file so that space heals via full sync.
          continue
        }
        if (
          typeof parsed.id === 'string'
          && SAFE_SPACE_ID_RE.test(parsed.id)
          && name === `${parsed.id}.json`
          && typeof parsed.slug === 'string'
          && parsed.files !== null
          && typeof parsed.files === 'object'
          && !Array.isArray(parsed.files)
        ) {
          loaded.set(parsed.id, {
            id: parsed.id,
            slug: parsed.slug,
            manifestRevision: Number(parsed.manifestRevision ?? 0),
            manifestHash: typeof parsed.manifestHash === 'string' ? parsed.manifestHash : '',
            ...(typeof parsed.autoSyncMaxFileBytes === 'number' && Number.isSafeInteger(parsed.autoSyncMaxFileBytes) && parsed.autoSyncMaxFileBytes > 0
              ? { autoSyncMaxFileBytes: parsed.autoSyncMaxFileBytes }
              : {}),
            files: parsed.files as Record<string, LedgerFileEntry>,
            ...(parsed.deferredFiles !== null && typeof parsed.deferredFiles === 'object' && !Array.isArray(parsed.deferredFiles)
              ? { deferredFiles: parsed.deferredFiles as LedgerSpaceEntry['deferredFiles'] }
              : {}),
            ...(Array.isArray(parsed.folders) ? { folders: parsed.folders } : {}),
            ...(Array.isArray(parsed.pendingDeletes) ? { pendingDeletes: parsed.pendingDeletes } : {}),
            ...(typeof parsed.rootMtimeMs === 'number' ? { rootMtimeMs: parsed.rootMtimeMs } : {}),
          })
        }
      }
    }
    // Idempotently migrate legacy single `.ledger.json` into per-space `.ledger/<spaceId>.json`.
    if (existsSync(ctx.ledgerFile)) {
      let parsedLegacy: Partial<LedgerDocument> | undefined
      let legacyCorrupt = false
      try {
        parsedLegacy = JSON.parse(readFileSync(ctx.ledgerFile, 'utf8')) as Partial<LedgerDocument>
      } catch (_legacyErr) {
        // Corrupt legacy `.ledger.json` is retired so active spaces resync cleanly.
        legacyCorrupt = true
      }
      if (!legacyCorrupt && parsedLegacy?.version === 1 && parsedLegacy.spaces !== null && typeof parsedLegacy.spaces === 'object' && !Array.isArray(parsedLegacy.spaces)) {
        mkdirSync(ctx.ledgerDir, { recursive: true })
        for (const [spaceId, rawEntry] of Object.entries(parsedLegacy.spaces)) {
          if (!SAFE_SPACE_ID_RE.test(spaceId) || loaded.has(spaceId)) continue
          if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
          const entry = rawEntry as Partial<LedgerSpaceEntry>
          if (typeof entry.id !== 'string' || entry.id !== spaceId || typeof entry.slug !== 'string' || entry.files === null || typeof entry.files !== 'object' || Array.isArray(entry.files)) {
            continue
          }
          const normalizedEntry: LedgerSpaceEntry = {
            id: entry.id,
            slug: entry.slug,
            manifestRevision: Number(entry.manifestRevision ?? 0),
            manifestHash: typeof entry.manifestHash === 'string' ? entry.manifestHash : '',
            files: entry.files as Record<string, LedgerFileEntry>,
            ...(Array.isArray(entry.folders) ? { folders: entry.folders } : {}),
            ...(Array.isArray(entry.pendingDeletes) ? { pendingDeletes: entry.pendingDeletes } : {}),
            ...(typeof entry.rootMtimeMs === 'number' ? { rootMtimeMs: entry.rootMtimeMs } : {}),
          }
          const target = ctx.spaceLedgerPath(spaceId)
          const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
          try {
            writeFileSync(tmp, JSON.stringify(normalizedEntry), 'utf8')
            renameSync(tmp, target)
            loaded.set(spaceId, normalizedEntry)
          } catch (_migrateErr) {
            try { rmSync(tmp, { force: true }) } catch (_rmTmpErr) { /* best-effort temp cleanup */ }
          }
        }
        try {
          rmSync(ctx.ledgerFile, { force: true })
        } catch (_rmLegacyErr) {
          // If removal fails on a locked file, rename it aside so migration does not repeat on every start.
          try { renameSync(ctx.ledgerFile, `${ctx.ledgerFile}.migrated`) } catch (_renameLegacyErr) { /* ignore */ }
        }
      } else {
        try {
          rmSync(ctx.ledgerFile, { force: true })
        } catch (_rmCorruptErr) {
          try { renameSync(ctx.ledgerFile, `${ctx.ledgerFile}.corrupt`) } catch (_renameCorruptErr) { /* ignore */ }
        }
      }
    }
    ctx.ledgerSpaces = loaded
    ctx.ledgerLoaded = true
    const spaces: Record<string, LedgerSpaceEntry> = {}
    for (const [id, entry] of loaded.entries()) spaces[id] = entry
    return { version: 1, spaces }
  }

  export function writeSpaceLedgerAtomic(ctx: SyncEngineHost, spaceId: string, entry: LedgerSpaceEntry): Promise<void> {
    const target = ctx.spaceLedgerPath(spaceId)
    const serialized = JSON.stringify(entry)
    const next = ctx.ledgerChain.then(async () => {
      await mkdir(ctx.ledgerDir, { recursive: true })
      const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      await writeFile(tmp, serialized, 'utf8')
      try {
        await renameWithRetry(tmp, target)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined)
        throw error
      }
      ctx.ledgerSpaces.set(spaceId, entry)
      ctx.ledgerLoaded = true
    })
    ctx.ledgerChain = next.catch(() => undefined)
    return next
  }

  export function deleteSpaceLedgerAtomic(ctx: SyncEngineHost, spaceId: string): Promise<void> {
    if (!SAFE_SPACE_ID_RE.test(spaceId)) return Promise.resolve()
    const target = ctx.spaceLedgerPath(spaceId)
    const next = ctx.ledgerChain.then(async () => {
      await rm(target, { force: true })
      ctx.ledgerSpaces.delete(spaceId)
      ctx.ledgerLoaded = true
    })
    ctx.ledgerChain = next.catch(() => undefined)
    return next
  }

  export function objectPath(ctx: SyncEngineHost, sha256: string): string {
    if (!isValidSha256(sha256)) {
      throw new Error('invalid blob sha256')
    }
    return join(ctx.objectsDir, sha256 + '.bin')
  }

  export function safeSpaceFilePath(ctx: SyncEngineHost, slug: string, relPath: string): string {
    if (!isValidSlug(slug)) {
      throw new Error('invalid knowledge space slug')
    }
    const base = resolve(ctx.knowledgeDir)
    const root = resolve(base, slug)
    if (!isInsideDir(base, root)) {
      throw new Error('space slug escapes knowledgeDir')
    }
    if (relPath === '' || relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/')) {
      throw new Error('invalid relPath')
    }
    const target = resolve(root, relPath)
    if (!isInsideDir(root, target)) {
      throw new Error('relPath escapes space directory')
    }
    ensureSafeParentDirectories(root, target, false)
    return target
  }

  export function ensureExplicitFolders(ctx: SyncEngineHost, 
    slug: string,
    folders: readonly string[],
  ): { failed: string[]; locked: string[]; firstError?: string } {
    const failed: string[] = []
    const locked: string[] = []
    let firstError: string | undefined
    if (folders.length === 0 || !isValidSlug(slug)) return { failed, locked }
    const spaceRoot = resolve(ctx.knowledgeDir, slug)
    for (const folder of folders) {
      let cleanFolder: string
      try {
        cleanFolder = ctx.normalizeSafeRelPath(folder)
      } catch (_malformedFolder) {
        // Ignore syntactically malformed folder entries from server manifest.
        continue
      }
      const target = resolve(spaceRoot, cleanFolder)
      if (!isInsideDir(spaceRoot, target)) continue
      try {
        ensureSafeParentDirectories(spaceRoot, join(target, '.keep'), true)
      } catch (error) {
        if (isLockError(error)) {
          locked.push(folder)
        } else {
          failed.push(folder)
          firstError ??= error instanceof Error ? error.message : String(error)
        }
      }
    }
    return { failed, locked, ...(firstError !== undefined ? { firstError } : {}) }
  }

  export async function pruneUntrackedSpaceFiles(ctx: SyncEngineHost, 
    slug: string,
    expectedRelPaths: ReadonlySet<string>,
    expectedFolders: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<{ locked: string[]; failed: string[]; removedFiles: number; firstError?: string }> {
    const locked: string[] = []
    const failed: string[] = []
    let removedFiles = 0
    let firstError: string | undefined
    if (!isValidSlug(slug)) return { locked, failed, removedFiles }
    const base = resolve(ctx.knowledgeDir)
    const spaceRoot = resolve(base, slug)
    if (!isInsideDir(base, spaceRoot)) return { locked, failed, removedFiles }
    const rootInfo = await lstat(spaceRoot).catch(() => undefined)
    if (rootInfo === undefined || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return { locked, failed, removedFiles }

    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
    const normalizedExpected = new Set(
      caseInsensitive ? [...expectedRelPaths].map(p => p.toLowerCase()) : expectedRelPaths,
    )
    const preservedDirs = new Set<string>()
    for (const folder of expectedFolders) {
      const parts = normalizePosixPath(folder).replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
      for (let i = 0; i < parts.length; i += 1) {
        const prefix = parts.slice(0, i + 1).join('/')
        preservedDirs.add(caseInsensitive ? prefix.toLowerCase() : prefix)
      }
    }
    const ensureParentWritable = async (parentDir: string): Promise<void> => {
      if (parentDir !== spaceRoot && !isInsideDir(spaceRoot, parentDir)) return
      const pInfo = await lstat(parentDir).catch(() => undefined)
      if (pInfo !== undefined && !pInfo.isSymbolicLink()) {
        await chmod(parentDir, 0o755).catch(() => undefined)
      }
    }
    const isDirEmpty = async (dirPath: string): Promise<boolean> => {
      const handle = await opendir(dirPath)
      try {
        const first = await handle.read()
        return first === null
      } finally {
        await handle.close().catch(() => undefined)
      }
    }

    let seenEntries = 0
    let entryLimitHit = false
    const isAborted = (): boolean => ctx.disposed || signal?.aborted === true
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (entryLimitHit || isAborted()) return
      if (depth > MAX_PRUNE_DEPTH) {
        const rel = normalizePosixPath(relative(spaceRoot, dir)) || '.'
        failed.push(rel)
        firstError ??= `prune traversal depth limit exceeded (${String(MAX_PRUNE_DEPTH)})`
        return
      }
      let dirHandle
      try {
        dirHandle = await opendir(dir)
      } catch (error) {
        let finalError: unknown = error
        const code = (error as { code?: unknown } | null)?.code
        if (dir !== spaceRoot && (code === 'EACCES' || code === 'EPERM')) {
          await ensureParentWritable(dir)
          try {
            dirHandle = await opendir(dir)
          } catch (retryError) {
            finalError = retryError
          }
        }
        if (dirHandle === undefined) {
          const rel = normalizePosixPath(relative(spaceRoot, dir)) || '.'
          if (isLockError(finalError)) locked.push(rel)
          else {
            failed.push(rel)
            firstError ??= finalError instanceof Error ? finalError.message : String(finalError)
          }
          return
        }
      }
      const names: string[] = []
      try {
        for await (const entry of dirHandle) {
          names.push(entry.name)
        }
      } catch (readErr) {
        const rel = normalizePosixPath(relative(spaceRoot, dir)) || '.'
        if (isLockError(readErr)) locked.push(rel)
        else {
          failed.push(rel)
          firstError ??= readErr instanceof Error ? readErr.message : String(readErr)
        }
        return
      }
      for (const name of names) {
        if (isAborted()) return
        seenEntries += 1
        if (seenEntries % AUDIT_YIELD_EVERY === 0) {
          await yieldEventLoop()
          if (isAborted()) return
        }
        if (seenEntries > MAX_PRUNE_ENTRIES) {
          entryLimitHit = true
          const rel = normalizePosixPath(relative(spaceRoot, dir)) || '.'
          failed.push(rel)
          firstError ??= `prune traversal entry limit exceeded (${String(MAX_PRUNE_ENTRIES)})`
          return
        }
        const fullPath = join(dir, name)
        const relPath = normalizePosixPath(relative(spaceRoot, fullPath))
        let info
        try {
          info = await lstat(fullPath)
        } catch (error) {
          if ((error as { code?: string }).code === 'ENOENT') continue
          if (isLockError(error)) locked.push(relPath)
          else {
            failed.push(relPath)
            firstError ??= error instanceof Error ? error.message : String(error)
          }
          continue
        }
        if (info.isSymbolicLink()) {
          try {
            await removeSymlinkOrJunction(fullPath)
          } catch (error) {
            let finalError: unknown = error
            const code = (error as { code?: unknown } | null)?.code
            if (code === 'EACCES' || code === 'EPERM') {
              await ensureParentWritable(dir)
              try {
                await removeSymlinkOrJunction(fullPath)
                continue
              } catch (retryError) {
                finalError = retryError
              }
            }
            if (isLockError(finalError)) locked.push(relPath)
            else {
              failed.push(relPath)
              firstError ??= finalError instanceof Error ? finalError.message : String(finalError)
            }
          }
          continue
        }
        if (info.isDirectory()) {
          await walk(fullPath, depth + 1)
          const dirKey = caseInsensitive ? relPath.toLowerCase() : relPath
          if (preservedDirs.has(dirKey)) continue
          try {
            if (await isDirEmpty(fullPath)) {
              try {
                await rmdir(fullPath)
              } catch (error) {
                const code = (error as { code?: unknown } | null)?.code
                if (code === 'EACCES' || code === 'EPERM') {
                  await ensureParentWritable(dir)
                  await rmdir(fullPath)
                } else {
                  throw error
                }
              }
            }
          } catch (error) {
            const code = (error as { code?: string }).code
            if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST') continue
            if (isLockError(error)) locked.push(relPath)
            else {
              failed.push(relPath)
              firstError ??= error instanceof Error ? error.message : String(error)
            }
          }
          continue
        }
        const matchKey = caseInsensitive ? relPath.toLowerCase() : relPath
        if (!normalizedExpected.has(matchKey)) {
          try {
            await makeWritableAndRemove(fullPath)
            removedFiles += 1
          } catch (error) {
            let finalError: unknown = error
            const code = (error as { code?: unknown } | null)?.code
            if (code === 'EACCES' || code === 'EPERM') {
              await ensureParentWritable(dir)
              try {
                await makeWritableAndRemove(fullPath)
                removedFiles += 1
                continue
              } catch (retryError) {
                finalError = retryError
              }
            }
            if (isLockError(finalError)) locked.push(relPath)
            else {
              failed.push(relPath)
              firstError ??= finalError instanceof Error ? finalError.message : String(finalError)
            }
          }
        }
      }
    }

    await walk(spaceRoot, 0)
    return { locked, failed, removedFiles, ...(firstError !== undefined ? { firstError } : {}) }
  }

  export function getAttachmentSignatures(ctx: SyncEngineHost, items: ReadonlyArray<KnowledgeAttachmentRef>): Map<string, string> {
    const out = new Map<string, string>()
    if (items.length === 0) return out
    const ledger = ctx.readLedgerSync()
    const spaceFilesCache = new Map<string, LedgerFileEntry[]>()
    const getSortedFiles = (spaceId: string): LedgerFileEntry[] | undefined => {
      const cached = spaceFilesCache.get(spaceId)
      if (cached !== undefined) return cached
      const space = ledger.spaces[spaceId]
      if (space === undefined) return undefined
      const sorted = Object.values(space.files).sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
      spaceFilesCache.set(spaceId, sorted)
      return sorted
    }
    for (const item of items) {
      const key = `${item.spaceId}\0${item.kind}\0${item.relPath}`
      const space = ledger.spaces[item.spaceId]
      if (space === undefined) continue
      if (item.kind === 'file') {
        const file = space.files[item.relPath]
        if (file !== undefined) out.set(key, `v${file.version}:${file.sha256}`)
        continue
      }
      const sortedFiles = getSortedFiles(item.spaceId)
      if (sortedFiles === undefined) continue
      if (item.kind === 'space') {
        if (sortedFiles.length === 0) {
          out.set(key, '')
          continue
        }
        const hash = createHash('sha256')
        for (const file of sortedFiles) hash.update(`${file.relPath}:${file.version}:${file.sha256}\n`)
        out.set(key, hash.digest('hex'))
        continue
      }
      const dirPrefix = normalizePosixPath(item.relPath).replace(/^\/+|\/+$/g, '')
      const matched = sortedFiles.filter(file => dirPrefix === '' || file.relPath.startsWith(dirPrefix + '/'))
      if (matched.length === 0) {
        out.set(key, '')
        continue
      }
      const hash = createHash('sha256')
      for (const file of matched) hash.update(`${file.relPath}:${file.version}:${file.sha256}\n`)
      out.set(key, hash.digest('hex'))
    }
    return out
  }

  export function getAttachmentSignature(ctx: SyncEngineHost, item: KnowledgeAttachmentRef): string | undefined {
    const key = `${item.spaceId}\0${item.kind}\0${item.relPath}`
    return ctx.getAttachmentSignatures([item]).get(key)
  }

  export function removeSpaceDirectory(ctx: SyncEngineHost, slug: string): boolean {
    if (!isValidSlug(slug)) return true
    const base = resolve(ctx.knowledgeDir)
    const dir = resolve(base, slug)
    if (!isInsideDir(base, dir)) return true
    let info
    try {
      info = lstatSync(dir)
    } catch (_missingDir) {
      // Directory already absent.
      return true
    }
    if (info.isSymbolicLink()) {
      try {
        unlinkSync(dir)
        return true
      } catch (_unlinkErr) {
        if (process.platform === 'win32') {
          try {
            rmdirSync(dir)
            return true
          } catch (_rmdirErr) {
            // Directory junction locked; caller will retry later.
            return false
          }
        }
        return false
      }
    }
    makeTreeWritable(dir)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      return !existsSync(dir)
    }
    return !existsSync(dir)
  }

  export async function probeHardlinkSupport(ctx: SyncEngineHost, spaceRoot: string): Promise<void> {
    if (ctx.hardlinkProbed || ctx.hardlinkUnsupportedOnVolume) return
    ctx.hardlinkProbed = true
    try {
      await mkdir(ctx.objectsDir, { recursive: true })
      ensureSafeParentDirectories(spaceRoot, join(spaceRoot, '.hl-probe'), true)
    } catch (_dirErr) {
      return
    }
    const probeSrc = join(ctx.objectsDir, `.hl-probe-${randomBytes(6).toString('hex')}.tmp`)
    const probeDest = join(spaceRoot, `.hl-probe-${randomBytes(6).toString('hex')}.tmp`)
    try {
      try {
        await writeFile(probeSrc, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
      } catch (_probeWriteErr) {
        return
      }
      try {
        await link(probeSrc, probeDest)
      } catch (linkErr) {
        const code = (linkErr as { code?: unknown } | null)?.code
        if (typeof code === 'string' && HARDLINK_FALLBACK_CODES.has(code)) {
          ctx.hardlinkUnsupportedOnVolume = true
        }
      }
    } finally {
      await rm(probeDest, { force: true }).catch(() => undefined)
      await rm(probeSrc, { force: true }).catch(() => undefined)
    }
  }

  export async function readLocalSpaceFilePrefix(ctx: SyncEngineHost, 
    slug: string,
    relPath: string,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; totalSize: number } | undefined> {
    if (!isValidSlug(slug)) return undefined
    let candidate: string
    try {
      candidate = ctx.safeSpaceFilePath(slug, relPath)
    } catch {
      return undefined
    }
    const spaceRoot = resolve(ctx.knowledgeDir, slug)
    try {
      const realRoot = realpathSync(spaceRoot)
      const realCandidate = realpathSync(candidate)
      if (!isInsideDir(realRoot, realCandidate)) return undefined
      const info = lstatSync(candidate)
      if (info.isSymbolicLink() || !info.isFile()) return undefined
      const openFlags = process.platform === 'win32'
        ? constants.O_RDONLY
        : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const fh = await open(candidate, openFlags)
      try {
        const fhStat = await fh.stat()
        if (!fhStat.isFile()) return undefined
        const toRead = Math.min(fhStat.size, maxBytes)
        if (toRead === 0) return { bytes: Buffer.alloc(0), totalSize: fhStat.size }
        const buf = Buffer.alloc(toRead)
        let offset = 0
        while (offset < toRead) {
          const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        return { bytes: buf.subarray(0, offset), totalSize: fhStat.size }
      } finally {
        await fh.close().catch(() => undefined)
      }
    } catch {
      return undefined
    }
  }

  export async function readLocalSpaceFile(ctx: SyncEngineHost, slug: string, relPath: string, maxBytes: number): Promise<Buffer | undefined> {
    if (!isValidSlug(slug)) return undefined
    let candidate: string
    try {
      candidate = ctx.safeSpaceFilePath(slug, relPath)
    } catch {
      return undefined
    }
    const spaceRoot = resolve(ctx.knowledgeDir, slug)
    try {
      const realRoot = realpathSync(spaceRoot)
      const realCandidate = realpathSync(candidate)
      if (!isInsideDir(realRoot, realCandidate)) return undefined
      const info = lstatSync(candidate)
      if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return undefined
      const openFlags = process.platform === 'win32'
        ? constants.O_RDONLY
        : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const fh = await open(candidate, openFlags)
      try {
        const fhStat = await fh.stat()
        if (!fhStat.isFile() || fhStat.size > maxBytes) return undefined
        return await fh.readFile()
      } finally {
        await fh.close().catch(() => undefined)
      }
    } catch {
      return undefined
    }
  }
