import { callControlBridgeJson, resolveControlBridgeCredentials } from './bridge-client.ts'
import type {
  EnterpriseHostWorkspaceEscalationConfig,
  HostContextLike,
  SessionEventLike,
  SessionLike,
  SessionPersistenceServiceLike,
  SystemPromptServiceLike,
  ToolsServiceLike,
} from './types.ts'

const DEFAULT_ACK_DRAIN_MS = 250

const WORKSPACE_ESCALATION_PROMPT = [
  'Hosted workspace escalation policy:',
  '- You are currently running in a lightweight `web` workspace without a full desktop GUI.',
  '- Call `dsmatrix_escalate_virtual_desktop` only when the task genuinely requires a full Linux desktop GUI, multi-window desktop apps, persistent browser login sessions, or human login/CAPTCHA takeover via noVNC.',
  '- Never call `dsmatrix_escalate_virtual_desktop` from a subagent session; report the GUI requirement to the primary agent instead.',
  '- When calling `dsmatrix_escalate_virtual_desktop`, keep any companion text brief (or omit it) and do not invoke additional tools in this turn; once the session resumes inside the virtual desktop container, the upgrade is already complete.',
].join('\n')

function safeGet<T>(ctx: HostContextLike, name: string): T | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name) as T | undefined
  } catch (_missingService) {
    // Optional Cordis service may not be registered in this profile.
    return undefined
  }
}

