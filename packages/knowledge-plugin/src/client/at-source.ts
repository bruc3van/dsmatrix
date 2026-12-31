import { formatFileMention, normalizePosixPath, sessionFileAddress } from '../shared/types.ts'
import { safeGetClientService } from './store.ts'
import type { KnowledgeClientContext, TranslateFn } from './types.ts'

export const AT_SOURCE_NAME = 'knowledge'

const ON_DEMAND_REF_PREFIX = 'kb-ondemand:'
const MAX_CACHE_ENTRIES = 200

export function encodeOnDemandRef(spaceId: string, relPath: string): string {
  return `${ON_DEMAND_REF_PREFIX}${encodeURIComponent(spaceId)}:${encodeURIComponent(relPath)}`
}

export function parseOnDemandRef(ref: string): { spaceId: string; relPath: string } | undefined {
  if (!ref.startsWith(ON_DEMAND_REF_PREFIX)) return undefined
  const rest = ref.slice(ON_DEMAND_REF_PREFIX.length)
  const sepIdx = rest.indexOf(':')
  if (sepIdx <= 0 || sepIdx === rest.length - 1) return undefined
  try {
    const spaceId = decodeURIComponent(rest.slice(0, sepIdx))
    const relPath = decodeURIComponent(rest.slice(sepIdx + 1))
    if (spaceId === '' || relPath === '') return undefined
    return { spaceId, relPath }
  } catch (_badEncoding) {
    // Reject malformed percent-encoded refs rather than throwing during serialization.
    return undefined
  }
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  if (err instanceof Error) {
    if (err.name === 'AbortError') return true
    if ('code' in err && (err as { code?: unknown }).code === 'ABORT_ERR') return true
  }
  return false
}

function setBounded(map: Map<string, string>, key: string, value: string): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

