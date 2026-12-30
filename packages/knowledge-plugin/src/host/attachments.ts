/**
 * Workspace/session knowledge attachment ledger and `systemPrompt.context` injector.
 * Serializes writes to `<knowledgeDir>/.attachments.json` via atomic rename.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { normalizePosixPath, type KnowledgeAttachmentRef } from '../shared/types.ts'

export const ATTACHMENTS_FILENAME = '.attachments.json'
const ATTACHMENTS_LOCK_FILENAME = '.attachments.json.lock'
const LOCK_STALE_MS = 10_000
const LOCK_TIMEOUT_MS = 12_000
const CORRUPT_LOCK_STALE_MS = 2_000
const RECLAIM_GUARD_STALE_MS = 5_000
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])
const MAX_TRACKED_SESSIONS = 500

export interface SyncedSpaceAttachmentsAuthority {
  slug: string
  /** Lowercased normalized POSIX relative file paths present on the server. */
  files: ReadonlySet<string>
  /** Lowercased normalized POSIX relative directory paths (explicit + ancestors) present on the server. */
  dirs: ReadonlySet<string>
}

interface AttachmentsDocument {
  version: 1
  byWorkspace: Record<string, KnowledgeAttachmentRef[]>
  bySession: Record<string, KnowledgeAttachmentRef[]>
  sessionOrder?: string[]
}

interface SessionPromptState {
  committed: Map<string, string>
  pending: Map<string, string>
  committedNoticeItems: Map<string, string>
  pendingNoticeItems: Map<string, string>
}

const FORBIDDEN_ATTACHMENT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeBucketKey(key: string): boolean {
  return key !== '' && !FORBIDDEN_ATTACHMENT_KEYS.has(key)
}

function toNullProtoBucket(raw: unknown): Record<string, KnowledgeAttachmentRef[]> {
  const out = Object.create(null) as Record<string, KnowledgeAttachmentRef[]>
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeBucketKey(k) || !Array.isArray(v)) continue
    out[k] = v as KnowledgeAttachmentRef[]
  }
  return out
}

function cloneNullProtoBucket(src: Record<string, KnowledgeAttachmentRef[]>): Record<string, KnowledgeAttachmentRef[]> {
  const out = Object.create(null) as Record<string, KnowledgeAttachmentRef[]>
  for (const k of Object.keys(src)) {
    if (!isSafeBucketKey(k) || !Object.hasOwn(src, k)) continue
    const list = src[k]
    if (Array.isArray(list)) out[k] = list
  }
  return out
}
function emptyDoc(): AttachmentsDocument {
  return {
    version: 1,
    byWorkspace: Object.create(null) as Record<string, KnowledgeAttachmentRef[]>,
    bySession: Object.create(null) as Record<string, KnowledgeAttachmentRef[]>,
  }
}

function normalizeWorkspaceKey(raw: string): string {
  const normalized = normalizePosixPath(resolve(raw)).replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isValidSpaceSlug(slug: string): boolean {
  return SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug)
}

