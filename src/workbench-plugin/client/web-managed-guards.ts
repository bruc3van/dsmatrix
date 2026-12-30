import {
  WorkspaceTransitionBanner,
  type UseWorkspaceTransitionHook,
  type WorkspaceTransitionKind,
  type WorkspaceTransitionPhase,
  type WorkspaceTransitionState,
} from './components/WorkspaceTransitionBanner.tsx'
import type { CordisClientContext, SnapshotSource } from './types.ts'

export type {
  UseWorkspaceTransitionHook,
  WorkspaceTransitionKind,
  WorkspaceTransitionPhase,
  WorkspaceTransitionState,
}

const STATUS_POLL_MS = 1_500
const STATUS_POLL_RETRY_MS = 2_500
const ELAPSED_TICK_MS = 1_000
const SLOW_HINT_MS = 20_000
const RECONNECT_SLOW_MS = 12_000
const READY_DISMISS_MS = 3_500
const RELEASE_WATCH_WINDOW_MS = 15_000
const RESTORE_SESSION_TTL_MS = 5 * 60_000
const RESTORE_SESSION_TIMEOUT_MS = 15_000

const IDLE_TRANSITION_STATE: WorkspaceTransitionState = {
  phase: 'idle',
  kind: 'starting',
  elapsedSec: 0,
  slow: false,
  reconnectSlow: false,
  errorCode: null,
}

function createTransitionStore(initial: WorkspaceTransitionState): SnapshotSource<WorkspaceTransitionState> & {
  set(next: WorkspaceTransitionState): void
  patch(partial: Partial<WorkspaceTransitionState>): void
} {
  let value = initial
  const listeners = new Set<() => void>()
  const set = (next: WorkspaceTransitionState): void => {
    if (Object.is(value, next)) return
    value = next
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set,
    patch: (partial) => {
      set({ ...value, ...partial })
    },
  }
}

function extractFetchUrl(input: RequestInfo | URL): string | undefined {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (input !== null && typeof input === 'object') {
    if ('url' in input && typeof input.url === 'string') return input.url
    if ('href' in input && typeof input.href === 'string') return input.href
  }
  return undefined
}

function isSameOriginAppFetch(input: RequestInfo | URL): boolean {
  const rawUrl = extractFetchUrl(input)
  if (rawUrl === undefined) return false
  let resolved: URL | undefined
  try {
    resolved = new URL(rawUrl, window.location.href)
  } catch (_badFetchUrl) {
    // Ignore unparseable fetch URLs.
  }
  return resolved !== undefined
    && resolved.origin === window.location.origin
    && resolved.pathname.startsWith('/app/')
}

function isFetchFn(value: unknown): value is typeof window.fetch {
  return typeof value === 'function'
}

function readSessionStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage?.getItem(key) ?? null : null
  } catch (_storageReadErr) {
    // Restricted browser contexts may block sessionStorage access.
    return null
  }
}

function writeSessionStorage(key: string, value: string): void {
  try {
    window.sessionStorage?.setItem(key, value)
  } catch (_storageWriteErr) {
    // Restricted browser contexts may block sessionStorage writes.
  }
}

function removeSessionStorage(key: string): void {
  try {
    window.sessionStorage?.removeItem(key)
  } catch (_storageRemoveErr) {
    // Restricted browser contexts may block sessionStorage deletes.
  }
}

function extractManagedWorkspaceId(pathname: string): string | undefined {
  const match = /^\/app\/([^/]+)(?:\/|$)/u.exec(pathname)
  if (match === null || match[1] === undefined) return undefined
  let decoded = ''
  try {
    decoded = decodeURIComponent(match[1])
  } catch (_badWorkspaceId) {
    // Ignore malformed percent-encoding in pathname.
  }
  return decoded !== '' ? decoded : undefined
}

