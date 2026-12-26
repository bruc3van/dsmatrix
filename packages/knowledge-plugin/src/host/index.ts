/**
 * Cordis Host entry for `@dsmatrix/plugin-knowledge`.
 * Zero static imports of `@deepseek-ai/*` or `zod`: operates strictly through
 * the live Cordis `ctx` capabilities so packaged bundles run standalone.
 */

import { join } from 'node:path'
import {
  createKnowledgeRemoteDescriptors, KNOWLEDGE_PACKAGE_NAME, KNOWLEDGE_SERVICE_KEY,
  type KnowledgePluginConfig,
} from '../shared/types.ts'
import { KnowledgeAttachmentsStore } from './attachments.ts'
import { createKnowledgeRemoteService } from './remote.ts'
import { DESIRED_SPACES_FILENAME, KnowledgeSyncEngine } from './sync.ts'
import { registerKnowledgeTools, type ToolsServiceLike } from './tools.ts'

interface HostContextLike {
  get?(name: string): unknown
  reflect?: { provide(name: string, value: unknown): () => void }
  typert?: {
    register(contribution: {
      package: string
      face: 'host'
      schemas: unknown[]
      model: { services: unknown[]; events: unknown[]; objects: unknown[] }
      invocations: unknown[]
    }): () => void
  }
  credentials?: { resolve(ref: string): Promise<string | { value: string } | undefined> }
  systemPrompt?: {
    context(entry: {
      name: string
      order: number
      required?: boolean
      interpolate?: boolean
      text: string | ((ctx: { agent?: { session?: { id: string } } }) => string)
    }): () => void
  }
  workingDirectory?: { get(session: { id: string }): string }
  tools?: ToolsServiceLike
  sessions?: { get?(id: string): { id: string } | undefined }
  sessionPersistence?: { stat?(id: string, options?: { signal?: AbortSignal }): Promise<{ header: { cwd?: string } } | undefined> }
  sessionProjections?: { getProjectionsFromCache?(header: { cwd?: string }, keys: readonly string[]): { values?: { workingDirectory?: string } } | undefined }
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  effect?(fn: () => void | (() => void), label?: string): () => void
  inject?(services: readonly string[], callback: (child: HostContextLike) => void | (() => void)): unknown
}

function safeGet<T>(ctx: HostContextLike, key: string): T | undefined {
  if (typeof ctx.get === 'function') return ctx.get(key) as T | undefined
  return (ctx as Record<string, unknown>)[key] as T | undefined
}

export const name = 'dsmatrix-knowledge'