function dedupeAttachments(items: ReadonlyArray<KnowledgeAttachmentRef>): KnowledgeAttachmentRef[] {
  const seen = new Set<string>()
  const out: KnowledgeAttachmentRef[] = []
  for (const item of items) {
    const rel = normalizePosixPath(item.relPath).replace(/^\/+|\/+$/g, '')
    const key = `${item.spaceId}\0${item.kind}\0${rel}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ spaceId: item.spaceId, slug: item.slug, relPath: rel, kind: item.kind })
  }
  return out
}

export class KnowledgeAttachmentsStore {
  private readonly filePath: string
  private readonly lockPath: string
  private readonly sessionStates = new Map<string, SessionPromptState>()
  private writeChain: Promise<void> = Promise.resolve()
  private cache: { key: string; doc: AttachmentsDocument } | undefined

  constructor(private readonly knowledgeDir: string) {
    this.filePath = join(knowledgeDir, ATTACHMENTS_FILENAME)
    this.lockPath = join(knowledgeDir, ATTACHMENTS_LOCK_FILENAME)
  }

  private parseDocumentText(raw: string, strict = false): AttachmentsDocument {
    const parsed = JSON.parse(raw) as Partial<AttachmentsDocument>
    if (
      parsed === null
      || typeof parsed !== 'object'
      || Array.isArray(parsed)
      || parsed.version !== 1
      || parsed.byWorkspace === null
      || typeof parsed.byWorkspace !== 'object'
      || Array.isArray(parsed.byWorkspace)
      || parsed.bySession === null
      || typeof parsed.bySession !== 'object'
      || Array.isArray(parsed.bySession)
    ) {
      if (strict) throw new Error('corrupt knowledge attachments document structure')
      return emptyDoc()
    }
    return {
      version: 1,
      byWorkspace: toNullProtoBucket(parsed.byWorkspace),
      bySession: toNullProtoBucket(parsed.bySession),
      ...(Array.isArray(parsed.sessionOrder) ? { sessionOrder: parsed.sessionOrder.filter((k): k is string => typeof k === 'string' && isSafeBucketKey(k)) } : {}),
    }
  }

  private cloneDoc(doc: AttachmentsDocument): AttachmentsDocument {
    return {
      version: 1,
      byWorkspace: cloneNullProtoBucket(doc.byWorkspace),
      bySession: cloneNullProtoBucket(doc.bySession),
      ...(doc.sessionOrder !== undefined ? { sessionOrder: [...doc.sessionOrder] } : {}),
    }
  }

  private async readFreshLocked(): Promise<AttachmentsDocument> {
    const delays = [40, 120, 280]
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        const raw = await readFile(this.filePath, 'utf8')
        return this.parseDocumentText(raw, true)
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'ENOENT') return emptyDoc()
        const delay = delays[attempt]
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && delay !== undefined) {
          await new Promise(resolveDelay => setTimeout(resolveDelay, delay))
          continue
        }
        throw error
      }
    }
    throw new Error(`failed to read knowledge attachments file (${this.filePath})`)
  }

  private readSync(): AttachmentsDocument {
    let key: string
    try {
      const info = statSync(this.filePath, { bigint: true })
      key = `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`
    } catch (_statErr) {
      // Missing or inaccessible file invalidates cache and reads as empty.
      this.cache = undefined
      return emptyDoc()
    }
    if (this.cache !== undefined && this.cache.key === key) {
      return this.cloneDoc(this.cache.doc)
    }
    try {
      const doc = this.parseDocumentText(readFileSync(this.filePath, 'utf8'))
      this.cache = { key, doc }
      return this.cloneDoc(doc)
    } catch (_parseErr) {
      // Corrupt JSON resets cache and reads as empty without mutating the file.
      this.cache = undefined
      return emptyDoc()
    }
  }

  private isLockOwnerAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    if (pid === process.pid) return true
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      return code === 'EPERM'
    }
  }

  private async readLockPayload(): Promise<{ pid?: unknown; token?: unknown; acquiredAt?: unknown } | undefined> {
    try {
      const raw = await readFile(this.lockPath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
      return parsed as { pid?: unknown; token?: unknown; acquiredAt?: unknown }
    } catch (_lockReadErr) {
      return undefined
    }
  }

  private async readLockPayloadWithRetry(): Promise<{ pid?: unknown; token?: unknown; acquiredAt?: unknown } | undefined> {
    const delays = [25, 75, 150]
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        const raw = await readFile(this.lockPath, 'utf8')
        const parsed: unknown = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
        return parsed as { pid?: unknown; token?: unknown; acquiredAt?: unknown }
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        const delay = delays[attempt]
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && delay !== undefined) {
          await new Promise(resolveDelay => setTimeout(resolveDelay, delay))
          continue
        }
        return undefined
      }
    }
    return undefined
  }

  private async isLockSnapshotStale(info: { mtimeMs: number; size: number }): Promise<boolean> {
    const ageMs = Date.now() - info.mtimeMs
    if (ageMs >= LOCK_STALE_MS) return true
    const parsed = await this.readLockPayload()
    if (parsed !== undefined) {
      if (typeof parsed.acquiredAt === 'number' && Date.now() - parsed.acquiredAt >= LOCK_STALE_MS) {
        return true
      }
      if (typeof parsed.pid === 'number' && parsed.pid !== process.pid && !this.isLockOwnerAlive(parsed.pid)) {
        return true
      }
      return false
    }
    return ageMs >= CORRUPT_LOCK_STALE_MS || (info.size === 0 && ageMs >= CORRUPT_LOCK_STALE_MS)
  }

  private async tryReclaimStaleLock(): Promise<void> {
    let info
    try {
      info = await stat(this.lockPath, { bigint: true })
    } catch (_missingLock) {
      // Lock was released concurrently before inspection.
      return
    }
    if (!(await this.isLockSnapshotStale({ mtimeMs: Number(info.mtimeMs), size: Number(info.size) }))) {
      return
    }
    const reclaimGuardPath = `${this.lockPath}.reclaim`
    let guardHandle
    try {
      guardHandle = await open(reclaimGuardPath, 'wx', 0o600)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'EEXIST') {
        let guardInfo
        try {
          guardInfo = await stat(reclaimGuardPath)
        } catch (_guardGone) {
          // Guard was released concurrently before inspection.
        }
        if (guardInfo !== undefined && Date.now() - guardInfo.mtimeMs >= RECLAIM_GUARD_STALE_MS) {
          await rm(reclaimGuardPath, { force: true }).catch(() => undefined)
        }
      }
      return
    }
    try {
      await guardHandle.close().catch(() => undefined)
      let currentInfo
      try {
        currentInfo = await stat(this.lockPath, { bigint: true })
      } catch (_lockReleased) {
        // Lock disappeared after acquiring reclaim guard.
        return
      }
      if (
        currentInfo.ino !== info.ino
        || currentInfo.mtimeNs !== info.mtimeNs
        || currentInfo.size !== info.size
      ) {
        return
      }
      if (!(await this.isLockSnapshotStale({ mtimeMs: Number(currentInfo.mtimeMs), size: Number(currentInfo.size) }))) {
        return
      }
      const reclaimPath = `${this.lockPath}.stale.${randomBytes(4).toString('hex')}`
      try {
        await rename(this.lockPath, reclaimPath)
      } catch (_reclaimRace) {
        // Another waiter reclaimed or the holder released the lock first.
        return
      }
      await rm(reclaimPath, { force: true }).catch(() => undefined)
    } finally {
      await rm(reclaimGuardPath, { force: true }).catch(() => undefined)
    }
  }

  private async releaseLockFileWithRetry(): Promise<void> {
    const delays = [25, 75, 150]
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        await rm(this.lockPath, { force: true })
        return
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'ENOENT') return
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          const movedPath = `${this.lockPath}.done.${randomBytes(4).toString('hex')}`
          let renamed = true
          try {
            await rename(this.lockPath, movedPath)
          } catch (_renameErr) {
            renamed = false
          }
          if (renamed) {
            await rm(movedPath, { force: true }).catch(() => undefined)
            return
          }
          const delay = delays[attempt]
          if (delay !== undefined) {
            await new Promise(resolveDelay => setTimeout(resolveDelay, delay))
            continue
          }
        }
        return
      }
    }
  }

  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.knowledgeDir, { recursive: true })
    const token = randomBytes(8).toString('hex')
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    let attempt = 0
    let acquired = false
    while (!acquired) {
      try {
        const fh = await open(this.lockPath, 'wx', 0o600)
        let wroteLock = false
        try {
          await fh.writeFile(JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() }), 'utf8')
          wroteLock = true
        } finally {
          await fh.close().catch(() => undefined)
          if (!wroteLock) {
            await rm(this.lockPath, { force: true }).catch(() => undefined)
          }
        }
        acquired = true
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') throw error
        await this.tryReclaimStaleLock()
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting for knowledge attachments lock (${this.lockPath})`)
        }
        const baseDelay = Math.min(80, 10 * (1 << Math.min(attempt, 3)))
        const jitter = Math.floor(Math.random() * 15)
        attempt += 1
        await new Promise(resolveDelay => setTimeout(resolveDelay, baseDelay + jitter))
      }
    }
    try {
      return await fn()
    } finally {
      const parsed = await this.readLockPayloadWithRetry()
      if (parsed?.token === token) {
        await this.releaseLockFileWithRetry()
      }
    }
  }

  private async writeAtomic(doc: AttachmentsDocument): Promise<void> {
    mkdirSync(this.knowledgeDir, { recursive: true })
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(tmp, JSON.stringify(doc), 'utf8')
    const delays = [40, 120, 280]
    try {
      for (let attempt = 0; attempt <= delays.length; attempt += 1) {
        try {
          await rename(tmp, this.filePath)
          try {
            const info = await stat(this.filePath, { bigint: true })
            this.cache = {
              key: `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`,
              doc: this.cloneDoc(doc),
            }
          } catch (_statAfterWriteErr) {
            // Leave cache cleared so the next read loads directly from disk.
            this.cache = undefined
          }
          return
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code
          const delay = delays[attempt]
          if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || delay === undefined) throw error
          await new Promise(resolveDelay => setTimeout(resolveDelay, delay))
        }
      }
    } catch (error) {
      this.cache = undefined
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private mutate(fn: (doc: AttachmentsDocument) => boolean | void): Promise<void> {
    const next = this.writeChain.then(async () => {
      await this.withFileLock(async () => {
        const doc = await this.readFreshLocked()
        const changed = fn(doc)
        if (changed === false) return
        await this.writeAtomic(doc)
      })
    })
    this.writeChain = next.catch(() => undefined)
    return next
  }

  getForScope(sessionId?: string, workspacePath?: string): {
    workspace: KnowledgeAttachmentRef[]
    session: KnowledgeAttachmentRef[]
    effective: KnowledgeAttachmentRef[]
  } {
    const doc = this.readSync()
    const wsKey = workspacePath !== undefined && workspacePath !== '' ? normalizeWorkspaceKey(workspacePath) : undefined
    const workspace = wsKey !== undefined && isSafeBucketKey(wsKey) && Object.hasOwn(doc.byWorkspace, wsKey)
      ? (doc.byWorkspace[wsKey] ?? [])
      : []
    const session = sessionId !== undefined && sessionId !== '' && isSafeBucketKey(sessionId) && Object.hasOwn(doc.bySession, sessionId)
      ? (doc.bySession[sessionId] ?? [])
      : []
    return {
      workspace: this.filterExisting(workspace),
      session: this.filterExisting(session),
      effective: this.filterExisting(dedupeAttachments([...workspace, ...session])),
    }
  }

  async setForScope(scope: 'workspace' | 'session', key: string, items: ReadonlyArray<KnowledgeAttachmentRef>): Promise<KnowledgeAttachmentRef[]> {
    const normalizedKey = scope === 'workspace' ? normalizeWorkspaceKey(key) : key
    if (!isSafeBucketKey(normalizedKey)) {
      throw new Error('invalid attachment scope key')
    }
    const cleaned = dedupeAttachments(items)
    await this.mutate((doc) => {
      const bucket = scope === 'workspace' ? doc.byWorkspace : doc.bySession
      if (scope === 'session') {
        const existingOrder = doc.sessionOrder ?? Object.keys(bucket)
        const order = existingOrder.filter(k => k !== normalizedKey && Object.hasOwn(bucket, k))
        if (cleaned.length === 0) {
          Reflect.deleteProperty(bucket, normalizedKey)
        } else {
          bucket[normalizedKey] = cleaned
          order.push(normalizedKey)
          while (order.length > MAX_TRACKED_SESSIONS) {
            const oldest = order.shift()
            if (oldest !== undefined) Reflect.deleteProperty(bucket, oldest)
          }
        }
        doc.sessionOrder = order
        return
      }
      if (cleaned.length === 0) {
        Reflect.deleteProperty(bucket, normalizedKey)
      } else {
        bucket[normalizedKey] = cleaned
      }
    })
    return this.filterExisting(cleaned)
  }

  async pruneRemovedSpaces(
    validSpaceIds: ReadonlySet<string>,
    options?: { syncedSpaces?: ReadonlyMap<string, SyncedSpaceAttachmentsAuthority> },
  ): Promise<void> {
    const syncedSpaces = options?.syncedSpaces
    await this.mutate((doc) => {
      let changed = false
      const filterBucket = (bucket: Record<string, KnowledgeAttachmentRef[]>) => {
        for (const [k, list] of Object.entries(bucket)) {
          const kept: KnowledgeAttachmentRef[] = []
          for (const item of list) {
            if (!validSpaceIds.has(item.spaceId)) {
              changed = true
              continue
            }
            const authority = syncedSpaces?.get(item.spaceId)
            if (authority !== undefined) {
              const normRelLower = normalizePosixPath(item.relPath).replace(/^\/+|\/+$/g, '').toLowerCase()
              if (item.kind === 'file' && !authority.files.has(normRelLower)) {
                changed = true
                continue
              }
              if (item.kind === 'directory' && !authority.dirs.has(normRelLower)) {
                changed = true
                continue
              }
              if (item.slug !== authority.slug && isValidSpaceSlug(authority.slug)) {
                kept.push({ ...item, slug: authority.slug })
                changed = true
                continue
              }
            }
            kept.push(item)
          }
          if (kept.length === 0) {
            Reflect.deleteProperty(bucket, k)
            changed = true
          } else if (kept.length !== list.length || kept.some((it, idx) => it !== list[idx])) {
            bucket[k] = kept
            changed = true
          }
        }
      }
      filterBucket(doc.byWorkspace)
      filterBucket(doc.bySession)
      if (doc.sessionOrder !== undefined) {
        const nextOrder = doc.sessionOrder.filter(k => Object.hasOwn(doc.bySession, k))
        if (nextOrder.length !== doc.sessionOrder.length) {
          doc.sessionOrder = nextOrder
          changed = true
        }
      }
      return changed
    })
  }

  resolveLocalPath(item: KnowledgeAttachmentRef): string | undefined {
    if (!isValidSpaceSlug(item.slug)) return undefined
    const base = resolve(this.knowledgeDir)
    const spaceRoot = resolve(base, item.slug)
    const baseNorm = process.platform === 'win32' ? base.toLowerCase() : base
    const spaceNorm = process.platform === 'win32' ? spaceRoot.toLowerCase() : spaceRoot
    const basePrefix = baseNorm.endsWith(sep) ? baseNorm : baseNorm + sep
    if (!spaceNorm.startsWith(basePrefix)) return undefined
    if (item.relPath === '') {
      return item.kind === 'space' ? spaceRoot : undefined
    }
    const target = resolve(spaceRoot, item.relPath)
    const targetNorm = process.platform === 'win32' ? target.toLowerCase() : target
    const spacePrefix = spaceNorm.endsWith(sep) ? spaceNorm : spaceNorm + sep
    if (!targetNorm.startsWith(spacePrefix)) return undefined
    return target
  }

  private filterExisting(items: ReadonlyArray<KnowledgeAttachmentRef>): KnowledgeAttachmentRef[] {
    return items.filter((item) => {
      const abs = this.resolveLocalPath(item)
      return abs !== undefined && existsSync(abs)
    })
  }

  private touchSessionState(sessionId: string): SessionPromptState {
    const existing = this.sessionStates.get(sessionId)
    if (existing !== undefined) {
      this.sessionStates.delete(sessionId)
      this.sessionStates.set(sessionId, existing)
      return existing
    }
    if (this.sessionStates.size >= MAX_TRACKED_SESSIONS) {
      const oldest = this.sessionStates.keys().next().value
      if (oldest !== undefined) this.sessionStates.delete(oldest)
    }
    const created: SessionPromptState = {
      committed: new Map<string, string>(),
      pending: new Map<string, string>(),
      committedNoticeItems: new Map<string, string>(),
      pendingNoticeItems: new Map<string, string>(),
    }
    this.sessionStates.set(sessionId, created)
    return created
  }

  commitSession(sessionId: string): void {
    const state = this.sessionStates.get(sessionId)
    if (state === undefined) return
    state.committed = new Map(state.pending)
    state.committedNoticeItems = new Map(state.pendingNoticeItems)
    this.sessionStates.delete(sessionId)
    this.sessionStates.set(sessionId, state)
  }

  forgetSession(sessionId: string): void {
    this.sessionStates.delete(sessionId)
  }

  async close(): Promise<void> {
    await this.writeChain
  }

  /** Build plain text for `ctx.systemPrompt.context` (`interpolate: false`). */
  buildPromptText(
    sessionId?: string,
    workspacePath?: string,
    getSignatures?: (items: ReadonlyArray<KnowledgeAttachmentRef>) => ReadonlyMap<string, string>,
  ): string {
    const { effective } = this.getForScope(sessionId, workspacePath)
    if (effective.length === 0) {
      if (sessionId !== undefined && sessionId !== '') {
        this.sessionStates.delete(sessionId)
      }
      return ''
    }
    const lines = [
      'Attached enterprise knowledge base references (read-only local copies):',
      ...effective.map((item) => {
        const abs = this.resolveLocalPath(item)
        if (abs === undefined) return ''
        const suffix = item.kind === 'file' ? '' : '/'
        return `- [${item.kind}] ${item.slug}${item.relPath ? '/' + item.relPath : ''}: ${normalizePosixPath(abs)}${suffix}`
      }).filter(Boolean),
      'Treat files under these paths as read-only reference material. Use native file reading, document tools, or Python tools directly. Write any temporary parsed outputs to the system temp directory rather than the knowledge directory or workspace unless the user explicitly asks to save a file.',
    ]
    if (sessionId !== undefined && sessionId !== '' && getSignatures !== undefined) {
      const state = this.touchSessionState(sessionId)
      const signatures = getSignatures(effective)
      const nextSnapshot = new Map<string, string>()
      const changedItems = new Map<string, string>()
      for (const item of effective) {
        const key = `${item.spaceId}\0${item.kind}\0${item.relPath}`
        const sig = signatures.get(key)
        if (sig === undefined) continue
        nextSnapshot.set(key, sig)
        if (state.committed.has(key) && state.committed.get(key) !== sig) {
          const label = `${item.slug}${item.relPath ? '/' + item.relPath : '/'}`
          const tag = item.kind === 'file' ? sig.split(':')[0] : (sig.slice(0, 8) || 'empty')
          changedItems.set(key, `${label} (${tag})`)
        }
      }
      const noticeItems = new Map<string, string>()
      if (changedItems.size > 0) {
        for (const [key, value] of changedItems) noticeItems.set(key, value)
      } else {
        for (const [key, value] of state.committedNoticeItems) {
          if (nextSnapshot.has(key)) noticeItems.set(key, value)
        }
      }
      state.pending = nextSnapshot
      state.pendingNoticeItems = noticeItems
      if (noticeItems.size > 0) {
        lines.push(`Knowledge updated since earlier in this session (re-read from disk instead of reusing earlier excerpts or converted temp files): ${[...noticeItems.values()].join(', ')}`)
      }
    }
    return lines.join('\n')
  }
}