function parseRestoreSessionPayload(raw: string | null): string | undefined {
  if (raw === null || raw === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_badJson) {
    // Ignore corrupted sessionStorage restore entries.
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const rec = parsed as { sessionId?: unknown; ts?: unknown }
  if (typeof rec.sessionId !== 'string' || rec.sessionId === '') return undefined
  if (typeof rec.ts !== 'number' || !Number.isFinite(rec.ts)) return undefined
  if (Date.now() - rec.ts > RESTORE_SESSION_TTL_MS) return undefined
  return rec.sessionId
}

function mergeTransitionKind(
  current: WorkspaceTransitionKind,
  incoming: WorkspaceTransitionKind,
): WorkspaceTransitionKind {
  if (incoming === 'escalating_virtual_desktop' || incoming === 'switching_web') return incoming
  if (current === 'escalating_virtual_desktop' || current === 'switching_web') return current
  if (incoming === 'waking') return incoming
  return current === 'waking' ? current : incoming
}

export function installWebManagedProxyGuards(ctx: CordisClientContext, localeNamespace: string): void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') return
  if (typeof window.location?.pathname !== 'string') return
  const workspaceId = extractManagedWorkspaceId(window.location.pathname)
  if (workspaceId === undefined) return

  const restoreSessionKey = `dsmatrix:restore-session:${workspaceId}`
  const statusUrl = `/v1/web/workspaces/${encodeURIComponent(workspaceId)}/status`
  const wakeUrl = `/app/${encodeURIComponent(workspaceId)}/`
  const transitionStore = createTransitionStore(IDLE_TRANSITION_STATE)

  let disposed = false
  let navigating = false
  let rawFetchRef: typeof window.fetch | undefined
  let getActiveMainSessionId: () => string | undefined = () => undefined
  let connHandle: CordisClientContext['connection'] | undefined
  let releaseChangeSource: SnapshotSource<unknown> | undefined

  let statusCheckInFlight = false
  let wakeTriggered = false
  let transitionStartedAt = 0
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let elapsedTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectSlowTimer: ReturnType<typeof setTimeout> | undefined
  let readyDismissTimer: ReturnType<typeof setTimeout> | undefined
  let releaseWatchTimer: ReturnType<typeof setTimeout> | undefined
  let unsubReleaseWatch: (() => void) | undefined
  const abort = typeof AbortController === 'function' ? new AbortController() : undefined

  const clearPollTimer = (): void => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer)
      pollTimer = undefined
    }
  }

  const clearElapsedTimer = (): void => {
    if (elapsedTimer !== undefined) {
      clearTimeout(elapsedTimer)
      elapsedTimer = undefined
    }
  }

  const clearReconnectSlowTimer = (): void => {
    if (reconnectSlowTimer !== undefined) {
      clearTimeout(reconnectSlowTimer)
      reconnectSlowTimer = undefined
    }
  }

  const clearReadyDismissTimer = (): void => {
    if (readyDismissTimer !== undefined) {
      clearTimeout(readyDismissTimer)
      readyDismissTimer = undefined
    }
  }

  const clearReleaseWatch = (): void => {
    if (releaseWatchTimer !== undefined) {
      clearTimeout(releaseWatchTimer)
      releaseWatchTimer = undefined
    }
    unsubReleaseWatch?.()
    unsubReleaseWatch = undefined
  }

  const clearAllTimers = (): void => {
    clearPollTimer()
    clearElapsedTimer()
    clearReconnectSlowTimer()
    clearReadyDismissTimer()
    clearReleaseWatch()
  }

  const resolveRawFetch = (): typeof window.fetch | undefined => {
    if (rawFetchRef !== undefined) return rawFetchRef
    const fallback: unknown = Reflect.get(window, 'fetch')
    return isFetchFn(fallback) ? fallback : undefined
  }

  const redirectToWebLogin = (): void => {
    if (navigating || disposed) return
    navigating = true
    clearAllTimers()
    const returnTo = window.location.pathname + window.location.search
    window.location.assign(`/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`)
  }

  const reloadWithSessionRestore = (): void => {
    if (navigating || disposed) return
    navigating = true
    clearAllTimers()
    const activeSessionId = getActiveMainSessionId()
    if (activeSessionId !== undefined && activeSessionId !== '') {
      writeSessionStorage(restoreSessionKey, JSON.stringify({ sessionId: activeSessionId, ts: Date.now() }))
    }
    if (typeof window.location.reload === 'function') {
      window.location.reload()
    } else {
      window.location.assign(window.location.pathname + window.location.search)
    }
  }

  const scheduleElapsedTick = (): void => {
    clearElapsedTimer()
    if (disposed || navigating || transitionStore.getSnapshot().phase !== 'transitioning') return
    elapsedTimer = setTimeout(() => {
      elapsedTimer = undefined
      if (disposed || navigating) return
      const cur = transitionStore.getSnapshot()
      if (cur.phase !== 'transitioning') return
      const elapsedMs = Math.max(0, Date.now() - transitionStartedAt)
      const nextSec = Math.floor(elapsedMs / 1000)
      const nextSlow = cur.slow || elapsedMs >= SLOW_HINT_MS
      if (nextSec !== cur.elapsedSec || nextSlow !== cur.slow) {
        transitionStore.patch({ elapsedSec: nextSec, slow: nextSlow })
      }
      scheduleElapsedTick()
    }, ELAPSED_TICK_MS)
  }

  const scheduleStatusPoll = (delayMs: number): void => {
    clearPollTimer()
    if (disposed || navigating || transitionStore.getSnapshot().phase !== 'transitioning') return
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      void probeWorkspaceStatus()
    }, delayMs)
  }

  const triggerNonHtmlWake = (): void => {
    if (disposed || navigating) return
    const fetchFn = resolveRawFetch()
    if (fetchFn === undefined) return
    void fetchFn.call(window, wakeUrl, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      ...(abort !== undefined ? { signal: abort.signal } : {}),
    }).then((res) => {
      if (!disposed && !navigating && res.status === 401 && res.headers.get('x-dsmatrix-auth-required') === '1') {
        redirectToWebLogin()
      }
    }).catch(() => undefined)
  }

  const beginTransition = (kind: WorkspaceTransitionKind, options?: { resetElapsed?: boolean; pollDelayMs?: number }): void => {
    if (disposed || navigating) return
    clearReadyDismissTimer()
    clearReconnectSlowTimer()
    clearReleaseWatch()
    const cur = transitionStore.getSnapshot()
    const alreadyActive = cur.phase === 'transitioning' && options?.resetElapsed !== true
    if (!alreadyActive) {
      transitionStartedAt = Date.now()
    }
    const nextKind = alreadyActive ? mergeTransitionKind(cur.kind, kind) : kind
    transitionStore.set({
      phase: 'transitioning',
      kind: nextKind,
      elapsedSec: alreadyActive ? cur.elapsedSec : 0,
      slow: alreadyActive ? cur.slow : false,
      reconnectSlow: false,
      errorCode: null,
    })
    scheduleElapsedTick()
    scheduleStatusPoll(options?.pollDelayMs ?? STATUS_POLL_MS)
  }

  const armReleaseChangeWatch = (): void => {
    clearReleaseWatch()
    if (disposed || navigating || releaseChangeSource === undefined) return
    if (releaseChangeSource.getSnapshot() !== undefined) {
      reloadWithSessionRestore()
      return
    }
    unsubReleaseWatch = releaseChangeSource.subscribe(() => {
      if (disposed || navigating) return
      if (releaseChangeSource?.getSnapshot() !== undefined) {
        clearReleaseWatch()
        reloadWithSessionRestore()
      }
    })
    releaseWatchTimer = setTimeout(() => {
      clearReleaseWatch()
    }, RELEASE_WATCH_WINDOW_MS)
  }

  const completeRecovery = (): void => {
    if (disposed || navigating) return
    clearPollTimer()
    clearElapsedTimer()
    clearReconnectSlowTimer()
    wakeTriggered = false
    if (releaseChangeSource?.getSnapshot() !== undefined) {
      reloadWithSessionRestore()
      return
    }
    const cur = transitionStore.getSnapshot()
    transitionStore.set({
      phase: 'ready',
      kind: cur.kind,
      elapsedSec: cur.elapsedSec,
      slow: false,
      reconnectSlow: false,
      errorCode: null,
    })
    armReleaseChangeWatch()
    clearReadyDismissTimer()
    readyDismissTimer = setTimeout(() => {
      readyDismissTimer = undefined
      if (!disposed && transitionStore.getSnapshot().phase === 'ready') {
        transitionStore.set(IDLE_TRANSITION_STATE)
      }
    }, READY_DISMISS_MS)
  }

  const enterReconnecting = (): void => {
    if (disposed || navigating) return
    clearPollTimer()
    clearElapsedTimer()
    wakeTriggered = false
    if (connHandle?.state?.getSnapshot() === 'connected') {
      completeRecovery()
      return
    }
    const cur = transitionStore.getSnapshot()
    transitionStore.set({
      phase: 'reconnecting',
      kind: cur.kind,
      elapsedSec: cur.elapsedSec,
      slow: false,
      reconnectSlow: false,
      errorCode: null,
    })
    if (typeof connHandle?.reconnect === 'function') {
      connHandle.reconnect()
    }
    clearReconnectSlowTimer()
    reconnectSlowTimer = setTimeout(() => {
      reconnectSlowTimer = undefined
      if (!disposed && !navigating && transitionStore.getSnapshot().phase === 'reconnecting') {
        transitionStore.patch({ reconnectSlow: true })
      }
    }, RECONNECT_SLOW_MS)
  }

  const probeWorkspaceStatus = async (): Promise<void> => {
    if (disposed || navigating || statusCheckInFlight) return
    const fetchFn = resolveRawFetch()
    if (fetchFn === undefined) return
    statusCheckInFlight = true
    try {
      let res: Response | undefined
      try {
        res = await fetchFn.call(window, statusUrl, {
          credentials: 'same-origin',
          cache: 'no-store',
          ...(abort !== undefined ? { signal: abort.signal } : {}),
        })
      } catch (_statusFetchErr) {
        // Transient probe failure retries while a transition is active.
      }
      if (disposed || navigating) return
      if (res === undefined) {
        if (transitionStore.getSnapshot().phase === 'transitioning') {
          scheduleStatusPoll(STATUS_POLL_RETRY_MS)
        }
        return
      }
      if (res.status === 401) {
        redirectToWebLogin()
        return
      }
      if (!res.ok) {
        if (transitionStore.getSnapshot().phase === 'transitioning') {
          scheduleStatusPoll(STATUS_POLL_RETRY_MS)
        }
        return
      }
      let rawData: unknown
      try {
        rawData = await res.json()
      } catch (_statusJsonErr) {
        // Malformed JSON from transient proxy failure retries while transitioning.
      }
      if (rawData === null || typeof rawData !== 'object' || disposed || navigating) {
        if (transitionStore.getSnapshot().phase === 'transitioning') {
          scheduleStatusPoll(STATUS_POLL_RETRY_MS)
        }
        return
      }
      const data = rawData as {
        ready?: unknown
        status?: unknown
        workspaceKind?: unknown
        pendingWorkspaceKind?: unknown
        error?: unknown
      }
      const hasError = data.status === 'error' || (typeof data.error === 'string' && data.error !== '')
      if (hasError) {
        clearPollTimer()
        clearElapsedTimer()
        clearReconnectSlowTimer()
        wakeTriggered = false
        const cur = transitionStore.getSnapshot()
        transitionStore.set({
          phase: 'error',
          kind: cur.kind,
          elapsedSec: cur.elapsedSec,
          slow: false,
          reconnectSlow: false,
          errorCode: typeof data.error === 'string' && data.error !== '' ? data.error : 'workspace_start_failed',
        })
        return
      }
      if (data.ready === true && data.status === 'running') {
        const curPhase = transitionStore.getSnapshot().phase
        if (curPhase === 'transitioning') {
          enterReconnecting()
        } else if (curPhase === 'reconnecting' && connHandle?.state?.getSnapshot() === 'connected') {
          completeRecovery()
        }
        return
      }
      const isTransitioning = data.ready !== true && (
        data.pendingWorkspaceKind === 'virtual_desktop'
        || data.pendingWorkspaceKind === 'web'
        || data.status === 'starting'
        || data.status === 'sleeping'
      )
      if (isTransitioning) {
        const nextKind: WorkspaceTransitionKind = data.pendingWorkspaceKind === 'virtual_desktop'
          ? 'escalating_virtual_desktop'
          : data.pendingWorkspaceKind === 'web'
            ? 'switching_web'
            : data.status === 'sleeping'
              ? 'waking'
              : 'starting'
        if (data.status === 'sleeping' && (data.pendingWorkspaceKind === null || data.pendingWorkspaceKind === undefined) && !wakeTriggered) {
          wakeTriggered = true
          triggerNonHtmlWake()
        }
        beginTransition(nextKind)
      }
    } finally {
      statusCheckInFlight = false
    }
  }

  const retryTransition = (): void => {
    if (disposed || navigating) return
    wakeTriggered = true
    const curKind = transitionStore.getSnapshot().kind
    beginTransition(curKind, { resetElapsed: true })
    triggerNonHtmlWake()
    void probeWorkspaceStatus()
  }

  const dismissTransition = (): void => {
    if (disposed) return
    clearAllTimers()
    wakeTriggered = false
    transitionStore.set(IDLE_TRANSITION_STATE)
  }

  ctx.effect(() => {
    const rawFetch: unknown = Reflect.get(window, 'fetch')
    if (!isFetchFn(rawFetch)) return () => {}
    rawFetchRef = rawFetch
    let active = true
    const wrappedFetch: typeof window.fetch = async (input, init) => {
      const response = await rawFetch.call(window, input, init)
      if (!active || navigating || !isSameOriginAppFetch(input)) return response
      if (response.status === 401 && response.headers.get('x-dsmatrix-auth-required') === '1') {
        redirectToWebLogin()
        return response
      }
      if (response.status === 503) {
        const wsStatus = response.headers.get('x-dsmatrix-workspace-status')
        if (wsStatus === 'escalating') {
          beginTransition('escalating_virtual_desktop')
        } else if (wsStatus === 'starting') {
          beginTransition('starting')
        }
      }
      return response
    }
    window.fetch = wrappedFetch
    return () => {
      active = false
      disposed = true
      clearAllTimers()
      abort?.abort()
      if (rawFetchRef === rawFetch) rawFetchRef = undefined
      if (Reflect.get(window, 'fetch') === wrappedFetch) {
        window.fetch = rawFetch
      }
    }
  }, 'dsmatrix-workbench: web-proxy-guards')

  if (typeof ctx.slots?.inject === 'function' && typeof ctx.slots?.register === 'function') {
    ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'dsmatrix.workspace-transition',
      locale: localeNamespace,
      inject: () => ({
        hooks: { workspaceTransition: transitionStore },
        onRetry: retryTransition,
        onReload: reloadWithSessionRestore,
        onDismiss: dismissTransition,
      }),
    }, WorkspaceTransitionBanner)), 'dsmatrix-workbench: workspace-transition-banner')
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessions'], (sessionsCtx) => {
      getActiveMainSessionId = () => {
        const byId = sessionsCtx.sessions?.list?.getSnapshot()?.byId
        if (byId === undefined) return undefined
        for (const row of Object.values(byId)) {
          if ((row.retainedBy?.mainView ?? 0) > 0) return row.id
        }
        return undefined
      }
      return () => {
        getActiveMainSessionId = () => undefined
      }
    })

    ctx.inject(['modules'], (modulesCtx) => {
      releaseChangeSource = modulesCtx.modules?.entries?.releaseChange
      return () => {
        releaseChangeSource = undefined
        clearReleaseWatch()
      }
    })

    ctx.inject(['connection'], (connCtx) => {
      const stateSource = connCtx.connection?.state
      if (stateSource === undefined) return
      connHandle = connCtx.connection
      let connDisposed = false
      let seenConnected = stateSource.getSnapshot() === 'connected'

      const unsubscribe = stateSource.subscribe(() => {
        if (connDisposed || disposed) return
        const nextState = stateSource.getSnapshot()
        if (nextState === 'connected') {
          seenConnected = true
          const curPhase = transitionStore.getSnapshot().phase
          if (curPhase === 'reconnecting') {
            completeRecovery()
          } else if (curPhase === 'transitioning') {
            void probeWorkspaceStatus()
          }
          return
        }
        if (seenConnected && (nextState === 'connecting' || nextState === 'disconnected')) {
          const curPhase = transitionStore.getSnapshot().phase
          if (curPhase === 'idle' || curPhase === 'ready') {
            void probeWorkspaceStatus()
          }
        }
      })

      return () => {
        connDisposed = true
        connHandle = undefined
        unsubscribe()
      }
    })

    const savedSessionId = parseRestoreSessionPayload(readSessionStorage(restoreSessionKey))
    if (savedSessionId !== undefined) {
      removeSessionStorage(restoreSessionKey)
      ctx.inject(['sessions', 'uiWorkspace'], (restoreCtx) => {
        const list = restoreCtx.sessions?.list
        const uiWorkspace = restoreCtx.uiWorkspace
        if (list === undefined || typeof uiWorkspace?.openSession !== 'function') return
        let done = false
        let unsubscribe: (() => void) | undefined
        let timeoutId: ReturnType<typeof setTimeout> | undefined

        const cleanup = (): void => {
          if (done) return
          done = true
          if (timeoutId !== undefined) {
            clearTimeout(timeoutId)
            timeoutId = undefined
          }
          unsubscribe?.()
          unsubscribe = undefined
        }

        const tryRestore = (): void => {
          if (done) return
          const byId = list.getSnapshot()?.byId
          const row = byId?.[savedSessionId]
          if (row === undefined) return
          cleanup()
          if ((row.retainedBy?.mainView ?? 0) === 0) {
            uiWorkspace.openSession?.(savedSessionId)
          }
        }

        tryRestore()
        if (!done && typeof list.subscribe === 'function') {
          unsubscribe = list.subscribe(tryRestore)
          timeoutId = setTimeout(cleanup, RESTORE_SESSION_TIMEOUT_MS)
        }
        return cleanup
      })
    }
  }
}
