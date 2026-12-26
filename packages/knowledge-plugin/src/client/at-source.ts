import { formatFileMention, normalizePosixPath, sessionFileAddress } from '../shared/types.ts'
import { safeGetClientService } from './store.ts'
import type { KnowledgeClientContext, TranslateFn } from './types.ts'

export const AT_SOURCE_NAME = 'knowledge'

export function registerKnowledgeAtSource(ctx: KnowledgeClientContext, t: TranslateFn): () => void {
  const inputTriggers = safeGetClientService<KnowledgeClientContext['inputTriggers']>(ctx, 'inputTriggers')
  if (inputTriggers === undefined) return () => {}
  return inputTriggers.registerSource({
    trigger: '@',
    name: AT_SOURCE_NAME,
    order: 100,
    showGroupTitle: true,
    codec: {
      clipboardText(ref: string): string {
        const isDir = ref.endsWith('/')
        return formatFileMention({ path: ref, kind: isDir ? 'directory' : 'file' })
      },
      async serialize(ref: string): Promise<string> {
        const isDir = ref.endsWith('/')
        return formatFileMention({ path: ref, kind: isDir ? 'directory' : 'file' })
      },
    },
    async candidates(_session: unknown, req: { query?: string; signal?: AbortSignal }) {
      const remote = ctx.remote.knowledge
      if (remote === undefined) return []
      const res = await remote.searchFiles(req.query ?? '', 40, undefined, req.signal)
      if (!res.ok) return []
      return res.value
        .filter(item => item.synced !== false)
        .map((item) => {
          const normAbs = normalizePosixPath(item.absPath).replace(/\/+$/, '')
          const isDir = item.kind === 'directory'
          const pathDesc = `${item.slug}/${item.relPath}`
          const snippet = item.snippet?.trim() ?? ''
          return {
            name: item.name,
            label: item.name,
            description: snippet !== '' ? `${pathDesc} · ${snippet}` : pathDesc,
            section: t('mention.section'),
            icon: isDir ? 'folder' : 'file',
            value: isDir ? normAbs + '/' : normAbs,
          }
        })
    },
    onPick(pick: { candidate?: { name?: string; label?: string; icon?: string; value?: string } }) {
      const candidate = pick.candidate ?? {}
      const rawValue = normalizePosixPath(candidate.value ?? '')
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
      const sessionId = session.sessionId ?? session.id ?? sidebarRight?.mounted.getSnapshot()
      if (sessionId === undefined || sidebarRight === undefined) return false
      const address = sessionFileAddress(sessionId, normalizePosixPath(reference.ref))
      sidebarRight.openResource(address)
      return true
    },
  })
}
