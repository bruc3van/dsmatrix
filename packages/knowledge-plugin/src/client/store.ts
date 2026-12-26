import type { KnowledgeAttachmentRef, KnowledgeEntryItem, KnowledgeSnapshot } from '../shared/types.ts'
import {
  attachmentKey,
  detachNodeFromBucket,
  getMissingAncestorDirsForSplit,
  getNodeCheckState,
  nodeStorageKey,
  toAttachmentMap,
  toggleSelectionNode,
} from './selection.ts'
import type { KnowledgeClientContext } from './types.ts'

export function safeGetClientService<T>(ctx: KnowledgeClientContext, name: string): T | undefined {
  if (typeof ctx.get === 'function') return ctx.get(name) as T | undefined
  let current: unknown = ctx
  for (const part of name.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current as T | undefined
}

function createCarrierLostError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = 'gateway/carrier-lost'
  return err
}

export interface FocusableElementLike {
  focus?: () => void
  isConnected?: boolean
}

function captureActiveElement(): FocusableElementLike | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement as FocusableElementLike | null
  return active !== null && typeof active.focus === 'function' ? active : null
}

const MAX_TRACKED_SESSIONS = 500

export class KnowledgeClientStore {
  private snapshot: KnowledgeSnapshot = {
    enabled: false,
    knowledgeDir: '',
    syncing: false,
    spaces: [],
    updatedAt: 0,
  }
  private attachmentsVersion = 0
  private attachModalSessionId: string | null = null
  private returnFocusEl: FocusableElementLike | null = null
  private sessionEffectiveCounts = new Map<string, number>()
  private readonly ctx: KnowledgeClientContext
  private listeners = new Set<() => void>()
  private streamDispose: (() => Promise<void> | void) | undefined
  private lifecycleState: 'idle' | 'starting' | 'streaming' | 'disposed' = 'idle'
  private lifecycleEpoch = 0

  constructor(ctx: KnowledgeClientContext) {
    this.ctx = ctx
  }

  getSnapshot = (): KnowledgeSnapshot => this.snapshot

  getAttachmentsVersion = (): number => this.attachmentsVersion

  getAttachModalSessionId = (): string | null => this.attachModalSessionId

  getEffectiveCount = (sessionId: string): number => this.sessionEffectiveCounts.get(sessionId) ?? 0

  setEffectiveCount(sessionId: string, count: number): void {
    const existed = this.sessionEffectiveCounts.has(sessionId)
    const prev = this.sessionEffectiveCounts.get(sessionId) ?? 0
    if (existed) {
      this.sessionEffectiveCounts.delete(sessionId)
    }
    this.sessionEffectiveCounts.set(sessionId, count)
    if (this.sessionEffectiveCounts.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sessionEffectiveCounts.keys().next().value
      if (oldest !== undefined) this.sessionEffectiveCounts.delete(oldest)
    }
    if (prev === count && existed) return
    for (const listener of this.listeners) listener()
  }

  openAttachModal(sessionId: string, returnFocusEl?: FocusableElementLike | null): void {
    if (this.attachModalSessionId === sessionId) return
    if (this.attachModalSessionId === null || returnFocusEl !== undefined) {
      this.returnFocusEl = returnFocusEl !== undefined ? returnFocusEl : captureActiveElement()
    }
    this.attachModalSessionId = sessionId
    for (const listener of this.listeners) listener()
  }

  closeAttachModal(): void {
    if (this.attachModalSessionId === null) return
    this.attachModalSessionId = null
    const target = this.returnFocusEl
    this.returnFocusEl = null
    for (const listener of this.listeners) listener()
    if (target !== null && target.isConnected !== false && typeof target.focus === 'function') {
      queueMicrotask(() => {
        if (target.isConnected !== false) target.focus?.()
      })
    }
  }