export function registerKnowledgeAtSource(ctx: KnowledgeClientContext, t: TranslateFn): () => void {
  const inputTriggers = safeGetClientService<KnowledgeClientContext['inputTriggers']>(ctx, 'inputTriggers')
  if (inputTriggers === undefined) return () => {}
  // Last-known paths are used solely for synchronous clipboard/pick display hints;
  // serialize() and openReference() always delegate freshness and permission checks to the host.
  const lastKnownPaths = new Map<string, string>()
  const displayPaths = new Map<string, string>()
  const inFlight = new Map<string, Promise<string | undefined>>()
  let disposed = false
  let openSeq = 0

  const resolveOnDemandPath = async (ref: string, signal?: AbortSignal): Promise<string | undefined> => {
    if (signal?.aborted === true) {
      const abortErr = new Error('Operation aborted')
      abortErr.name = 'AbortError'
      throw abortErr
    }
    const parsed = parseOnDemandRef(ref)
    if (parsed === undefined) return undefined
    const remote = ctx.remote.knowledge
    const materializeDocument = remote?.materializeDocument?.bind(remote)
    if (materializeDocument === undefined) return undefined

    const run = async (): Promise<string | undefined> => {
      try {
        const res = await materializeDocument(parsed.spaceId, parsed.relPath, signal)
        if (!res.ok || res.value.localPath === '') {
          lastKnownPaths.delete(ref)
          return undefined
        }
        const normalized = normalizePosixPath(res.value.localPath)
        setBounded(lastKnownPaths, ref, normalized)
        return normalized
      } catch (materializeErr) {
        if (isAbortError(materializeErr, signal)) throw materializeErr
        // Degrade cleanly to metadata hint when offline or materialization fails.
        lastKnownPaths.delete(ref)
        return undefined
      }
    }

    if (signal !== undefined) {
      return run()
    }
    const existing = inFlight.get(ref)
    if (existing !== undefined) return existing
    const promise = run().finally(() => {
      if (inFlight.get(ref) === promise) inFlight.delete(ref)
    })
    inFlight.set(ref, promise)
    return promise
  }

  const unregister = inputTriggers.registerSource({
    trigger: '@',
    name: AT_SOURCE_NAME,
    order: 100,
    showGroupTitle: true,
    codec: {
      clipboardText(ref: string): string {
        const parsed = parseOnDemandRef(ref)
        if (parsed !== undefined) {
          const cached = lastKnownPaths.get(ref)
          if (cached !== undefined) return formatFileMention({ path: cached, kind: 'file' })
          const display = displayPaths.get(ref) ?? `${parsed.spaceId}/${parsed.relPath}`
          return formatFileMention({ path: display, kind: 'file' })
        }
        const isDir = ref.endsWith('/')
        return formatFileMention({ path: ref, kind: isDir ? 'directory' : 'file' })
      },
      async serialize(ref: string, signal?: AbortSignal): Promise<string> {
        const parsed = parseOnDemandRef(ref)
        if (parsed !== undefined) {
          const localPath = await resolveOnDemandPath(ref, signal)
          if (localPath !== undefined) {
            return formatFileMention({ path: localPath, kind: 'file' })
          }
          const display = displayPaths.get(ref) ?? `${parsed.spaceId}/${parsed.relPath}`
          return `[knowledge:${display} (spaceId=${parsed.spaceId}, relPath=${parsed.relPath})]`
        }
        const isDir = ref.endsWith('/')
        return formatFileMention({ path: ref, kind: isDir ? 'directory' : 'file' })
      },
    },
    async candidates(_session: unknown, req: { query?: string; signal?: AbortSignal }) {
      const remote = ctx.remote.knowledge
      if (remote === undefined) return []
      const res = await remote.searchFiles(req.query ?? '', 40, undefined, req.signal)
      if (!res.ok) return []
      const out: Array<{
        name: string
        label: string
        description: string
        section: string
        icon: 'folder' | 'file'
        value: string
      }> = []
      for (const item of res.value) {
        const isDir = item.kind === 'directory'
        if (isDir && item.synced === false) continue
        const pathDesc = `${item.slug}/${item.relPath}`
        const snippet = item.snippet?.trim() ?? ''
        if (item.synced === false) {
          const ref = encodeOnDemandRef(item.spaceId, item.relPath)
          setBounded(displayPaths, ref, pathDesc)
          const onDemandTag = t('mention.onDemand')
          const description = snippet !== ''
            ? `${pathDesc} · ${onDemandTag} · ${snippet}`
            : `${pathDesc} · ${onDemandTag}`
          out.push({
            name: item.name,
            label: item.name,
            description,
            section: t('mention.section'),
            icon: 'file',
            value: ref,
          })
          continue
        }
        const normAbs = normalizePosixPath(item.absPath).replace(/\/+$/, '')
        out.push({
          name: item.name,
          label: item.name,
          description: snippet !== '' ? `${pathDesc} · ${snippet}` : pathDesc,
          section: t('mention.section'),
          icon: isDir ? 'folder' : 'file',
          value: isDir ? normAbs + '/' : normAbs,
        })
      }
      return out
    },
    onPick(pick: { candidate?: { name?: string; label?: string; icon?: string; value?: string } }) {
      const candidate = pick.candidate ?? {}
      const rawCandidateValue = candidate.value ?? ''
      const parsedOnDemand = parseOnDemandRef(rawCandidateValue)
      if (parsedOnDemand !== undefined) {
        const fallbackLabel = parsedOnDemand.relPath.split('/').at(-1) ?? parsedOnDemand.relPath
        const label = candidate.label ?? candidate.name ?? fallbackLabel
        const cached = lastKnownPaths.get(rawCandidateValue)
        const display = cached ?? displayPaths.get(rawCandidateValue) ?? `${parsedOnDemand.spaceId}/${parsedOnDemand.relPath}`
        return {
          insert: {
            source: AT_SOURCE_NAME,
            ref: rawCandidateValue,
            label,
            appearance: 'file',
            clipboardText: formatFileMention({ path: display, kind: 'file' }),
          },
        }
      }
      const rawValue = normalizePosixPath(rawCandidateValue)
      const isDir = candidate.icon === 'folder' || rawValue.endsWith('/')
      const normalizedRef = isDir ? rawValue.replace(/\/+$/, '') + '/' : rawValue
      const label = candidate.label ?? candidate.name ?? normalizedRef.replace(/\/$/, '').split('/').at(-1) ?? normalizedRef
      return {
        insert: {
          source: AT_SOURCE_NAME,
          ref: normalizedRef,
          label,
          appearance: isDir ? 'folder' : 'file',
          clipboardText: formatFileMention({ path: normalizedRef, kind: isDir ? 'directory' : 'file' }),
        },
      }
    },
    openReference(session: { id?: string; sessionId?: string }, reference: { ref: string; appearance?: string }) {
      if (reference.appearance === 'folder' || reference.ref.endsWith('/')) return false
      const sidebarRight = safeGetClientService<KnowledgeClientContext['sidebarRight']>(ctx, 'sidebarRight')
      const activeSessionId = sidebarRight?.mounted.getSnapshot()
      const sessionId = session.sessionId ?? session.id ?? activeSessionId
      if (sessionId === undefined || sidebarRight === undefined || activeSessionId === undefined || activeSessionId !== sessionId) {
        return false
      }
      const parsedOnDemand = parseOnDemandRef(reference.ref)
      if (parsedOnDemand !== undefined) {
        const seq = ++openSeq
        void resolveOnDemandPath(reference.ref).then((localPath) => {
          if (disposed || seq !== openSeq) return
          const currentSessionId = sidebarRight.mounted.getSnapshot()
          if (currentSessionId === undefined || currentSessionId !== sessionId) return
          if (localPath !== undefined) {
            sidebarRight.openResource(sessionFileAddress(sessionId, localPath))
            return
          }
          const contextMenus = safeGetClientService<KnowledgeClientContext['contextMenus']>(ctx, 'contextMenus')
          contextMenus?.notify?.(t('mention.openFail'), false)
        }).catch(() => {
          if (disposed || seq !== openSeq) return
          const contextMenus = safeGetClientService<KnowledgeClientContext['contextMenus']>(ctx, 'contextMenus')
          contextMenus?.notify?.(t('mention.openFail'), false)
        })
        return true
      }
      const address = sessionFileAddress(sessionId, normalizePosixPath(reference.ref))
      sidebarRight.openResource(address)
      return true
    },
  })

  return () => {
    disposed = true
    unregister()
  }
}