async function disposeResource(resource: unknown): Promise<void> {
  if (typeof resource === 'function') {
    await (resource as () => unknown)()
    return
  }
  if (resource !== null && typeof resource === 'object') {
    const disposable = resource as { dispose?: () => unknown }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export interface WorkspaceEscalationHandle {
  cleanup(): Promise<void>
}

export function attachWorkspaceEscalationModule(
  ctx: HostContextLike,
  config: EnterpriseHostWorkspaceEscalationConfig,
  activeRunsBySession?: ReadonlyMap<string, string>,
): WorkspaceEscalationHandle {
  if (config.enabled === false) {
    return { cleanup: async () => undefined }
  }

  const ackDrainMs = typeof config.ackDrainMs === 'number' && Number.isFinite(config.ackDrainMs)
    ? Math.max(0, Math.floor(config.ackDrainMs))
    : DEFAULT_ACK_DRAIN_MS
  const escalatingSessions = new Map<string, { resumeRunId: string; acked: boolean }>()
  const pendingFlushTasks = new Set<Promise<void>>()
  const cancelDrainWaiters = new Set<() => void>()
  let cleaningUp = false
  const disposers: Array<() => Promise<void> | void> = []

  const waitDrainGrace = (): Promise<void> => {
    if (ackDrainMs <= 0 || cleaningUp) return Promise.resolve()
    return new Promise<void>((resolveWait) => {
      const finish = (): void => {
        clearTimeout(timer)
        cancelDrainWaiters.delete(finish)
        resolveWait()
      }
      const timer = setTimeout(finish, ackDrainMs)
      timer.unref?.()
      cancelDrainWaiters.add(finish)
    })
  }

  const flushSessionAndAck = async (session: SessionLike, resumeRunId: string): Promise<void> => {
    const sessionsSvc = safeGet<{ flush?: (s: SessionLike) => Promise<boolean> }>(ctx, 'sessions')
    if (sessionsSvc !== undefined && typeof sessionsSvc.flush === 'function') {
      try {
        await sessionsSvc.flush(session)
      } catch (_sessionsFlushErr) {
        // Proceed to parallel event and direct persistence flush so ACK is not deadlocked.
      }
    } else if (typeof ctx.parallel === 'function') {
      try {
        await ctx.parallel('session/flush', session)
      } catch (_flushEventErr) {
        // Proceed to direct persistence flush so escalation ACK is not deadlocked.
      }
    }
    const persistence = safeGet<SessionPersistenceServiceLike>(ctx, 'sessionPersistence')
    if (persistence !== undefined && typeof persistence.flush === 'function') {
      try {
        await persistence.flush()
      } catch (_persistenceFlushErr) {
        // Persistence flush errors are non-fatal to sending ACK; server fallback timer also guards completion.
      }
    }
    // Brief grace window lets the live WebSocket deliver the turn/end frame before the proxy revokes the socket.
    await waitDrainGrace()
    const creds = resolveControlBridgeCredentials(config)
    if (creds !== undefined) {
      await callControlBridgeJson(creds, 'POST', '/workspace/escalate-ack', {
        sessionId: session.id,
        resumeRunId,
      }, undefined, 10_000).catch(() => undefined)
    }
  }

  if (typeof ctx.on === 'function') {
    const disposePreStep = ctx.on('agent/pre-step', async (payloadArg: unknown, nextArg: unknown) => {
      const payload = payloadArg as { agent?: { session?: SessionLike } } | undefined
      const sid = payload?.agent?.session?.id
      if (sid !== undefined && escalatingSessions.has(sid)) {
        return { kind: 'reject' }
      }
      if (typeof nextArg === 'function') {
        return (nextArg as () => Promise<unknown>)()
      }
      return { kind: 'enter', messages: [] }
    }, { global: true })
    disposers.push(disposePreStep)

    const disposeSessionEvents = ctx.on('session/event', (sessionArg: unknown, eventArg: unknown) => {
      if (cleaningUp) return
      const session = sessionArg as SessionLike | undefined
      const ev = eventArg as SessionEventLike | undefined
      if (session?.id === undefined || ev?.type !== 'turn/end') return
      const state = escalatingSessions.get(session.id)
      if (state === undefined || state.acked) return
      state.acked = true
      // Defer flush to a microtask so synchronous sibling session/event listeners (notably
      // session-persistence-jsonl enqueueLive) complete before we drain and flush to disk.
      const task = new Promise<void>((resolveFlush) => {
        queueMicrotask(() => {
          void flushSessionAndAck(session, state.resumeRunId).finally(resolveFlush)
        })
      }).finally(() => {
        pendingFlushTasks.delete(task)
      })
      pendingFlushTasks.add(task)
    }, { global: true })
    disposers.push(disposeSessionEvents)
  }

  const mountTools = (targetCtx: HostContextLike): (() => void) => {
    const toolsSvc = safeGet<ToolsServiceLike>(targetCtx, 'tools')
    if (toolsSvc === undefined || typeof toolsSvc.register !== 'function') return () => undefined
    return toolsSvc.register({
      name: 'dsmatrix_escalate_virtual_desktop',
      host: 'independent',
      isConcurrencySafe: () => false,
      description: 'Escalate the current managed web workspace in place to a full virtual desktop (Xvfb + Linux GUI + CUA + timed noVNC takeover) and automatically resume this session after handoff.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Concise explanation of why a full virtual desktop GUI or human takeover is required.',
          },
          resumePrompt: {
            type: 'string',
            description: 'Optional continuation prompt delivered automatically once the virtual desktop container is ready.',
          },
        },
        required: ['reason'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['escalating', 'rejected'] },
            resumeRunId: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['status', 'message'],
          additionalProperties: false,
        },
        render(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
          const rec = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
          const status = typeof rec['status'] === 'string' ? rec['status'] : 'rejected'
          const message = typeof rec['message'] === 'string' ? rec['message'] : ''
          return [{
            type: 'text',
            text: status === 'escalating'
              ? `Cloud virtual desktop escalation accepted for workspace handoff. ${message}`
              : `Cloud virtual desktop upgrade rejected: ${message}`,
          }]
        },
      },
      async execute(
        rawArgs: unknown,
        exec: {
          signal?: AbortSignal
          agent?: { session?: SessionLike }
          concludeTurn?: () => void
        },
      ): Promise<{ status: 'escalating' | 'rejected'; resumeRunId?: string; message: string }> {
        const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? rawArgs as Record<string, unknown>
          : {}
        const reason = typeof args['reason'] === 'string' ? args['reason'].trim().slice(0, 1000) : ''
        if (reason === '') {
          return { status: 'rejected', message: 'A non-empty reason is required to escalate to virtual desktop.' }
        }
        const resumePrompt = typeof args['resumePrompt'] === 'string' && args['resumePrompt'].trim() !== ''
          ? args['resumePrompt'].trim().slice(0, 4000)
          : undefined

        const session = exec.agent?.session
        if (session?.header?.origin === 'subagent') {
          return {
            status: 'rejected',
            message: 'Subagent sessions cannot trigger workspace escalation directly. Report this requirement to the primary agent so the main session can escalate.',
          }
        }
        const sessionId = session?.id ?? session?.header?.id ?? ''
        if (sessionId === '') {
          return { status: 'rejected', message: 'Unable to determine active sessionId for workspace escalation.' }
        }
        const alreadyEscalating = escalatingSessions.get(sessionId)
        if (alreadyEscalating !== undefined) {
          if (typeof exec.concludeTurn === 'function') exec.concludeTurn()
          return {
            status: 'escalating',
            resumeRunId: alreadyEscalating.resumeRunId,
            message: 'Workspace escalation is already in progress for this session.',
          }
        }

        const creds = resolveControlBridgeCredentials(config)
        if (creds === undefined) {
          return { status: 'rejected', message: 'Workspace upgrade service is unavailable in this environment.' }
        }

        const currentRunId = config.currentRunId?.trim()
          || activeRunsBySession?.get(sessionId)
          || process.env['DSMATRIX_RUN_ID']?.trim()
          || undefined

        const res = await callControlBridgeJson(creds, 'POST', '/workspace/escalate', {
          targetKind: 'virtual_desktop',
          sessionId,
          reason,
          ...(currentRunId !== undefined && currentRunId !== '' ? { currentRunId } : {}),
          ...(resumePrompt !== undefined ? { resumePrompt } : {}),
        }, exec.signal, 25_000)

        if (res.status !== 202 && (res.status < 200 || res.status >= 300)) {
          const code = typeof res.data['error'] === 'string' ? res.data['error'] : `http_${String(res.status)}`
          const detail = typeof res.data['message'] === 'string' ? res.data['message'] : code
          return { status: 'rejected', message: detail === code ? code : `${code}: ${detail}` }
        }

        const resumeRunId = typeof res.data['resumeRunId'] === 'string' ? res.data['resumeRunId'].trim() : ''
        if (resumeRunId === '') {
          return { status: 'rejected', message: 'Server accepted upgrade without returning a valid continuation run.' }
        }
        escalatingSessions.set(sessionId, { resumeRunId, acked: false })
        if (typeof exec.concludeTurn === 'function') {
          exec.concludeTurn()
        }
        return {
          status: 'escalating',
          resumeRunId,
          message: 'Cloud virtual desktop handoff scheduled for this session.',
        }
      },
    })
  }

  const mountSystemPrompt = (targetCtx: HostContextLike): (() => void) => {
    const sp = safeGet<SystemPromptServiceLike>(targetCtx, 'systemPrompt')
    if (sp === undefined || typeof sp.context !== 'function') return () => undefined
    return sp.context({
      name: 'dsmatrix-workspace-escalation-policy',
      order: 119,
      interpolate: false,
      text: (assembleCtx: unknown) => {
        const ac = assembleCtx as { scope?: unknown; session?: SessionLike } | undefined
        if (ac?.session?.header?.origin === 'subagent') return ''
        const toolsSvc = safeGet<ToolsServiceLike>(targetCtx, 'tools')
        if (toolsSvc !== undefined && typeof toolsSvc.get === 'function') {
          if (toolsSvc.get('dsmatrix_escalate_virtual_desktop', ac?.scope) === undefined) return ''
        }
        return WORKSPACE_ESCALATION_PROMPT
      },
    })
  }

  if (typeof ctx.inject === 'function') {
    const toolsFork = ctx.inject(['tools'], (child) => mountTools(child))
    disposers.push(() => disposeResource(toolsFork))
    const promptFork = ctx.inject(['systemPrompt'], (child) => mountSystemPrompt(child))
    disposers.push(() => disposeResource(promptFork))
  } else {
    disposers.push(mountTools(ctx))
    disposers.push(mountSystemPrompt(ctx))
  }

  return {
    async cleanup(): Promise<void> {
      cleaningUp = true
      for (const cancelWait of [...cancelDrainWaiters]) {
        cancelWait()
      }
      for (const dispose of disposers.splice(0, disposers.length).reverse()) {
        await dispose()
      }
      while (pendingFlushTasks.size > 0) {
        await Promise.allSettled([...pendingFlushTasks])
      }
      escalatingSessions.clear()
    },
  }
}