export function apply(ctx: HostContextLike | undefined, config: KnowledgePluginConfig | undefined): void {
  if (ctx === undefined || config?.enabled !== true) return
  if (!config.serverUrl || !config.credential || !config.knowledgeDir) return

  const knowledgeDir = config.knowledgeDir
  const credentialRef = config.credential
  const desiredFile = config.desiredFile ?? join(knowledgeDir, DESIRED_SPACES_FILENAME)
  const attachments = new KnowledgeAttachmentsStore(knowledgeDir)

  let liveCredentials: HostContextLike['credentials'] | undefined = safeGet<HostContextLike['credentials']>(ctx, 'credentials')
  let lifecycleState: 'idle' | 'running' | 'disposed' = 'idle'

  const resolveToken = async (refName: string): Promise<string | undefined> => {
    const svc = liveCredentials ?? safeGet<{ resolve?(ref: string): Promise<string | { value?: string } | undefined> }>(ctx, 'credentials')
    if (svc?.resolve === undefined) return process.env[refName]
    const resolved = await svc.resolve(refName)
    if (typeof resolved === 'string') return resolved
    if (resolved !== undefined && typeof resolved.value === 'string') return resolved.value
    return undefined
  }

  const sync = new KnowledgeSyncEngine(
    {
      ...config,
      serverUrl: config.serverUrl,
      credential: config.credential,
      knowledgeDir,
      desiredFile,
    },
    resolveToken,
    attachments,
  )

  const getWorkspacePath = async (sessionId: string, signal?: AbortSignal): Promise<string | undefined> => {
    const wd = safeGet<HostContextLike['workingDirectory']>(ctx, 'workingDirectory')
    const sessions = safeGet<HostContextLike['sessions']>(ctx, 'sessions')
    const live = sessions?.get?.(sessionId)
    if (live !== undefined) {
      try {
        return wd?.get?.(live)
      } catch {
        return undefined
      }
    }
    const persistence = safeGet<HostContextLike['sessionPersistence']>(ctx, 'sessionPersistence')
    if (persistence?.stat === undefined) return undefined
    try {
      const stored = await persistence.stat(sessionId, signal === undefined ? undefined : { signal })
      if (stored === undefined) return undefined
      const projections = safeGet<HostContextLike['sessionProjections']>(ctx, 'sessionProjections')
      const cached = projections?.getProjectionsFromCache?.(stored.header, ['workingDirectory'])?.values?.workingDirectory
      return cached ?? stored.header.cwd
    } catch {
      return undefined
    }
  }

  const remoteService = createKnowledgeRemoteService(
    sync,
    attachments,
    { getWorkspacePath },
    {
      ...(config.dshHome !== undefined ? { dshHome: config.dshHome } : {}),
      knowledgeDir,
      maxFileBytes: config.maxFileBytes ?? 50 * 1024 * 1024,
    },
  )

  const KNOWLEDGE_CONTEXT_NAME = 'dsmatrix:knowledge-attachments'

  const registerLifecycle = (hostCtx: HostContextLike): (() => void) => {
    const disposers: Array<() => void> = []
    if (hostCtx.on !== undefined) {
      const unsubCred = hostCtx.on('credentials/reference-updated', (ref) => {
        if (typeof ref === 'string') sync.onCredentialUpdated(ref)
      })
      if (typeof unsubCred === 'function') disposers.push(unsubCred)
      const unsubSession = hostCtx.on('session/disposed', (session) => {
        const id = (session as { id?: unknown } | undefined)?.id
        if (typeof id === 'string' && id !== '') attachments.forgetSession(id)
      })
      if (typeof unsubSession === 'function') disposers.push(unsubSession)
      const unsubSessionEvent = hostCtx.on('session/event', (subject, event) => {
        const sessionId = (subject as { id?: unknown } | undefined)?.id
        const ev = event as { type?: unknown; data?: { source?: { kind?: unknown; form?: unknown; sections?: unknown } } } | undefined
        const source = ev?.data?.source
        if (typeof sessionId !== 'string' || sessionId === '' || ev?.type !== 'user/message' || source?.kind !== 'runtime-context') {
          return
        }
        if (source.form === 'snapshot' && Array.isArray(source.sections)) {
          const includesKnowledge = source.sections.some(section => (section as { name?: unknown } | null)?.name === KNOWLEDGE_CONTEXT_NAME)
          if (!includesKnowledge) return
        }
        attachments.commitSession(sessionId)
      })
      if (typeof unsubSessionEvent === 'function') disposers.push(unsubSessionEvent)
    }
    const startSyncOnce = (): void => {
      if (lifecycleState !== 'idle') return
      lifecycleState = 'running'
      sync.start()
    }
    // Wait for the Cordis credentials service when neither it nor an env fallback is ready yet.
    if (liveCredentials !== undefined || process.env[credentialRef] !== undefined || hostCtx.inject === undefined) {
      startSyncOnce()
    }
    disposers.push(() => {
      lifecycleState = 'disposed'
      sync.dispose()
      remoteService.dispose()
    })
    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }

  const registerTypert = (hostCtx: HostContextLike): (() => void) => {
    const disposers: Array<() => void> = []
    if (hostCtx.reflect?.provide !== undefined) {
      disposers.push(hostCtx.reflect.provide(KNOWLEDGE_SERVICE_KEY, remoteService))
    }
    const typert = safeGet<HostContextLike['typert']>(hostCtx, 'typert')
    if (typert?.register !== undefined) {
      disposers.push(typert.register({
        package: KNOWLEDGE_PACKAGE_NAME,
        face: 'host',
        schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: createKnowledgeRemoteDescriptors(),
      }))
    }
    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }

  if (ctx.effect !== undefined) {
    ctx.effect(() => registerLifecycle(ctx), 'dsmatrix-knowledge: host lifecycle')
  } else {
    registerLifecycle(ctx)
  }

  if (ctx.inject !== undefined) {
    ctx.inject(['credentials'], (credCtx) => {
      const nextCreds = safeGet<HostContextLike['credentials']>(credCtx, 'credentials')
      const changed = nextCreds !== liveCredentials
      liveCredentials = nextCreds
      if (lifecycleState === 'disposed') return
      if (lifecycleState === 'idle') {
        lifecycleState = 'running'
        sync.start()
      } else if (changed) {
        sync.onCredentialUpdated(credentialRef)
      }
      return () => {
        if (liveCredentials === nextCreds) {
          liveCredentials = undefined
        }
      }
    })
    ctx.inject(['typert'], (typertCtx) => registerTypert(typertCtx))
    ctx.inject(['tools'], (toolsCtx) => registerKnowledgeTools(toolsCtx, sync))
    ctx.inject(['systemPrompt', 'workingDirectory'], (child) => {
      const promptSvc = safeGet<HostContextLike['systemPrompt']>(child, 'systemPrompt')
      const wdSvc = safeGet<HostContextLike['workingDirectory']>(child, 'workingDirectory')
      if (promptSvc?.context === undefined) return
      return promptSvc.context({
        name: KNOWLEDGE_CONTEXT_NAME,
        order: 230,
        required: false,
        interpolate: false,
        text: ({ agent }) => {
          const session = agent?.session
          if (session === undefined) return ''
          let cwd: string | undefined
          try { cwd = wdSvc?.get(session) } catch { cwd = undefined }
          return attachments.buildPromptText(session.id, cwd, (items) => sync.getAttachmentSignatures(items))
        },
      })
    })
  } else {
    registerTypert(ctx)
    registerKnowledgeTools(ctx, sync)
  }
}
