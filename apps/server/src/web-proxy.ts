/**
 * Reverse proxy, WebSocket upgrade Duplex tunnel, HMAC ticket signing, and instant revocation.
 * @module @dsmatrix/server/web-proxy
 */

import { createAppHttpHandler } from './web-proxy/http-handler.ts'
import { createUpgradeHandlers } from './web-proxy/upgrade-handlers.ts'
import {
  deriveVncLaunchTicketSecret,
  deriveWorkspaceStateKey,
  deriveWorkspaceTicketSecret,
  rewriteSetCookieForWorkspace,
  signUpstreamVncTicket,
  signVncLaunchTicket,
  signWorkspaceTicket,
  stripWorkspaceRequestCookies,
  verifyVncLaunchTicket,
  VNC_SESSION_COOKIE,
  VNC_TICKET_HEADER,
  vncSessionCookieName,
  WEB_COOKIE,
  type UpstreamVncTicketPayload,
  type VncLaunchTicketPayload,
  type WebProxyDeps,
  type WorkspaceTicketPayload,
} from './web-proxy/tickets.ts'
import { createWebProxyWorkspaceOps } from './web-proxy/workspace-ops.ts'

export {
  deriveVncLaunchTicketSecret,
  deriveWorkspaceStateKey,
  deriveWorkspaceTicketSecret,
  rewriteSetCookieForWorkspace,
  signUpstreamVncTicket,
  signVncLaunchTicket,
  signWorkspaceTicket,
  stripWorkspaceRequestCookies,
  verifyVncLaunchTicket,
  VNC_SESSION_COOKIE,
  VNC_TICKET_HEADER,
  vncSessionCookieName,
  WEB_COOKIE,
  type UpstreamVncTicketPayload,
  type VncLaunchTicketPayload,
  type WebProxyDeps,
  type WorkspaceTicketPayload,
}

export function createWebProxy(deps: WebProxyDeps) {
  const ops = createWebProxyWorkspaceOps(deps)
  const { handleAppHttpRequest, closeHttpAgents } = createAppHttpHandler(deps, ops)
  const { handleAppUpgrade, handleVncUpgrade } = createUpgradeHandlers(deps, ops)
  const { activeTunnels, appBusinessActivity } = ops

  return {
    parseAppRoute: ops.parseAppRoute,
    runSerializedForWorkspace: ops.runSerializedForWorkspace,
    hasInFlightOp: ops.hasInFlightOp,
    drainInFlightOps: ops.drainInFlightOps,
    ensureWorkspaceRunning: ops.ensureWorkspaceRunning,
    getLastWakeError: ops.getLastWakeError,
    escalateWorkspaceInPlace: ops.escalateWorkspaceInPlace,
    sleepWorkspace: ops.sleepWorkspace,
    sleepWorkspaceWithinLock: ops.sleepWorkspaceWithinLock,
    removeWorkspace: ops.removeWorkspace,
    activeTunnelCountForWorkspace: ops.activeTunnelCountForWorkspace,
    hasActiveVncTunnel(workspaceId: string): boolean {
      for (const tunnel of activeTunnels) {
        if (tunnel.workspaceId === workspaceId && tunnel.kind === 'vnc') return true
      }
      return false
    },
    hasActiveAppTunnel(workspaceId: string): boolean {
      for (const tunnel of activeTunnels) {
        if (tunnel.workspaceId === workspaceId && tunnel.kind !== 'vnc') return true
      }
      return false
    },
    lastAppBusinessActivityAt(workspaceId: string): number | undefined {
      return appBusinessActivity.get(workspaceId)
    },
    revokeSession: ops.revokeSession,
    revokeUser: ops.revokeUser,
    revokeWorkspace: ops.revokeWorkspace,
    closeTakeoverVnc: ops.closeTakeoverVnc,
    sweepExpiredAppSessions: ops.sweepExpiredAppSessions,
    closeAll() {
      closeHttpAgents()
      ops.closeAll()
    },
    handleAppHttpRequest,
    handleAppUpgrade,
    handleVncUpgrade,
  }
}

export type WebProxy = ReturnType<typeof createWebProxy>