  notifyAttachmentsChanged(): void {
    this.attachmentsVersion += 1
    for (const listener of this.listeners) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private setSnapshot(next: KnowledgeSnapshot): void {
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }

  async start(): Promise<void> {
    if (this.lifecycleState !== 'idle') return
    const remote = this.ctx.remote.knowledge
    if (remote === undefined) return
    const epoch = ++this.lifecycleEpoch
    this.lifecycleState = 'starting'
    try {
      const initial = await remote.getSnapshot()
      if (this.lifecycleEpoch !== epoch || this.lifecycleState !== 'starting') return
      if (initial.ok) this.setSnapshot(initial.value)
    } catch {
      if (this.lifecycleEpoch !== epoch || this.lifecycleState !== 'starting') return
    }
    if (this.lifecycleEpoch !== epoch || this.lifecycleState !== 'starting') return
    const stream = this.ctx.remote.$stream({
      name: 'knowledge-watch',
      open: (signal) => remote.watch(signal),
      ended: () => createCarrierLostError('knowledge stream ended'),
    })
    this.lifecycleState = 'streaming'
    this.streamDispose = () => stream.dispose()
    void (async () => {
      const consumeStream = async (): Promise<void> => {
        for await (const item of stream) {
          if (this.lifecycleEpoch !== epoch) break
          item.accept()
          this.setSnapshot(item.value)
        }
      }
      try {
        await consumeStream()
      } catch (_streamEnded) {
        // Stream terminated during unload or reconnect.
      }
    })()
  }

  async dispose(): Promise<void> {
    this.lifecycleEpoch += 1
    this.lifecycleState = 'disposed'
    const disposeStream = this.streamDispose
    this.streamDispose = undefined
    await disposeStream?.()
    this.listeners.clear()
  }
}

export function resolveSessionWorkspace(ctx: KnowledgeClientContext, sessionId: string): string | undefined {
  const sessions = safeGetClientService<KnowledgeClientContext['sessions']>(ctx, 'sessions')
  const wd = sessions?.binding?.(sessionId)?.session?.projections?.faceOf?.('workingDirectory')?.getSnapshot()
  if (typeof wd === 'string' && wd !== '') return wd
  const list = sessions?.list?.getSnapshot()
  if (list === undefined || typeof list !== 'object' || Array.isArray(list)) return undefined
  const projected = list.projectionsBySession?.[sessionId]?.values?.workingDirectory
  if (typeof projected === 'string' && projected !== '') return projected
  const summaryWd = list.byId?.[sessionId]?.projectionValues?.workingDirectory
  if (typeof summaryWd === 'string' && summaryWd !== '') return summaryWd
  const summaryCwd = list.byId?.[sessionId]?.cwd
  if (typeof summaryCwd === 'string' && summaryCwd !== '') return summaryCwd
  return undefined
}

export async function detachAttachmentFromSession(
  ctx: KnowledgeClientContext,
  store: KnowledgeClientStore,
  sessionId: string,
  target: KnowledgeAttachmentRef,
): Promise<boolean> {
  const remote = ctx.remote.knowledge
  if (remote === undefined) return false
  const ws = resolveSessionWorkspace(ctx, sessionId)
  const current = await remote.getAttachments(sessionId, ws)
  if (!current.ok) return false
  const targetKey = attachmentKey(target)
  const matches = (item: KnowledgeAttachmentRef) => attachmentKey(item) === targetKey
  let changed = false
  if (ws !== undefined && current.value.workspace.some(matches)) {
    const res = await remote.setAttachments('workspace', ws, current.value.workspace.filter(item => !matches(item)))
    if (!res.ok) return false
    changed = true
  }
  if (current.value.session.some(matches)) {
    const res = await remote.setAttachments('session', sessionId, current.value.session.filter(item => !matches(item)))
    if (!res.ok) {
      if (changed) store.notifyAttachmentsChanged()
      return false
    }
    changed = true
  }
  if (changed) store.notifyAttachmentsChanged()
  return changed
}

type FetchSplitDirsResult =
  | { ok: true; entries: Record<string, KnowledgeEntryItem[]> }
  | { ok: false; error: string }

async function fetchMissingSplitDirs(
  ctx: KnowledgeClientContext,
  target: KnowledgeAttachmentRef,
  bucket: ReadonlyMap<string, KnowledgeAttachmentRef>,
  entriesByNode: Readonly<Record<string, KnowledgeEntryItem[]>>,
): Promise<FetchSplitDirsResult> {
  const missing = getMissingAncestorDirsForSplit(target, bucket, entriesByNode)
  if (missing.length === 0) return { ok: true, entries: { ...entriesByNode } }
  const remote = ctx.remote.knowledge
  if (remote === undefined) return { ok: false, error: 'Knowledge service unavailable' }
  const fetched = await Promise.all(missing.map(async (coord) => {
    const key = nodeStorageKey(coord.spaceId, coord.relPath)
    try {
      const res = await remote.listEntries(coord.spaceId, coord.relPath)
      return { key, res }
    } catch (error) {
      return {
        key,
        res: { ok: false as const, error: { message: error instanceof Error ? error.message : 'Failed to load directory' } },
      }
    }
  }))
  const failed = fetched.find(item => !item.res.ok)
  if (failed !== undefined && !failed.res.ok) {
    return { ok: false, error: failed.res.error.message ?? 'Failed to load directory' }
  }
  const merged: Record<string, KnowledgeEntryItem[]> = { ...entriesByNode }
  for (const item of fetched) {
    if (item.res.ok) merged[item.key] = item.res.value
  }
  return { ok: true, entries: merged }
}

export async function toggleQuickAttachment(
  ctx: KnowledgeClientContext,
  store: KnowledgeClientStore,
  sessionId: string,
  target: KnowledgeAttachmentRef,
  spaceMeta: { id: string; slug: string },
  entriesByNode: Readonly<Record<string, KnowledgeEntryItem[]>>,
): Promise<{ ok: boolean; error?: string }> {
  const remote = ctx.remote.knowledge
  if (remote === undefined) return { ok: false, error: 'Knowledge service unavailable' }
  const ws = resolveSessionWorkspace(ctx, sessionId)
  const current = await remote.getAttachments(sessionId, ws)
  if (!current.ok) {
    return { ok: false, error: current.error.message ?? 'Failed to load attachments' }
  }
  const wsMap = toAttachmentMap(current.value.workspace)
  const sessMap = toAttachmentMap(current.value.session)
  const effectiveMap = toAttachmentMap(current.value.effective)
  const isChecked = getNodeCheckState(target, effectiveMap) === 'checked'

  if (isChecked) {
    let changed = false
    const wsState = ws !== undefined ? getNodeCheckState(target, wsMap) : 'unchecked'
    if (ws !== undefined && (wsState === 'checked' || wsState === 'indeterminate')) {
      let merged = entriesByNode
      if (wsState === 'checked') {
        const split = await fetchMissingSplitDirs(ctx, target, wsMap, entriesByNode)
        if (!split.ok) return { ok: false, error: split.error }
        merged = split.entries
      }
      const nextWs = detachNodeFromBucket(wsMap, target, spaceMeta, merged)
      const res = await remote.setAttachments('workspace', ws, [...nextWs.values()])
      if (!res.ok) return { ok: false, error: res.error.message ?? 'Failed to save attachments' }
      changed = true
    }
    const sessState = getNodeCheckState(target, sessMap)
    if (sessState === 'checked' || sessState === 'indeterminate') {
      let merged = entriesByNode
      if (sessState === 'checked') {
        const split = await fetchMissingSplitDirs(ctx, target, sessMap, entriesByNode)
        if (!split.ok) {
          if (changed) store.notifyAttachmentsChanged()
          return { ok: false, error: split.error }
        }
        merged = split.entries
      }
      const nextSess = detachNodeFromBucket(sessMap, target, spaceMeta, merged)
      const res = await remote.setAttachments('session', sessionId, [...nextSess.values()])
      if (!res.ok) {
        if (changed) store.notifyAttachmentsChanged()
        return { ok: false, error: res.error.message ?? 'Failed to save attachments' }
      }
      changed = true
    }
    if (changed) store.notifyAttachmentsChanged()
    return { ok: true }
  }

  const targetScope: 'workspace' | 'session' = ws !== undefined ? 'workspace' : 'session'
  const targetKey = targetScope === 'workspace' ? (ws as string) : sessionId
  const bucket = targetScope === 'workspace' ? wsMap : sessMap
  const nextBucket = toggleSelectionNode(bucket, target, spaceMeta, entriesByNode)
  const res = await remote.setAttachments(targetScope, targetKey, [...nextBucket.values()])
  if (!res.ok) return { ok: false, error: res.error.message ?? 'Failed to save attachments' }
  store.notifyAttachmentsChanged()
  return { ok: true }
}
