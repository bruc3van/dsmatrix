import { createWorkbenchRemoteContribution } from '../shared/remote-contract.ts'
import { createRemoteWorkbenchBridge, createWorkbenchController, getDesktopBridge, type CapabilitiesSubTab, type ExecutionDispatchDraft, type ExecutionSubTab, type SettingsSectionId, type WorkbenchTabId } from './bridge.ts'
import { CloudHandoffButton } from './components/CloudHandoffButton.tsx'
import { EnterpriseStatusFooter } from './components/EnterpriseChrome.tsx'
import { WorkbenchPage } from './components/WorkbenchPage.tsx'
import { createTrackedNavIcon, EnterpriseBrandMark, EnterpriseBrandName } from './icons.tsx'
import { en, zh } from './locales.ts'
import { stageCompanySkillPrompt, type ChatHandoffServices } from './shared/chat-handoff.ts'
import { adoptStyles } from './styles.ts'
import type { ConnectionStatus, CordisClientContext, DesktopBridge, WorkbenchKnowledgeActions, WorkbenchKnowledgeSnapshot } from './types.ts'

const NS = 'dsmatrixWorkbench'
export const WORKBENCH_PANEL_ID = 'dsmatrix-workbench'

export const inject = ['slots', 'locale', 'layout']

const KB_UPLOAD_CHUNK_BYTES = 256 * 1024
const KB_BASE64_SLICE = 8192

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += KB_BASE64_SLICE) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + KB_BASE64_SLICE))
    parts.push(String.fromCharCode.apply(null, Array.from(slice)))
  }
  return btoa(parts.join(''))
}

function panelIdForEpoch(epoch: number): string {
  return epoch === 0 ? WORKBENCH_PANEL_ID : `${WORKBENCH_PANEL_ID}-${epoch}`
}

function isChineseLocale(ctx: CordisClientContext): boolean {
  const snap = ctx.locale.getSnapshot()
  const active = typeof snap.active === 'string'
    ? snap.active
    : typeof snap.current === 'string'
      ? snap.current
      : ''
  const normalized = active.toLowerCase()
  if (normalized.startsWith('zh')) return true
  if (normalized.startsWith('en')) return false
  if (typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')) return true
  if (typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh')) return true
  return true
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

const WORKSPACE_TRANSITION_COOLDOWN_MS = 2_000
const RESTORE_SESSION_TTL_MS = 5 * 60_000
const RESTORE_SESSION_TIMEOUT_MS = 15_000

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

function installWebManagedProxyGuards(ctx: CordisClientContext): void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') return
  if (typeof window.location?.pathname !== 'string') return
  const workspaceId = extractManagedWorkspaceId(window.location.pathname)
  if (workspaceId === undefined) return

  const transitionCooldownKey = `dsmatrix:ws-transition-ts:${workspaceId}`
  const restoreSessionKey = `dsmatrix:restore-session:${workspaceId}`
  let navigating = false
  let rawFetchRef: typeof window.fetch | undefined
  let getActiveMainSessionId: () => string | undefined = () => undefined

  const redirectToWebLogin = (): void => {
    if (navigating) return
    navigating = true
    const returnTo = window.location.pathname + window.location.search
    window.location.assign(`/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`)
  }

  const transitionToWorkspaceWakePage = (): void => {
    if (navigating) return
    const prevRaw = readSessionStorage(transitionCooldownKey)
    const prevTs = prevRaw !== null ? Number(prevRaw) : Number.NaN
    if (Number.isFinite(prevTs) && Date.now() - prevTs < WORKSPACE_TRANSITION_COOLDOWN_MS) {
      return
    }
    navigating = true
    writeSessionStorage(transitionCooldownKey, String(Date.now()))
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
        if (wsStatus === 'escalating' || wsStatus === 'starting') {
          transitionToWorkspaceWakePage()
        }
      }
      return response
    }
    window.fetch = wrappedFetch
    return () => {
      active = false
      if (rawFetchRef === rawFetch) rawFetchRef = undefined
      if (Reflect.get(window, 'fetch') === wrappedFetch) {
        window.fetch = rawFetch
      }
    }
  }, 'dsmatrix-workbench: web-proxy-guards')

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

    ctx.inject(['connection'], (connCtx) => {
      const stateSource = connCtx.connection?.state
      if (stateSource === undefined) return
      let disposed = false
      let seenConnected = stateSource.getSnapshot() === 'connected'
      let statusCheckInFlight = false
      const abort = typeof AbortController === 'function' ? new AbortController() : undefined
      const statusUrl = `/v1/web/workspaces/${encodeURIComponent(workspaceId)}/status`

      const checkWorkspaceStatus = async (): Promise<void> => {
        if (disposed || navigating || statusCheckInFlight) return
        const fallbackFetch: unknown = Reflect.get(window, 'fetch')
        const fetchFn = rawFetchRef ?? (isFetchFn(fallbackFetch) ? fallbackFetch : undefined)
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
            // Ignore transient status probe failures and let connection retry normally.
          }
          if (res === undefined || disposed || navigating) return
          if (res.status === 401) {
            redirectToWebLogin()
            return
          }
          if (!res.ok) return
          let rawData: unknown
          try {
            rawData = await res.json()
          } catch (_statusJsonErr) {
            // Ignore malformed JSON responses from transient proxy failures.
          }
          if (rawData === null || typeof rawData !== 'object' || disposed || navigating) return
          const data = rawData as {
            ready?: unknown
            status?: unknown
            pendingWorkspaceKind?: unknown
          }
          const isTransitioning = data.ready !== true && (
            data.pendingWorkspaceKind === 'virtual_desktop'
            || data.pendingWorkspaceKind === 'web'
            || data.status === 'starting'
            || data.status === 'sleeping'
          )
          if (isTransitioning) {
            transitionToWorkspaceWakePage()
          }
        } finally {
          statusCheckInFlight = false
        }
      }

      const unsubscribe = stateSource.subscribe(() => {
        if (disposed) return
        const nextState = stateSource.getSnapshot()
        if (nextState === 'connected') {
          seenConnected = true
          return
        }
        if (seenConnected && (nextState === 'connecting' || nextState === 'disconnected')) {
          void checkWorkspaceStatus()
        }
      })

      return () => {
        disposed = true
        abort?.abort()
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

export function apply(ctx: CordisClientContext): void {
  const desktopBridge = getDesktopBridge()
  if (desktopBridge !== undefined) {
    mountWorkbenchApp(ctx, desktopBridge)
    return
  }

  installWebManagedProxyGuards(ctx)

  // Non-Electron Web runtime (Linux Web CLI / Centralized Managed Web):
  // mount the Typert client contribution and drive the same workbench UI over
  // `ctx.remote.workbench` (zero direct Electron IPC dependency).
  ctx.inject(['remote'], (remoteCtx) => {
    const remote = remoteCtx.remote
    if (remote === undefined) return
    let disposed = false
    let unmountContribution: (() => Promise<void> | void) | undefined

    const attachWorkbenchService = (): void => {
      if (disposed) return
      remoteCtx.inject(['remote', 'remote:workbench'], (wbCtx) => {
        const remoteWorkbench = wbCtx.remote?.workbench
        if (remoteWorkbench === undefined) return
        mountWorkbenchApp(wbCtx, createRemoteWorkbenchBridge(remoteWorkbench))
      })
    }

    if (typeof remote.$mount === 'function') {
      void Promise.resolve(remote.$mount(createWorkbenchRemoteContribution())).then((cleanup) => {
        if (disposed) {
          void cleanup?.()
          return
        }
        unmountContribution = cleanup
        attachWorkbenchService()
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/not found|no host|unavailable|unsupported/iu.test(msg)) {
          console.warn('[dsmatrix-workbench] failed to mount remote workbench contribution:', err)
        }
      })
    } else if (remote.workbench !== undefined) {
      attachWorkbenchService()
    }

    return () => {
      disposed = true
      void unmountContribution?.()
    }
  })
}

