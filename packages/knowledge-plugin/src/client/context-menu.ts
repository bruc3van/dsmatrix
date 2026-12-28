import { canMaintainKnowledgePath, normalizePosixPath, type KnowledgeSpaceState } from '../shared/types.ts'
import { formatRemoteError } from './format.ts'
import { resolveSessionWorkspace, safeGetClientService, type KnowledgeClientStore } from './store.ts'
import type { KnowledgeClientContext, TranslateFn } from './types.ts'

export function resolveShareTargetPath(
  space: Pick<KnowledgeSpaceState, 'permission' | 'maintainPrefixes'>,
  fileName: string,
  knownFilePaths?: ReadonlySet<string>,
): string {
  const defaultPath = `shared/${fileName}`
  if (canMaintainKnowledgePath(space, defaultPath) && knownFilePaths?.has('shared') !== true) return defaultPath
  const firstDirPrefix = (space.maintainPrefixes ?? [])
    .map(prefix => normalizePosixPath(prefix).replace(/^\/+|\/+$/g, ''))
    .find(prefix => prefix !== '' && knownFilePaths?.has(prefix.toLowerCase()) !== true)
  if (firstDirPrefix !== undefined && canMaintainKnowledgePath(space, `${firstDirPrefix}/${fileName}`)) {
    return `${firstDirPrefix}/${fileName}`
  }
  return defaultPath
}

function collapsePosixSegments(input: string): string {
  const isDrive = /^[A-Za-z]:\//.test(input)
  const isAbsolute = input.startsWith('/') || isDrive
  const prefix = isDrive ? input.slice(0, 3) : (isAbsolute ? '/' : '')
  const body = isDrive ? input.slice(3) : (isAbsolute ? input.slice(1) : input)
  const out: string[] = []
  for (const part of body.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out.at(-1) !== '..') out.pop()
      else if (!isAbsolute) out.push('..')
      continue
    }
    out.push(part)
  }
  return prefix + out.join('/')
}

export function isInsideKnowledgeDir(filePath: string, knowledgeDir: string): boolean {
  if (!filePath || !knowledgeDir) return false
  const rawTarget = normalizePosixPath(filePath)
  const rawBase = normalizePosixPath(knowledgeDir).replace(/\/+$/, '')
  const target = collapsePosixSegments(rawTarget)
  const base = collapsePosixSegments(rawBase)
  const foldCase = /^[A-Za-z]:\//.test(base) || /^[A-Za-z]:\//.test(target)
  const t = foldCase ? target.toLowerCase() : target
  const b = foldCase ? base.toLowerCase() : base
  return t === b || t.startsWith(b + '/')
}

export function registerShareContextMenu(
  ctx: KnowledgeClientContext,
  store: KnowledgeClientStore,
  t: TranslateFn,
): () => void {
  const contextMenus = safeGetClientService<KnowledgeClientContext['contextMenus']>(ctx, 'contextMenus')
  if (contextMenus === undefined) return () => {}
  return contextMenus.register({
    id: 'dsmatrix-knowledge.share',
    target: 'file',
    order: 250,
    resolve(target: { sessionId: string; path: string; hostId?: string }) {
      if (typeof target.hostId === 'string' && target.hostId.trim() !== '') return []
      const snap = store.getSnapshot()
      const rawPath = normalizePosixPath(target.path)
      const isAbs = rawPath.startsWith('/') || /^[A-Za-z]:\//.test(rawPath)
      const ws = !isAbs ? resolveSessionWorkspace(ctx, target.sessionId) : undefined
      const resolvedPath = !isAbs && ws !== undefined ? `${normalizePosixPath(ws).replace(/\/+$/, '')}/${rawPath}` : rawPath
      if (isInsideKnowledgeDir(resolvedPath, snap.knowledgeDir)) return []
      const writableSpaces = snap.spaces.filter(s => s.permission === 'maintain' || (s.permission === 'read' && s.allowContributions === true))
      if (writableSpaces.length === 0) return []
      const fileName = rawPath.split('/').at(-1) ?? 'shared-file'
      return writableSpaces.map(space => ({
        id: `share:${space.id}`,
        label: `${t('menu.share')} → ${space.name}`,
        failureLabel: t('menu.shareFail'),
        run: async () => {
          const remote = ctx.remote.knowledge
          if (remote === undefined) return
          let knownFilePaths: ReadonlySet<string> | undefined
          if (!canMaintainKnowledgePath(space, `shared/${fileName}`) && (space.maintainPrefixes?.length ?? 0) > 0) {
            const listed = await remote.listSpaceDocuments(space.id)
            if (listed.ok) {
              knownFilePaths = new Set(listed.value.map(doc => normalizePosixPath(doc.relPath).toLowerCase()))
            }
          }
          const targetRelPath = resolveShareTargetPath(space, fileName, knownFilePaths)
          const res = await remote.submitDocumentFromSession(
            target.sessionId,
            target.path,
            space.id,
            targetRelPath,
            fileName,
            undefined,
          )
          if (!res.ok) {
            contextMenus.notify?.(formatRemoteError(res.error, t('menu.shareFail'), t), false)
            return
          }
          contextMenus.notify?.(t('menu.shareOk'), true)
        },
      }))
    },
  })
}
