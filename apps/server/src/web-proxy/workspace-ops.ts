import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { sendHtml, sendJson } from '../http.ts'
import { messagePage } from '../pages.ts'
import { type User } from '../store.ts'
import { resolveWorkspaceTierSpec, type WebWorkspaceRow } from '../web-workspace-store.ts'
import {
  acceptsHtml,
  deriveWorkspaceStateKey,
  deriveWorkspaceTicketSecret,
  hasUnsafeStrippedPath,
  requestLang,
  signWorkspaceTicket,
  WAKE_ERROR_TTL_MS,
  WORKSPACE_ID_RE,
  type ActiveTunnel,
  type WebProxyDeps,
} from './tickets.ts'

export function createWebProxyWorkspaceOps(deps: WebProxyDeps) {
  const { config, store, auth, workspaceStore, orchestrator } = deps
  const ticketTtlMs = config.webTicketTtlSeconds * 1000
  const getPublicUrl = (): URL => new URL(config.publicUrl)
  const inFlightWake = new Map<string, Promise<WebWorkspaceRow | undefined>>()
  const lastWakeErrors = new Map<string, { code: string; at: number }>()
  const workspaceOpChain = new Map<string, Promise<unknown>>()
  const activeOpCountByWorkspace = new Map<string, number>()
  const activeTunnels = new Set<ActiveTunnel>()
  const appBusinessActivity = new Map<string, number>()
  const WS_SESSION_TOUCH_THROTTLE_MS = 30_000
  const sessionSweepMs = Math.max(200, deps.sessionSweepIntervalMs ?? 30_000)
  let sessionSweepRunning = false

  function getLastWakeError(workspaceId: string): string | undefined {
    const entry = lastWakeErrors.get(workspaceId)
    if (entry === undefined) return undefined
    if (Date.now() - entry.at > WAKE_ERROR_TTL_MS) {
      lastWakeErrors.delete(workspaceId)
      return undefined
    }
    return entry.code
  }

  async function sweepExpiredAppSessions(): Promise<void> {
    if (sessionSweepRunning) return
    const webSessionIds = new Set<string>()
    const vncTunnels: ActiveTunnel[] = []
    for (const tunnel of activeTunnels) {
      if (tunnel.kind === 'vnc') {
        vncTunnels.push(tunnel)
        if (tunnel.authKind === 'web' && tunnel.sessionId !== '') webSessionIds.add(tunnel.sessionId)
      } else if (tunnel.sessionId !== '') {
        webSessionIds.add(tunnel.sessionId)
      }
    }
    if (webSessionIds.size === 0 && vncTunnels.length === 0) return
    sessionSweepRunning = true
    try {
      for (const sid of webSessionIds) {
        const status = await auth.checkWebSessionActive(sid).catch(() => 'ok' as const)
        if (status !== 'ok') {
          revokeSession(sid)
          deps.onBroadcastRevocation?.({ sessionId: sid })
        }
      }
      const now = Date.now()
      for (const tunnel of vncTunnels) {
        if (!activeTunnels.has(tunnel)) continue
        if (!(tunnel.authKind === 'admin' && tunnel.userId === 'bootstrap')) {
          let person: User | undefined
          try {
            person = await store.user(tunnel.userId)
          } catch (_transientUserErr) {
            // Transient DB error must not disconnect active VNC sessions; next sweep re-checks.
            continue
          }
          if (
            person === undefined
            || person.status !== 'active'
            || person.role === 'auditor'
            || person.role === 'secadmin'
          ) {
            destroyTunnel(tunnel)
            continue
          }
        }
        if (tunnel.approvalId !== undefined && deps.approvalStore !== undefined) {
          let apr: Awaited<ReturnType<NonNullable<typeof deps.approvalStore>['getApprovalRow']>>
          try {
            apr = await deps.approvalStore.getApprovalRow(tunnel.approvalId)
          } catch (_transientAprErr) {
            // Transient DB error must not disconnect active VNC sessions; next sweep re-checks.
            continue
          }
          if (apr === undefined || apr.status !== 'pending' || Number(apr.expires_at) <= now) {
            destroyTunnel(tunnel)
          }
        }
      }
    } finally {
      sessionSweepRunning = false
    }
  }

  const sessionSweepTimer = setInterval(() => {
    void sweepExpiredAppSessions()
  }, sessionSweepMs)
  sessionSweepTimer.unref?.()

  function runSerializedForWorkspace<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const prev = workspaceOpChain.get(workspaceId) ?? Promise.resolve()
    activeOpCountByWorkspace.set(workspaceId, (activeOpCountByWorkspace.get(workspaceId) ?? 0) + 1)
    const slot: { tail?: Promise<unknown> } = {}
    const result = prev
      .catch(() => undefined)
      .then(() => work())
      .finally(() => {
        const remaining = (activeOpCountByWorkspace.get(workspaceId) ?? 1) - 1
        if (remaining <= 0) activeOpCountByWorkspace.delete(workspaceId)
        else activeOpCountByWorkspace.set(workspaceId, remaining)
        if (slot.tail !== undefined && workspaceOpChain.get(workspaceId) === slot.tail) {
          workspaceOpChain.delete(workspaceId)
        }
      })
    slot.tail = result.catch(() => undefined)
    workspaceOpChain.set(workspaceId, slot.tail)
    return result
  }

  function hasInFlightOp(workspaceId: string): boolean {
    return (activeOpCountByWorkspace.get(workspaceId) ?? 0) > 0 || inFlightWake.has(workspaceId)
  }

  async function drainInFlightOps(timeoutMs = 10_000): Promise<void> {
    const pending: Promise<unknown>[] = [
      ...inFlightWake.values(),
      ...workspaceOpChain.values(),
    ]
    if (pending.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref()
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
  }

  function parseAppRoute(pathname: string):
    | { kind: 'root' }
    | { kind: 'no-slash'; workspaceId: string }
    | { kind: 'subpath'; workspaceId: string; strippedPath: string }
    | null {
    if (pathname === '/app' || pathname === '/app/') return { kind: 'root' }
    if (!pathname.startsWith('/app/')) return null
    const rest = pathname.slice('/app/'.length)
    const slash = rest.indexOf('/')
    if (slash < 0) {
      if (rest === '') return { kind: 'root' }
      try {
        const workspaceId = decodeURIComponent(rest)
        if (!WORKSPACE_ID_RE.test(workspaceId)) return null
        return { kind: 'no-slash', workspaceId }
      } catch {
        return null
      }
    }
    const rawId = rest.slice(0, slash)
    if (rawId === '') return null
    try {
      const workspaceId = decodeURIComponent(rawId)
      if (!WORKSPACE_ID_RE.test(workspaceId)) return null
      const strippedPath = rest.slice(slash) || '/'
      if (hasUnsafeStrippedPath(strippedPath)) return null
      return { kind: 'subpath', workspaceId, strippedPath }
    } catch {
      return null
    }
  }

  function isCrossOriginRequest(req: IncomingMessage, pubUrl: URL): boolean {
    const origin = req.headers['origin']
    if (typeof origin === 'string' && origin !== pubUrl.origin) return true
    const site = req.headers['sec-fetch-site']
    if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return true
    return false
  }

  function isInvalidHost(req: IncomingMessage, pubUrl: URL): boolean {
    const host = req.headers.host
    if (host === undefined) return false
    const raw = Array.isArray(host) ? host[0] : host
    if (typeof raw !== 'string') return true
    const trimmed = raw.trim().toLowerCase()
    return trimmed !== '' && trimmed !== pubUrl.host.toLowerCase()
  }

  async function ensureWorkspaceRunning(
    workspace: WebWorkspaceRow,
    options?: { forceVerify?: boolean },
  ): Promise<WebWorkspaceRow | undefined> {
    if (orchestrator === undefined) return workspace
    if (
      options?.forceVerify !== true
      && workspace.device_id !== null
      && workspace.status === 'running'
      && workspace.internal_endpoint !== null
      && workspace.internal_endpoint !== ''
    ) {
      return workspace
    }
    const existingFlight = inFlightWake.get(workspace.id)
    if (existingFlight !== undefined) return existingFlight
    const task = runSerializedForWorkspace(workspace.id, async (): Promise<WebWorkspaceRow | undefined> => {
      lastWakeErrors.delete(workspace.id)
      try {
        const initialWorkspace = await workspaceStore.getWorkspace(workspace.id)
        if (initialWorkspace === undefined) throw new Error('workspace_not_found')
        if (
          options?.forceVerify !== true
          && initialWorkspace.device_id !== null
          && initialWorkspace.status === 'running'
          && initialWorkspace.internal_endpoint !== null
          && initialWorkspace.internal_endpoint !== ''
        ) {
          return initialWorkspace
        }
        let current: WebWorkspaceRow = initialWorkspace
        const owner = await store.user(current.user_id)
        if (owner === undefined || owner.status !== 'active' || owner.account_kind !== 'human') {
          throw new Error('workspace_owner_inactive')
        }
        let kind: 'web' | 'virtual_desktop' = current.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
        const maxActive = config.orchestrator?.maxActivePerTenant ?? 50
        const vdMaxActive = config.orchestrator?.virtualDesktopMaxActive ?? 5
        const runQuotaCritical = deps.runWithWorkspaceQuotaLock ?? (async <T>(work: () => Promise<T>) => work())
        await runQuotaCritical(async () => {
          const latest = await workspaceStore.getWorkspace(workspace.id)
          if (latest === undefined) throw new Error('workspace_not_found')
          if (latest.pending_workspace_kind !== null && latest.pending_workspace_kind !== undefined) {
            throw new Error('workspace_escalating')
          }
          current = latest
          kind = latest.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
          if (latest.status !== 'running' && latest.status !== 'starting') {
            const counts = await workspaceStore.countActiveWorkspacesByKind()
            if (counts.totalActive >= maxActive) {
              throw new Error('workspace_capacity_exceeded')
            }
            if (kind === 'virtual_desktop' && counts.virtualDesktopActive >= vdMaxActive) {
              throw new Error('workspace_tier_quota_exceeded')
            }
          }
          await workspaceStore.updateWorkspace(latest.id, {
            status: 'starting',
          })
        })
        const deviceId = current.device_id
        const bootstrapToken = deviceId === null && deps.issueWorkspaceBootstrapToken !== undefined
          ? await deps.issueWorkspaceBootstrapToken(current.user_id, current.id)
          : undefined
        const ticketSecret = deriveWorkspaceTicketSecret(config.secret, current.id)
        const orchCfg = config.orchestrator
        const tierSpec = resolveWorkspaceTierSpec(config, kind)
        const isVirtualDesktop = tierSpec.enableVnc
        const pubUrl = getPublicUrl()
        const internalServerUrl = orchCfg?.internalServerUrl ?? pubUrl.origin
        try {
          const runtime = await orchestrator.ensure({
            tenantId: store.tenantId,
            userId: current.user_id,
            workspaceId: current.id,
            volumeRef: current.volume_ref,
            image: tierSpec.image,
            cpus: tierSpec.cpus,
            memoryLimitBytes: tierSpec.memoryLimitBytes,
            diskQuotaBytes: Number(current.disk_quota_bytes),
            pidsLimit: tierSpec.pidsLimit,
            ...(isVirtualDesktop ? { enableVnc: true, vncPort: tierSpec.vncPort ?? 6080, shmSizeBytes: tierSpec.shmSizeBytes ?? 512 * 1024 * 1024 } : {}),
            ...(tierSpec.runtimeClass !== undefined ? { runtimeClass: tierSpec.runtimeClass } : {}),
            publicUrl: `${pubUrl.origin}/app/${encodeURIComponent(current.id)}/`,
            trustedHost: pubUrl.host.toLowerCase(),
            env: {
              DSMATRIX_SERVER_URL: internalServerUrl,
              DSMATRIX_TENANT_ID: store.tenantId,
              DSMATRIX_USER_ID: current.user_id,
              DSMATRIX_WORKSPACE_ID: current.id,
              DSMATRIX_WEB_TICKET_SECRET: ticketSecret,
              DSMATRIX_WEB_STATE_KEY: deriveWorkspaceStateKey(config.secret, current.id),
              ...(isVirtualDesktop ? { DSMATRIX_VIRTUAL_DESKTOP: '1', DSMATRIX_VNC_PORT: String(tierSpec.vncPort ?? 6080) } : {}),
              ...(deviceId !== null ? { DSMATRIX_DEVICE_ID: deviceId } : {}),
              ...(bootstrapToken !== undefined ? { DSMATRIX_WEB_BOOTSTRAP_TOKEN: bootstrapToken } : {}),
            },
          })
          const now = Date.now()
          const updated = await workspaceStore.updateWorkspace(current.id, {
            status: runtime.status,
            memoryLimitBytes: tierSpec.memoryLimitBytes,
            internalEndpoint: runtime.internalEndpoint ?? null,
            vncInternalEndpoint: isVirtualDesktop ? (runtime.vncInternalEndpoint ?? null) : null,
            startedAt: runtime.startedAt ?? now,
            lastActiveAt: now,
            ...(isVirtualDesktop ? { lastGuiActiveAt: now } : {}),
            expectedStatus: 'starting',
          }, now)
          if (updated === undefined) {
            // Another lifecycle transition (sleep/remove/offboard) superseded 'starting'; stop container to prevent orphan leak.
            await orchestrator.stop(current.id).catch(() => undefined)
            return undefined
          }
          lastWakeErrors.delete(workspace.id)
          return updated
        } catch (err) {
          await workspaceStore.updateWorkspace(current.id, { status: 'error', internalEndpoint: null, vncInternalEndpoint: null, expectedStatus: 'starting' }).catch(() => undefined)
          throw err
        }
      } catch (wakeErr) {
        const code = wakeErr instanceof Error && wakeErr.message !== '' ? wakeErr.message : 'workspace_start_failed'
        lastWakeErrors.set(workspace.id, { code, at: Date.now() })
        throw wakeErr
      }
    }).finally(() => {
      if (inFlightWake.get(workspace.id) === task) inFlightWake.delete(workspace.id)
    })
    inFlightWake.set(workspace.id, task)
    return task
  }

  async function escalateWorkspaceInPlace(
    workspaceId: string,
    targetKind: 'web' | 'virtual_desktop',
  ): Promise<WebWorkspaceRow | undefined> {
    if (orchestrator === undefined) {
      await workspaceStore.updateWorkspace(workspaceId, { pendingWorkspaceKind: null })
      throw new Error('orchestrator_not_configured')
    }
    const task = runSerializedForWorkspace(workspaceId, async (): Promise<WebWorkspaceRow | undefined> => {
      const workspace = await workspaceStore.getWorkspace(workspaceId)
      if (workspace === undefined) throw new Error('workspace_not_found')
      if (Number(workspace.kind_locked_by_admin ?? 0) === 1 || workspace.pending_workspace_kind !== targetKind) {
        return workspace
      }
      const owner = await store.user(workspace.user_id)
      if (owner === undefined || owner.status !== 'active' || owner.account_kind !== 'human') {
        await workspaceStore.updateWorkspace(workspaceId, { pendingWorkspaceKind: null })
        throw new Error('workspace_owner_inactive')
      }
      const previousKind: 'web' | 'virtual_desktop' = workspace.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
      const previousTierSpec = resolveWorkspaceTierSpec(config, previousKind)
      const tierSpec = resolveWorkspaceTierSpec(config, targetKind)
      const isVirtualDesktop = tierSpec.enableVnc
      const nowStart = Date.now()
      await workspaceStore.updateWorkspace(workspace.id, {
        status: 'starting',
        internalEndpoint: null,
        vncInternalEndpoint: null,
      }, nowStart)
      revokeWorkspace(workspace.id)
      deps.onBroadcastRevocation?.({ workspaceId: workspace.id })

      const deviceId = workspace.device_id
      const bootstrapToken = deviceId === null && deps.issueWorkspaceBootstrapToken !== undefined
        ? await deps.issueWorkspaceBootstrapToken(workspace.user_id, workspace.id)
        : undefined
      const ticketSecret = deriveWorkspaceTicketSecret(config.secret, workspace.id)
      const pubUrl = getPublicUrl()
      const internalServerUrl = config.orchestrator?.internalServerUrl ?? pubUrl.origin
      try {
        const runtime = await orchestrator.ensure({
          tenantId: store.tenantId,
          userId: workspace.user_id,
          workspaceId: workspace.id,
          volumeRef: workspace.volume_ref,
          image: tierSpec.image,
          cpus: tierSpec.cpus,
          memoryLimitBytes: tierSpec.memoryLimitBytes,
          diskQuotaBytes: Number(workspace.disk_quota_bytes),
          pidsLimit: tierSpec.pidsLimit,
          ...(isVirtualDesktop ? { enableVnc: true, vncPort: tierSpec.vncPort ?? 6080, shmSizeBytes: tierSpec.shmSizeBytes ?? 512 * 1024 * 1024 } : {}),
          ...(tierSpec.runtimeClass !== undefined ? { runtimeClass: tierSpec.runtimeClass } : {}),
          publicUrl: `${pubUrl.origin}/app/${encodeURIComponent(workspace.id)}/`,
          trustedHost: pubUrl.host.toLowerCase(),
          env: {
            DSMATRIX_SERVER_URL: internalServerUrl,
            DSMATRIX_TENANT_ID: store.tenantId,
            DSMATRIX_USER_ID: workspace.user_id,
            DSMATRIX_WORKSPACE_ID: workspace.id,
            DSMATRIX_WEB_TICKET_SECRET: ticketSecret,
            DSMATRIX_WEB_STATE_KEY: deriveWorkspaceStateKey(config.secret, workspace.id),
            ...(isVirtualDesktop ? { DSMATRIX_VIRTUAL_DESKTOP: '1', DSMATRIX_VNC_PORT: String(tierSpec.vncPort ?? 6080) } : {}),
            ...(deviceId !== null ? { DSMATRIX_DEVICE_ID: deviceId } : {}),
            ...(bootstrapToken !== undefined ? { DSMATRIX_WEB_BOOTSTRAP_TOKEN: bootstrapToken } : {}),
          },
        })
        const nowDone = Date.now()
        const updated = await workspaceStore.updateWorkspace(workspace.id, {
          status: runtime.status,
          workspaceKind: targetKind,
          pendingWorkspaceKind: null,
          memoryLimitBytes: tierSpec.memoryLimitBytes,
          internalEndpoint: runtime.internalEndpoint ?? null,
          vncInternalEndpoint: isVirtualDesktop ? (runtime.vncInternalEndpoint ?? null) : null,
          startedAt: runtime.startedAt ?? nowDone,
          lastActiveAt: nowDone,
          ...(isVirtualDesktop ? { lastGuiActiveAt: nowDone } : { lastGuiActiveAt: null }),
          expectedStatus: 'starting',
          requireUnlocked: true,
        }, nowDone)
        if (updated === undefined) {
          await orchestrator.stop(workspace.id).catch(() => undefined)
          return undefined
        }
        return updated
      } catch (err) {
        await workspaceStore.updateWorkspace(workspace.id, {
          status: 'error',
          workspaceKind: previousKind,
          memoryLimitBytes: previousTierSpec.memoryLimitBytes,
          pendingWorkspaceKind: null,
          lastGuiActiveAt: null,
          internalEndpoint: null,
          vncInternalEndpoint: null,
          expectedStatus: 'starting',
        }).catch(() => undefined)
        throw err
      }
    }).finally(() => {
      if (inFlightWake.get(workspaceId) === task) inFlightWake.delete(workspaceId)
    })
    inFlightWake.set(workspaceId, task)
    return task
  }

  async function sleepWorkspaceWithinLock(
    workspace: WebWorkspaceRow,
    opts?: {
      demoteToWeb?: { memoryLimitBytes: number }
      shouldProceed?: () => Promise<boolean>
      requireNoPendingEscalation?: boolean
    },
  ): Promise<WebWorkspaceRow | undefined> {
    if (opts?.shouldProceed !== undefined) {
      const ok = await opts.shouldProceed()
      if (!ok) return undefined
    }
    if (opts?.demoteToWeb !== undefined) {
      const current = await workspaceStore.getWorkspace(workspace.id)
      if (
        current === undefined
        || Number(current.kind_locked_by_admin ?? 0) === 1
        || current.pending_workspace_kind !== null
        || current.workspace_kind !== 'virtual_desktop'
        || current.status !== 'running'
      ) {
        return undefined
      }
    } else if (opts?.requireNoPendingEscalation === true) {
      const current = await workspaceStore.getWorkspace(workspace.id)
      if (
        current === undefined
        || current.pending_workspace_kind !== null
        || current.status !== 'running'
      ) {
        return undefined
      }
    }
    revokeWorkspace(workspace.id)
    appBusinessActivity.delete(workspace.id)
    deps.onBroadcastRevocation?.({ workspaceId: workspace.id })
    if (orchestrator !== undefined) {
      await orchestrator.stop(workspace.id)
    }
    const now = Date.now()
    if (opts?.demoteToWeb !== undefined) {
      const demoted = await workspaceStore.updateWorkspace(workspace.id, {
        status: 'sleeping',
        pendingWorkspaceKind: null,
        internalEndpoint: null,
        vncInternalEndpoint: null,
        stoppedAt: now,
        workspaceKind: 'web',
        memoryLimitBytes: opts.demoteToWeb.memoryLimitBytes,
        lastGuiActiveAt: null,
        requireUnlocked: true,
        requireNoPendingEscalation: true,
      }, now)
      if (demoted !== undefined) return demoted
      // Workspace was concurrently locked or escalated while stopping; only record sleeping if still running.
      await workspaceStore.updateWorkspace(workspace.id, {
        status: 'sleeping',
        internalEndpoint: null,
        vncInternalEndpoint: null,
        stoppedAt: now,
        expectedStatus: 'running',
      }, now)
      return undefined
    }
    if (opts?.requireNoPendingEscalation === true) {
      const slept = await workspaceStore.updateWorkspace(workspace.id, {
        status: 'sleeping',
        internalEndpoint: null,
        vncInternalEndpoint: null,
        stoppedAt: now,
        requireNoPendingEscalation: true,
      }, now)
      if (slept !== undefined) return slept
      await workspaceStore.updateWorkspace(workspace.id, {
        status: 'sleeping',
        internalEndpoint: null,
        vncInternalEndpoint: null,
        stoppedAt: now,
        expectedStatus: 'running',
      }, now)
      return undefined
    }
    return workspaceStore.updateWorkspace(workspace.id, {
      status: 'sleeping',
      pendingWorkspaceKind: null,
      internalEndpoint: null,
      vncInternalEndpoint: null,
      stoppedAt: now,
    }, now)
  }

  async function sleepWorkspace(
    workspace: WebWorkspaceRow,
    opts?: {
      demoteToWeb?: { memoryLimitBytes: number }
      shouldProceed?: () => Promise<boolean>
      requireNoPendingEscalation?: boolean
    },
  ): Promise<WebWorkspaceRow | undefined> {
    if (opts?.demoteToWeb === undefined && opts?.shouldProceed === undefined && opts?.requireNoPendingEscalation !== true) {
      revokeWorkspace(workspace.id)
      appBusinessActivity.delete(workspace.id)
      deps.onBroadcastRevocation?.({ workspaceId: workspace.id })
    }
    return runSerializedForWorkspace(workspace.id, () => sleepWorkspaceWithinLock(workspace, opts))
  }

  async function removeWorkspace(workspace: WebWorkspaceRow, removeVolume = true): Promise<void> {
    revokeWorkspace(workspace.id)
    appBusinessActivity.delete(workspace.id)
    deps.onBroadcastRevocation?.({ workspaceId: workspace.id })
    await runSerializedForWorkspace(workspace.id, async () => {
      revokeWorkspace(workspace.id)
      appBusinessActivity.delete(workspace.id)
      if (orchestrator !== undefined) {
        await orchestrator.remove(workspace.id, { removeVolume, volumeRef: workspace.volume_ref })
      }
      await workspaceStore.deleteWorkspaceRow(workspace.id)
    })
  }

  function activeTunnelCountForWorkspace(workspaceId: string): number {
    let count = 0
    for (const tunnel of activeTunnels) {
      if (tunnel.workspaceId === workspaceId) count += 1
    }
    return count
  }

  function destroyTunnel(tunnel: ActiveTunnel): void {
    const existed = activeTunnels.delete(tunnel)
    if (!tunnel.clientSocket.destroyed) tunnel.clientSocket.destroy()
    if (tunnel.upstreamSocket !== null && !tunnel.upstreamSocket.destroyed) tunnel.upstreamSocket.destroy()
    if (existed && tunnel.onDestroyed !== undefined) {
      tunnel.onDestroyed()
    }
  }

  function closeTakeoverVnc(approvalId: string): number {
    let closed = 0
    for (const tunnel of [...activeTunnels]) {
      if (tunnel.kind === 'vnc' && tunnel.approvalId === approvalId) {
        destroyTunnel(tunnel)
        closed += 1
      }
    }
    return closed
  }

  function revokeSession(sessionId: string): void {
    for (const tunnel of [...activeTunnels]) {
      if (tunnel.sessionId === sessionId) destroyTunnel(tunnel)
    }
  }

  function revokeUser(userId: string): void {
    for (const tunnel of [...activeTunnels]) {
      if (tunnel.userId === userId) destroyTunnel(tunnel)
    }
  }

  function revokeWorkspace(workspaceId: string): void {
    for (const tunnel of [...activeTunnels]) {
      if (tunnel.workspaceId === workspaceId) destroyTunnel(tunnel)
    }
  }

  function closeAll(): void {
    clearInterval(sessionSweepTimer)
    for (const tunnel of [...activeTunnels]) destroyTunnel(tunnel)
  }

  function buildTicketFor(workspaceId: string, person: User, sessionId: string): string {
    const now = Date.now()
    const secret = deriveWorkspaceTicketSecret(config.secret, workspaceId)
    return signWorkspaceTicket(secret, {
      v: 1,
      tenantId: store.tenantId,
      userId: person.id,
      workspaceId,
      sessionId,
      iat: now,
      exp: now + ticketTtlMs,
    })
  }

  function sendProxyError(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pubUrl: URL,
    status: number,
    code: string,
    copy: {
      zhTitle: string
      enTitle: string
      zhMessage: string
      enMessage: string
      actions?: ReadonlyArray<{ zhLabel: string; enLabel: string; href: string; primary?: boolean }>
    },
  ): void {
    if (acceptsHtml(req)) {
      const lang = requestLang(req, url)
      const zh = lang === 'zh'
      const actions = (copy.actions ?? []).map((act) => ({
        label: zh ? act.zhLabel : act.enLabel,
        href: act.href,
        ...(act.primary !== undefined ? { primary: act.primary } : {}),
      }))
      sendHtml(res, status, messagePage(
        lang,
        zh ? copy.zhTitle : copy.enTitle,
        zh ? copy.zhMessage : copy.enMessage,
        pubUrl.host,
        actions,
      ))
      return
    }
    sendJson(res, status, { error: code })
  }

  function writeRawHttpReject(socket: Duplex, status: number, text: string): void {
    if (socket.destroyed) return
    const body = Buffer.from(text, 'utf8')
    socket.end([
      `HTTP/1.1 ${String(status)} ${text}`,
      'Connection: close',
      'Content-Type: text/plain; charset=utf-8',
      `Content-Length: ${String(body.byteLength)}`,
      '',
      text,
    ].join('\r\n'))
  }

  return {
    getPublicUrl,
    ticketTtlMs,
    activeTunnels,
    appBusinessActivity,
    WS_SESSION_TOUCH_THROTTLE_MS,
    sessionSweepMs,
    getLastWakeError,
    sweepExpiredAppSessions,
    runSerializedForWorkspace,
    hasInFlightOp,
    drainInFlightOps,
    parseAppRoute,
    isCrossOriginRequest,
    isInvalidHost,
    ensureWorkspaceRunning,
    escalateWorkspaceInPlace,
    sleepWorkspaceWithinLock,
    sleepWorkspace,
    removeWorkspace,
    activeTunnelCountForWorkspace,
    destroyTunnel,
    closeTakeoverVnc,
    revokeSession,
    revokeUser,
    revokeWorkspace,
    closeAll,
    buildTicketFor,
    sendProxyError,
    writeRawHttpReject,
  }
}

export type WebProxyWorkspaceOps = ReturnType<typeof createWebProxyWorkspaceOps>