function mountWorkbenchApp(ctx: CordisClientContext, bridge: DesktopBridge): void {
  ctx.effect(() => adoptStyles(), 'dsmatrix-workbench: styles')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsmatrix-workbench: dictionaries')
  const t = ctx.locale.bind(NS)

  const controller = createWorkbenchController(bridge)
  ctx.effect(() => () => { controller.dispose() }, 'dsmatrix-workbench: controller')
  void controller.init()

  // Unified sidebar entry + main page for both Personal ("桌面设置") and Enterprise ("企业工作台").
  let disposeSidebarPanel: (() => void) | undefined
  let disposeEnterpriseFooter: (() => void) | undefined
  let disposeBranding: (() => void) | undefined
  let currentSidebarKey = ''
  let currentHasFooter = false
  let currentHasBranding = false
  let lastNotifiedHasSidebar: boolean | undefined
  let pinEpoch = 0
  let currentPanelId = WORKBENCH_PANEL_ID
  let navMountCount = 0
  let pinSyncTimer: ReturnType<typeof setTimeout> | undefined

  const clearPinTimer = (): void => {
    if (pinSyncTimer !== undefined) {
      clearTimeout(pinSyncTimer)
      pinSyncTimer = undefined
    }
  }

  const onNavPresenceChange = (inNav: boolean): void => {
    if (inNav) {
      navMountCount += 1
      clearPinTimer()
      controller.setSidebarPinned(true)
      return
    }
    navMountCount = Math.max(0, navMountCount - 1)
    clearPinTimer()
    pinSyncTimer = setTimeout(() => {
      pinSyncTimer = undefined
      if (navMountCount === 0 && (typeof document === 'undefined' || document.querySelector('nav') !== null)) {
        controller.setSidebarPinned(false)
      }
    }, 60)
  }

  const applyKnowledgeSnapshot = (snap: WorkbenchKnowledgeSnapshot): void => {
    controller.store.patch({
      knowledgeAvailable: true,
      knowledgeSyncing: snap.syncing,
      knowledgeAuthError: snap.authError ?? null,
      knowledgeSpaces: Array.isArray(snap.spaces) ? snap.spaces : [],
      knowledgeCreationPolicy: snap.creationPolicy ?? null,
    })
  }

  let liveKnowledgeActions: WorkbenchKnowledgeActions | undefined
  let refreshKnowledgeSnapshot: (() => Promise<void>) | undefined
  let liveChatServices: ChatHandoffServices | undefined
  let lastKnowledgeMode: string | undefined
  let lastKnowledgeRevision: number | undefined

  const knownKbErrorMap: Readonly<Record<string, string>> = {
    kb_slug_exists: 'wb.kb.err.slugExists',
    kb_creator_space_limit: 'wb.kb.err.creatorSpaceLimit',
    kb_space_limit_reached: 'wb.kb.err.spaceLimitReached',
    kb_cross_dept_forbidden: 'wb.kb.err.crossDeptForbidden',
    kb_manage_delegation_forbidden: 'wb.kb.err.manageDelegationForbidden',
    kb_project_space_only: 'wb.kb.err.projectSpaceOnly',
    kb_project_space_user_only: 'wb.kb.err.projectSpaceUserOnly',
    kb_client_project_space_only: 'wb.kb.err.clientProjectSpaceOnly',
    kb_space_in_use: 'wb.kb.err.spaceInUse',
    kb_space_archived: 'wb.kb.err.spaceArchived',
    kb_space_not_found: 'wb.kb.err.spaceNotFound',
    kb_forbidden: 'wb.kb.err.forbidden',
    invalid_kb_slug: 'wb.kb.err.invalidSlug',
    invalid_kb_name: 'wb.kb.err.invalidName',
    invalid_kb_description: 'wb.kb.err.invalidDescription',
    invalid_kb_permission: 'wb.kb.err.invalidPermission',
    invalid_kb_update: 'wb.kb.err.invalidUpdate',
    invalid_kb_member: 'wb.kb.err.invalidMember',
    user_not_found: 'wb.kb.err.userNotFound',
    read_only: 'wb.kb.err.readOnly',
    kb_run_read_only: 'wb.kb.err.runReadOnly',
    kb_version_conflict: 'wb.kb.err.versionConflict',
  }

  const extractRemoteErrorCode = (error: { message?: string; code?: string } | undefined): string | undefined => {
    const code = error?.code?.trim() ?? ''
    if (code !== '' && code in knownKbErrorMap) return code
    const msg = error?.message?.trim() ?? ''
    if (msg !== '' && msg in knownKbErrorMap) return msg
    return code !== '' ? code : undefined
  }

  const formatRemoteError = (error: { message?: string; code?: string } | undefined): string => {
    const code = error?.code ?? ''
    const message = error?.message ?? ''
    const mappedKey = knownKbErrorMap[code] ?? knownKbErrorMap[message.trim()]
    if (mappedKey !== undefined) return t(mappedKey)
    if (
      code === 'gateway/carrier-lost'
      || (code === 'gateway/internal' && /failed to fetch|no longer mounted|client api:/i.test(message))
      || /failed to fetch/i.test(message)
    ) {
      return t('wb.kb.connectionError')
    }
    if (code === 'unauthorized' || /\b401\b|knowledge credential missing|unauthorized/i.test(message)) {
      return t('wb.kb.authError')
    }
    if (code !== '' && message !== '' && !message.includes(code)) {
      return `${code}: ${message}`
    }
    return message || code || 'Request failed'
  }

  const knowledgeError = (error: unknown): string => {
    if (error instanceof Error) {
      const rawCode = (error as { code?: unknown }).code
      const code = typeof rawCode === 'string' ? rawCode : undefined
      return formatRemoteError({ ...(code !== undefined ? { code } : {}), message: error.message })
    }
    if (error !== null && typeof error === 'object') {
      const e = error as { code?: unknown; message?: unknown }
      return formatRemoteError({
        ...(typeof e.code === 'string' ? { code: e.code } : {}),
        ...(typeof e.message === 'string' ? { message: e.message } : {}),
      })
    }
    return formatRemoteError({ message: String(error) })
  }

  const knowledgeActionsFacade: WorkbenchKnowledgeActions = {
    async syncNow() {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.syncNow() } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async setSubscription(spaceId, subscribed) {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.setSubscription(spaceId, subscribed) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listSpaceDocuments(spaceId) {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.listSpaceDocuments(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listSpaceTree(spaceId) {
      if (liveKnowledgeActions?.listSpaceTree === undefined) {
        if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
        try {
          const docsRes = await liveKnowledgeActions.listSpaceDocuments(spaceId)
          if (!docsRes.ok) return docsRes
          const space = controller.store.getSnapshot().knowledgeSpaces.find(s => s.id === spaceId)
          return { ok: true, documents: docsRes.documents ?? [], folders: space?.folders ?? [] }
        } catch (error) { return { ok: false, error: knowledgeError(error) } }
      }
      try { return await liveKnowledgeActions.listSpaceTree(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async previewDocument(spaceId, relPath) {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.previewDocument(spaceId, relPath) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async downloadDocument(spaceId, relPath) {
      if (liveKnowledgeActions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.downloadDocument(spaceId, relPath) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async uploadFile(spaceId, relPath, file) {
      if (liveKnowledgeActions?.uploadFile === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.uploadFile(spaceId, relPath, file) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async deleteDocument(spaceId, docId, expected) {
      if (liveKnowledgeActions?.deleteDocument === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.deleteDocument(spaceId, docId, expected) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected) {
      if (liveKnowledgeActions?.moveDocument === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async createFolder(spaceId, path) {
      if (liveKnowledgeActions?.createFolder === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.createFolder(spaceId, path) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId) {
      if (liveKnowledgeActions?.renameFolder === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async deleteFolder(spaceId, path, recursive) {
      if (liveKnowledgeActions?.deleteFolder === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.deleteFolder(spaceId, path, recursive) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listSpaceMembers(spaceId) {
      if (liveKnowledgeActions?.listSpaceMembers === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.listSpaceMembers(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listFolderPermissions(spaceId) {
      if (liveKnowledgeActions?.listFolderPermissions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.listFolderPermissions(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async setFolderSharers(spaceId, pathPrefix, userIds) {
      if (liveKnowledgeActions?.setFolderSharers === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.setFolderSharers(spaceId, pathPrefix, userIds) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async listSubmissions(spaceId) {
      if (liveKnowledgeActions?.listSubmissions === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.listSubmissions(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async reviewSubmission(submissionId, decision, reviewNote) {
      if (liveKnowledgeActions?.reviewSubmission === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.reviewSubmission(submissionId, decision, reviewNote) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async previewSubmission(submissionId) {
      if (liveKnowledgeActions?.previewSubmission === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.previewSubmission(submissionId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async downloadSubmission(submissionId) {
      if (liveKnowledgeActions?.downloadSubmission === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.downloadSubmission(submissionId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async withdrawSubmission(submissionId) {
      if (liveKnowledgeActions?.withdrawSubmission === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.withdrawSubmission(submissionId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async getOrgPicker() {
      if (liveKnowledgeActions?.getOrgPicker === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.getOrgPicker() } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async createSpace(payload) {
      if (liveKnowledgeActions?.createSpace === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.createSpace(payload) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async updateSpace(spaceId, patch) {
      if (liveKnowledgeActions?.updateSpace === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.updateSpace(spaceId, patch) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async archiveSpace(spaceId) {
      if (liveKnowledgeActions?.archiveSpace === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.archiveSpace(spaceId) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
    async updateSpaceMembers(spaceId, members) {
      if (liveKnowledgeActions?.updateSpaceMembers === undefined) return { ok: false, error: 'Knowledge service unavailable' }
      try { return await liveKnowledgeActions.updateSpaceMembers(spaceId, members) } catch (error) { return { ok: false, error: knowledgeError(error) } }
    },
  }

  ctx.inject(['remote', 'remote:knowledge'], (kbCtx) => {
    const remoteKnowledge = kbCtx.remote?.knowledge
    if (remoteKnowledge === undefined) return
    let stopped = false
    let streamDispose: (() => Promise<void> | void) | undefined

    liveKnowledgeActions = {
      async syncNow() {
        const res = await remoteKnowledge.syncNow()
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        applyKnowledgeSnapshot(res.value)
        if (typeof res.value.authError === 'string' && res.value.authError !== '') {
          return { ok: false, error: t('wb.kb.authError') }
        }
        return { ok: true }
      },
      async setSubscription(spaceId, subscribed) {
        const res = await remoteKnowledge.setSubscription(spaceId, subscribed)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        applyKnowledgeSnapshot(res.value)
        return { ok: true }
      },
      async listSpaceDocuments(spaceId) {
        const res = await remoteKnowledge.listSpaceDocuments(spaceId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, documents: res.value }
      },
      async listSpaceTree(spaceId) {
        if (typeof remoteKnowledge.listSpaceTree === 'function') {
          const res = await remoteKnowledge.listSpaceTree(spaceId)
          if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
          return { ok: true, documents: res.value.documents, folders: res.value.folders }
        }
        const docsRes = await remoteKnowledge.listSpaceDocuments(spaceId)
        if (!docsRes.ok) return { ok: false, error: formatRemoteError(docsRes.error) }
        const space = controller.store.getSnapshot().knowledgeSpaces.find(s => s.id === spaceId)
        return { ok: true, documents: docsRes.value, folders: space?.folders ?? [] }
      },
      async previewDocument(spaceId, relPath) {
        const res = await remoteKnowledge.previewDocument(spaceId, relPath)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, preview: res.value }
      },
      async downloadDocument(spaceId, relPath) {
        const res = await remoteKnowledge.downloadDocument(spaceId, relPath)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, file: res.value }
      },
      async uploadFile(spaceId, relPath, file) {
        if (
          typeof remoteKnowledge.beginUpload !== 'function'
          || typeof remoteKnowledge.appendUploadChunk !== 'function'
          || typeof remoteKnowledge.finishUpload !== 'function'
        ) {
          return { ok: false, error: 'Upload not supported by knowledge plugin' }
        }
        const started = await remoteKnowledge.beginUpload(spaceId, relPath, file.name, undefined, file.size)
        if (!started.ok) return { ok: false, error: formatRemoteError(started.error) }
        const uploadId = started.value.uploadId
        try {
          for (let offset = 0; offset < file.size; offset += KB_UPLOAD_CHUNK_BYTES) {
            const end = Math.min(file.size, offset + KB_UPLOAD_CHUNK_BYTES)
            const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer())
            const appended = await remoteKnowledge.appendUploadChunk(uploadId, bytesToBase64(chunk))
            if (!appended.ok) {
              await remoteKnowledge.abortUpload?.(uploadId)
              return { ok: false, error: formatRemoteError(appended.error) }
            }
          }
          const finished = await remoteKnowledge.finishUpload(uploadId)
          if (!finished.ok) return { ok: false, error: formatRemoteError(finished.error) }
          return { ok: true }
        } catch (error) {
          await remoteKnowledge.abortUpload?.(uploadId)
          return { ok: false, error: knowledgeError(error) }
        }
      },
      async deleteDocument(spaceId, docId, expected) {
        if (typeof remoteKnowledge.deleteDocument !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.deleteDocument(spaceId, docId, expected)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error), errorCode: extractRemoteErrorCode(res.error) }
        return { ok: true }
      },
      async moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected) {
        if (typeof remoteKnowledge.moveDocument !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error), errorCode: extractRemoteErrorCode(res.error) }
        return { ok: true }
      },
      async createFolder(spaceId, path) {
        if (typeof remoteKnowledge.createFolder !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.createFolder(spaceId, path)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, path: res.value.path }
      },
      async renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId) {
        if (typeof remoteKnowledge.renameFolder !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true }
      },
      async deleteFolder(spaceId, path, recursive) {
        if (typeof remoteKnowledge.deleteFolder !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.deleteFolder(spaceId, path, recursive)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true }
      },
      async listSpaceMembers(spaceId) {
        if (typeof remoteKnowledge.listSpaceMembers !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.listSpaceMembers(spaceId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, members: res.value }
      },
      async listFolderPermissions(spaceId) {
        if (typeof remoteKnowledge.listFolderPermissions !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.listFolderPermissions(spaceId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, permissions: res.value }
      },
      async setFolderSharers(spaceId, pathPrefix, userIds) {
        if (typeof remoteKnowledge.setFolderSharers !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.setFolderSharers(spaceId, pathPrefix, userIds)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true }
      },
      async listSubmissions(spaceId) {
        if (typeof remoteKnowledge.listSubmissions !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.listSubmissions(spaceId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, submissions: res.value }
      },
      async reviewSubmission(submissionId, decision, reviewNote) {
        if (typeof remoteKnowledge.reviewSubmission !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.reviewSubmission(submissionId, decision, reviewNote)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true }
      },
      async previewSubmission(submissionId) {
        if (typeof remoteKnowledge.previewSubmission !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.previewSubmission(submissionId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, preview: res.value }
      },
      async downloadSubmission(submissionId) {
        if (typeof remoteKnowledge.downloadSubmission !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.downloadSubmission(submissionId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, file: res.value }
      },
      async withdrawSubmission(submissionId) {
        if (typeof remoteKnowledge.withdrawSubmission !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.withdrawSubmission(submissionId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true }
      },
      async getOrgPicker() {
        if (typeof remoteKnowledge.getOrgPicker !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.getOrgPicker()
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, data: res.value }
      },
      async createSpace(payload) {
        if (typeof remoteKnowledge.createSpace !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.createSpace(payload)
        if (!res.ok) {
          return {
            ok: false,
            error: formatRemoteError(res.error),
            ...(typeof res.error?.code === 'string' ? { errorCode: res.error.code } : {}),
          }
        }
        applyKnowledgeSnapshot(res.value.snapshot)
        return { ok: true, space: res.value.space }
      },
      async updateSpace(spaceId, patch) {
        if (typeof remoteKnowledge.updateSpace !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.updateSpace(spaceId, patch)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        applyKnowledgeSnapshot(res.value.snapshot)
        return { ok: true, space: res.value.space }
      },
      async archiveSpace(spaceId) {
        if (typeof remoteKnowledge.archiveSpace !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.archiveSpace(spaceId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        applyKnowledgeSnapshot(res.value.snapshot)
        return { ok: true }
      },
      async updateSpaceMembers(spaceId, members) {
        if (typeof remoteKnowledge.updateSpaceMembers !== 'function') return { ok: false, error: 'Unsupported' }
        const res = await remoteKnowledge.updateSpaceMembers(spaceId, members)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, members: res.value }
      },
    }

    controller.store.patch({ knowledgeAvailable: true })

    refreshKnowledgeSnapshot = async () => {
      try {
        const snap = await remoteKnowledge.getSnapshot()
        if (stopped) return
        if (snap.ok) applyKnowledgeSnapshot(snap.value)
      } catch {
        // Leave existing state untouched on transient snapshot errors.
      }
    }

    const providerKey = Symbol.for('dsmatrix.knowledgeSnapshotProvider')
    interface SharedSnapshotProvider {
      getSnapshot(): WorkbenchKnowledgeSnapshot
      subscribe(listener: () => void): () => void
    }
    let unsubShared: (() => void) | undefined
    const attachSharedProvider = (): boolean => {
      const candidate = (globalThis as Record<PropertyKey, unknown>)[providerKey] as SharedSnapshotProvider | undefined
      if (candidate === undefined || typeof candidate.getSnapshot !== 'function' || typeof candidate.subscribe !== 'function') {
        return false
      }
      if (streamDispose !== undefined) {
        void streamDispose()
        streamDispose = undefined
      }
      unsubShared?.()
      applyKnowledgeSnapshot(candidate.getSnapshot())
      unsubShared = candidate.subscribe(() => {
        if (!stopped) applyKnowledgeSnapshot(candidate.getSnapshot())
      })
      return true
    }

    const onProviderReady = (): void => {
      if (!stopped) attachSharedProvider()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('dsmatrix:knowledge-snapshot-ready', onProviderReady)
    }

    if (!attachSharedProvider()) {
      void (async () => {
        if (stopped) return
        if (typeof kbCtx.remote?.$stream !== 'function') {
          await refreshKnowledgeSnapshot?.()
          return
        }
        const stream = kbCtx.remote.$stream({
          name: 'workbench-knowledge-watch',
          open: (signal) => remoteKnowledge.watch(signal),
          ended: () => {
            const err = new Error('knowledge stream ended') as Error & { code: string }
            err.code = 'gateway/carrier-lost'
            return err
          },
        })
        if (stopped || unsubShared !== undefined) {
          void stream.dispose()
          return
        }
        streamDispose = () => stream.dispose()
        try {
          for await (const item of stream) {
            if (stopped || unsubShared !== undefined) break
            item.accept()
            applyKnowledgeSnapshot(item.value)
          }
        } catch {
          // Stream terminated during unload or reconnect.
        }
      })()
    }

    return () => {
      stopped = true
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('dsmatrix:knowledge-snapshot-ready', onProviderReady)
      }
      unsubShared?.()
      unsubShared = undefined
      liveKnowledgeActions = undefined
      refreshKnowledgeSnapshot = undefined
      void streamDispose?.()
      controller.store.patch({
        knowledgeAvailable: false,
        knowledgeSyncing: false,
        knowledgeAuthError: null,
        knowledgeSpaces: [],
        knowledgeCreationPolicy: null,
      })
    }
  })

  ctx.inject(['sessions', 'workspaces', 'uiWorkspace', 'conversation'], (chatCtx) => {
    liveChatServices = {
      sessions: chatCtx.sessions,
      workspaces: chatCtx.workspaces,
      uiWorkspace: chatCtx.uiWorkspace,
      conversation: chatCtx.conversation,
    }
    const disposeHandoff = ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
      name: 'conversation.input.left',
      id: 'dsmatrix.cloud-handoff',
      order: 60,
      locale: NS,
      inject: (sessionId?: string) => {
        // Upstream conversation.input.left provides standard `useInput` and `inputActions` props directly.
        // Fall back to `conversation.input.for(scope)` defensively only when available and retained.
        let inputShell: ReturnType<NonNullable<NonNullable<NonNullable<typeof chatCtx.conversation>['input']>['for']>> | undefined
        const scope = sessionId !== undefined ? chatCtx.sessions?.scope?.(sessionId) : undefined
        if (scope !== undefined) {
          try {
            inputShell = chatCtx.conversation?.input?.for?.(scope)
          } catch (_unretainedScope) {
            // Unretained session scopes throw in InputHub.for; standard slot props still supply useInput/inputActions.
          }
        }
        return {
          hooks: {
            workbench: controller.store,
            ...(inputShell?.state !== undefined ? { input: inputShell.state } : {}),
          },
          ...(inputShell !== undefined
            ? {
                setDraft: (value: string) => { inputShell?.setDraft(value) },
                removeAttachment: (id: unknown) => { inputShell?.removeAttachment?.(id) },
              }
            : {}),
          bridge,
          onOpenRun: (runId: string) => {
            controller.focusExecutionRun(runId)
            ctx.layout.selectPanel(currentPanelId)
          },
        }
      },
    }, CloudHandoffButton))
    return () => {
      disposeHandoff()
      liveChatServices = undefined
    }
  })

  const openWorkbench = (tab?: WorkbenchTabId): void => {
    const targetTab = tab ?? controller.store.getSnapshot().activeTab
    if (tab !== undefined) {
      controller.setActiveTab(tab)
    } else if (targetTab === 'quotas' || targetTab === 'overview') {
      void controller.loadQuotas()
    } else if (targetTab === 'capabilities' || targetTab === 'plugins') {
      void controller.loadPlugins()
    }
    if (targetTab === 'knowledge' && refreshKnowledgeSnapshot !== undefined) {
      void refreshKnowledgeSnapshot()
    }
    ctx.layout.selectPanel(currentPanelId)
  }

  const onRepinToSidebar = (): void => {
    const status = controller.store.getSnapshot().status
    if (status !== null) {
      mountSidebarPanel(status, { bumpEpoch: true, keepSelected: true })
    }
  }

  const workbenchInject = () => ({
    hooks: { workbench: controller.store },
    isChinese: () => isChineseLocale(ctx),
    onSelectTab: (tab: WorkbenchTabId) => { controller.setActiveTab(tab) },
    onSelectSettingsSection: (section: SettingsSectionId) => { controller.setSettingsSection(section) },
    onSelectCapabilitiesSubTab: (subTab: CapabilitiesSubTab) => { controller.setCapabilitiesSubTab(subTab) },
    onSelectExecutionSubTab: (subTab: ExecutionSubTab) => { controller.setExecutionSubTab(subTab) },
    onOpenExecutionDispatch: (draft: ExecutionDispatchDraft) => { controller.openExecutionDispatch(draft) },
    onClearExecutionDispatchDraft: () => { controller.clearExecutionDispatchDraft() },
    onClearQuotaHighlight: (epoch?: number) => { controller.clearQuotaHighlight(epoch) },
    onFocusRun: (runId: string) => { controller.focusExecutionRun(runId) },
    onClearFocusedRun: (runId?: string) => { controller.clearFocusedRun(runId) },
    onRefreshStatus: async () => { await controller.refreshStatus() },
    onRepinToSidebar,
    onLoadSkills: async () => { await Promise.all([controller.loadSkills(), controller.loadSkillSubmissions()]) },
    onLoadMcps: () => controller.loadMcps(),
    onLoadPlugins: () => controller.loadPlugins(),
    onLoadQuotas: () => controller.loadQuotas(),
    onLoadAccount: () => controller.loadAccount(),
    onLoadSessions: () => controller.loadSessionsCatalog(),
    onRevokeDevice: async (id: string) => {
      if (typeof bridge.connection.revokeEnterpriseDevice !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await bridge.connection.revokeEnterpriseDevice(id)
      if (res.ok && res.account !== undefined) {
        controller.store.patch({ account: res.account })
      } else if (res.ok) {
        await controller.loadAccount()
      }
      return res
    },
    onChangePassword: async (payload: { currentPassword: string; newPassword: string }) => {
      if (typeof bridge.connection.changeEnterprisePassword !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await bridge.connection.changeEnterprisePassword(payload)
      if (res.ok) await controller.loadAccount()
      return res
    },
    ...(bridge.platform !== 'web' || typeof bridge.connection.submitEnterpriseSkill === 'function'
      ? {
          onSubmitSkill: async (payload: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }) => {
            if (typeof bridge.connection.submitEnterpriseSkill !== 'function') return { ok: false, error: 'Unsupported' }
            const res = await bridge.connection.submitEnterpriseSkill(payload)
            if (res.ok && res.submissions !== undefined) {
              controller.store.patch({ skillSubmissions: res.submissions, skillSubmissionsLoaded: true })
            }
            return res
          },
        }
      : {}),
    ...(bridge.platform !== 'web' || typeof bridge.connection.withdrawEnterpriseSkillSubmission === 'function'
      ? {
          onWithdrawSkillSubmission: async (id: string) => {
            if (typeof bridge.connection.withdrawEnterpriseSkillSubmission !== 'function') return { ok: false, error: 'Unsupported' }
            const res = await bridge.connection.withdrawEnterpriseSkillSubmission(id)
            if (res.ok && res.submissions !== undefined) {
              controller.store.patch({ skillSubmissions: res.submissions, skillSubmissionsLoaded: true })
            }
            return res
          },
        }
      : {}),
    onOpenSkillChat: () => stageCompanySkillPrompt(liveChatServices, t('wb.skills.chatPrompt')),
    onToggleSkill: async (skill: { id: string }, installed: boolean) => {
      const res = await bridge.connection.setEnterpriseSkill({ id: skill.id, installed })
      if (res.saved && res.skills !== undefined) {
        controller.store.patch({ skills: res.skills })
      }
      return res
    },
    onToggleMcp: async (mcp: { id: string }, installed: boolean) => {
      const res = await bridge.connection.setEnterpriseMcp({ id: mcp.id, installed })
      if (res.saved && res.mcps !== undefined) {
        controller.store.patch({ mcps: res.mcps })
      }
      return res
    },
    ...(bridge.platform !== 'web' || typeof bridge.connection.installEnterprisePlugin === 'function'
      ? {
          onInstallPlugin: async (plugin: { name: string }) => {
            if (typeof bridge.connection.installEnterprisePlugin !== 'function') return { installed: false, error: 'Unsupported' }
            const res = await bridge.connection.installEnterprisePlugin({ name: plugin.name })
            if (res.plugins !== undefined) controller.applyPluginsSnapshot(res.plugins)
            await controller.refreshStatus()
            return res
          },
          onRemovePlugin: async (plugin: { name: string }) => {
            if (typeof bridge.connection.removeEnterprisePlugin !== 'function') return { removed: false, error: 'Unsupported' }
            const res = await bridge.connection.removeEnterprisePlugin({ name: plugin.name })
            if (res.plugins !== undefined) controller.applyPluginsSnapshot(res.plugins)
            await controller.refreshStatus()
            return res
          },
          onInstallAllPlugins: async () => {
            if (typeof bridge.connection.installAllEnterprisePlugins !== 'function') {
              return { ok: false, attempted: 0, succeeded: 0, failed: 0, errors: ['Unsupported'] }
            }
            const res = await bridge.connection.installAllEnterprisePlugins()
            if (res.plugins !== undefined) controller.applyPluginsSnapshot(res.plugins)
            await controller.refreshStatus()
            return res
          },
        }
      : {}),
    onEnterpriseAction: (action: 'sync' | 'diagnostics' | 'use-personal' | 'sign-out') => bridge.connection.enterpriseAction(action),
    knowledgeActions: knowledgeActionsFacade,
    bridge,
  })

  const clearSidebarPanel = (): void => {
    clearPinTimer()
    disposeSidebarPanel?.()
    disposeSidebarPanel = undefined
    currentSidebarKey = ''
  }

  const clearEnterpriseFooter = (): void => {
    disposeEnterpriseFooter?.()
    disposeEnterpriseFooter = undefined
    currentHasFooter = false
  }

  const clearBranding = (): void => {
    disposeBranding?.()
    disposeBranding = undefined
    currentHasBranding = false
  }

  function mountSidebarPanel(status: ConnectionStatus, options: { bumpEpoch?: boolean; keepSelected?: boolean } = {}): void {
    const ent = status.enterprise
    const isEnterprise = ent !== undefined && ent.mode !== 'personal'
    const navTitle = ent?.branding?.workbenchTitle ?? ''
    const sidebarKey = isEnterprise ? `ent:${navTitle}` : 'personal'
    const prevDispose = disposeSidebarPanel
    const prevPanelId = currentPanelId
    const wasSelected = options.keepSelected === true || ctx.layout.panelInfo.getSnapshot().activePanel === prevPanelId

    if (options.bumpEpoch === true) {
      pinEpoch += 1
    }
    const nextPanelId = panelIdForEpoch(pinEpoch)
    currentPanelId = nextPanelId
    currentSidebarKey = sidebarKey

    const NavIcon = createTrackedNavIcon(isEnterprise ? 'enterprise' : 'personal', onNavPresenceChange)
    const disposeMain = ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: nextPanelId,
      locale: NS,
      inject: workbenchInject,
    }, WorkbenchPage))
    const disposeNav = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: nextPanelId,
      order: 15,
      label: () => isEnterprise
        ? (navTitle !== '' ? navTitle : t('nav.enterprise'))
        : t('nav.settings'),
    }, NavIcon))

    disposeSidebarPanel = () => {
      disposeNav()
      disposeMain()
    }
    if (wasSelected) {
      ctx.layout.selectPanel(nextPanelId)
    }
    prevDispose?.()
    if (options.bumpEpoch === true) {
      clearPinTimer()
      controller.setSidebarPinned(true)
    }
  }

  const syncSlotsFromStatus = (status: ConnectionStatus | null): void => {
    const ent = status?.enterprise
    const isEnterprise = ent !== undefined && ent.mode !== 'personal'
    const currentMode = ent?.mode
    const currentRevision = ent?.revision
    if (
      currentMode === 'server'
      && (lastKnowledgeMode !== 'server' || lastKnowledgeRevision !== currentRevision)
      && refreshKnowledgeSnapshot !== undefined
    ) {
      void refreshKnowledgeSnapshot()
    }
    lastKnowledgeMode = currentMode
    lastKnowledgeRevision = currentRevision
    const navTitle = ent?.branding?.workbenchTitle ?? ''
    const sidebarKey = status === null ? 'loading' : isEnterprise ? `ent:${navTitle}` : 'personal'

    if (status !== null && currentSidebarKey !== sidebarKey) {
      mountSidebarPanel(status)
    }

    const wantsFooter = status !== null
    if (!wantsFooter && currentHasFooter) {
      clearEnterpriseFooter()
    } else if (wantsFooter && !currentHasFooter) {
      currentHasFooter = true
      disposeEnterpriseFooter = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsmatrix.status-toast',
        locale: NS,
        inject: () => ({
          hooks: { workbench: controller.store },
          isChinese: () => isChineseLocale(ctx),
          onOpenWorkbench: (tab?: WorkbenchTabId) => { openWorkbench(tab ?? 'overview') },
          onDismissRemovedPlugins: () => {
            void bridge.connection.dismissRemovedPlugins?.().then(() => controller.refreshStatus())
          },
        }),
      }, EnterpriseStatusFooter))
    }

    if (!currentHasBranding) {
      currentHasBranding = true
      const brandInject = () => ({ hooks: { workbench: controller.store } })
      const disposeMark = ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({
        name: 'sidebar.brand.mark',
        priority: -5,
        inject: brandInject,
      }, EnterpriseBrandMark))
      const disposeName = ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
        name: 'sidebar.brand.name',
        priority: -5,
        inject: brandInject,
      }, EnterpriseBrandName))
      disposeBranding = () => {
        disposeName()
        disposeMark()
      }
    }

    const hasSidebar = status !== null
    if (lastNotifiedHasSidebar !== hasSidebar) {
      lastNotifiedHasSidebar = hasSidebar
      bridge.workbench?.notifyMounted({ mounted: true, hasSidebar })
    }
  }

  ctx.effect(() => {
    syncSlotsFromStatus(controller.store.getSnapshot().status)
    const unsubscribe = controller.store.subscribe(() => {
      syncSlotsFromStatus(controller.store.getSnapshot().status)
    })
    return () => {
      unsubscribe()
      clearBranding()
      clearEnterpriseFooter()
      clearSidebarPanel()
      lastNotifiedHasSidebar = undefined
      bridge.workbench?.notifyMounted({ mounted: false, hasSidebar: false })
    }
  }, 'dsmatrix-workbench: dynamic slots')

  if (bridge.workbench?.onNavigate !== undefined) {
    ctx.effect(() => bridge.workbench?.onNavigate((payload) => {
      if ((payload.target === 'workbench' || payload.target === 'settings') && currentSidebarKey !== '' && currentSidebarKey !== 'loading') {
        openWorkbench(payload.tab)
      }
    }), 'dsmatrix-workbench: main navigation listener')
  }
}
