/**
 * Virtual desktop VNC lifecycle controller for `dsmatrix web --virtual-desktop`.
 * Keeps the authenticated WebSocket bridge listening on `${bindHost}:${vncPort}`
 * for the container lifetime, while lazily spawning loopback `x11vnc` only after
 * a valid HMAC `x-dsmatrix-vnc-ticket` passes verification or an explicit takeover
 * lease is acquired.
 * @module @dsmatrix/runner/virtual-desktop-vnc
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { startAuthenticatedVncBridge, type VncBackendEndpoint, type VncBridgeHandle } from './vnc-bridge.ts'

const DEFAULT_X11VNC_PORT = 5900
const DEFAULT_X11VNC_READY_TIMEOUT_MS = 8_000
const DEFAULT_IDLE_GRACE_MS = 30_000
const DEFAULT_IDLE_WATCHDOG_MS = 15 * 60_000
const MAX_STDERR_CHARS = 1_024

export interface VirtualDesktopVncBackendFactory {
  ensure(): Promise<VncBackendEndpoint | undefined>
  stop(): Promise<void>
}

export interface VirtualDesktopVncControllerOptions {
  readonly enabled: boolean
  readonly bindHost: string
  readonly vncPort: number
  readonly displayName: string
  readonly clientHome: string
  readonly ticketSecret: string
  readonly expectedTenantId: string
  readonly expectedWorkspaceId: string
  readonly stopChildGracefully: (child: ChildProcess | undefined, timeoutMs?: number) => Promise<void>
  readonly waitForTcpPort: (host: string, port: number, timeoutMs?: number) => Promise<boolean>
  readonly idleGraceMs?: number
  readonly idleWatchdogMs?: number
  readonly onLog?: (line: string) => void
  readonly backendFactory?: VirtualDesktopVncBackendFactory
}

export interface VirtualDesktopVncController {
  startBridge(): Promise<void>
  acquireLease(): Promise<symbol | undefined>
  releaseLease(lease: symbol): Promise<void>
  activeLeaseCount(): number
  bridgePort(): number | undefined
  shutdown(): Promise<void>
}

function isTcpPortOpen(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const sock = net.connect(port, host)
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolveProbe(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref()
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

export function createVirtualDesktopVncController(
  options: VirtualDesktopVncControllerOptions,
): VirtualDesktopVncController {
  const idleGraceMs = Math.max(50, options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS)
  const idleWatchdogMs = Math.max(100, options.idleWatchdogMs ?? DEFAULT_IDLE_WATCHDOG_MS)
  const usedJtis = new Map<string, number>()
  const leases = new Set<symbol>()

  let vncBridge: VncBridgeHandle | undefined
  let vncChild: ChildProcess | undefined
  let vncPasswordFile: string | undefined
  let vncPassword: string | undefined
  let backendActive = false
  let lastActivityAt = 0
  let idleWatchdogTimer: ReturnType<typeof setInterval> | undefined
  let idleGraceTimer: ReturnType<typeof setTimeout> | undefined
  let opChain: Promise<unknown> = Promise.resolve()

  const log = (msg: string): void => {
    const line = `[dsmatrix:vnc] ${msg}\n`
    if (options.onLog !== undefined) options.onLog(line)
    else console.warn(line.trimEnd())
  }

  const enqueueOp = <T>(work: () => Promise<T>): Promise<T> => {
    const next = opChain.catch(() => undefined).then(() => work())
    opChain = next.catch(() => undefined)
    return next
  }

  const clearTimers = (): void => {
    if (idleWatchdogTimer !== undefined) {
      clearInterval(idleWatchdogTimer)
      idleWatchdogTimer = undefined
    }
    if (idleGraceTimer !== undefined) {
      clearTimeout(idleGraceTimer)
      idleGraceTimer = undefined
    }
  }

  const clearGraceTimer = (): void => {
    if (idleGraceTimer !== undefined) {
      clearTimeout(idleGraceTimer)
      idleGraceTimer = undefined
    }
  }

  const stopBackendInternal = async (force = false): Promise<void> => {
    if (!force && (leases.size > 0 || (vncBridge?.activeConnectionCount() ?? 0) > 0)) {
      return
    }
    clearGraceTimer()
    backendActive = false
    lastActivityAt = 0
    if (options.backendFactory !== undefined) {
      await options.backendFactory.stop().catch(() => undefined)
      return
    }
    const childToStop = vncChild
    vncChild = undefined
    const pwFile = vncPasswordFile
    vncPasswordFile = undefined
    vncPassword = undefined
    await options.stopChildGracefully(childToStop)
    if (pwFile !== undefined) rmSync(pwFile, { force: true })
  }

  const scheduleIdleGraceStop = (): void => {
    if (!options.enabled || leases.size > 0 || (vncBridge?.activeConnectionCount() ?? 0) > 0) return
    clearGraceTimer()
    idleGraceTimer = setTimeout(() => {
      idleGraceTimer = undefined
      void enqueueOp(() => stopBackendInternal(false))
    }, idleGraceMs)
    idleGraceTimer.unref()
  }

  const ensureBackendInternal = async (): Promise<VncBackendEndpoint | undefined> => {
    if (!options.enabled) return undefined
    clearGraceTimer()
    lastActivityAt = Date.now()
    if (options.backendFactory !== undefined) {
      const endpoint = await options.backendFactory.ensure()
      if (endpoint !== undefined) backendActive = true
      return endpoint
    }
    if (
      vncChild !== undefined
      && vncChild.exitCode === null
      && vncChild.signalCode === null
      && vncPassword !== undefined
      && await isTcpPortOpen('127.0.0.1', DEFAULT_X11VNC_PORT)
    ) {
      backendActive = true
      return { host: '127.0.0.1', port: DEFAULT_X11VNC_PORT, password: vncPassword }
    }
    if (vncChild !== undefined || vncPasswordFile !== undefined || vncPassword !== undefined) {
      await stopBackendInternal(true)
    }
    if (await isTcpPortOpen('127.0.0.1', DEFAULT_X11VNC_PORT, 200)) {
      log(`refusing to start x11vnc: 127.0.0.1:${String(DEFAULT_X11VNC_PORT)} is already occupied by an unmanaged process`)
      await stopBackendInternal(true)
      return undefined
    }

    const password = randomBytes(6).toString('base64url').slice(0, 8)
    const passwordFile = join(options.clientHome, `.vnc-pass-${randomBytes(6).toString('hex')}`)
    let stderrTail = ''
    let spawnErrMessage: string | undefined
    let childExited = false
    let exitDetail = ''
    vncPassword = password
    vncPasswordFile = passwordFile
    try {
      writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 })
      chmodSync(passwordFile, 0o600)
      const vncEnv: Record<string, string> = {}
      for (const envKey of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_RUNTIME_DIR']) {
        const val = process.env[envKey]
        if (val !== undefined && val !== '') vncEnv[envKey] = val
      }
      const child = spawn('x11vnc', [
        '-display', options.displayName,
        '-localhost',
        '-listen', '127.0.0.1',
        '-passwdfile', passwordFile,
        '-noshared',
        '-forever',
        '-rfbport', String(DEFAULT_X11VNC_PORT),
      ], {
        env: { ...vncEnv, DISPLAY: options.displayName },
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      vncChild = child
      let resolveExited: (() => void) | undefined
      const childExitedPromise = new Promise<void>((resolve) => {
        resolveExited = resolve
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS)
      })
      child.once('error', (err) => {
        childExited = true
        spawnErrMessage = err instanceof Error ? err.message : String(err)
        if (vncChild === child) vncChild = undefined
        resolveExited?.()
      })
      child.once('exit', (code, signal) => {
        childExited = true
        exitDetail = signal !== null ? `signal ${signal}` : `exit code ${String(code ?? 'unknown')}`
        if (vncChild === child) vncChild = undefined
        resolveExited?.()
      })
      const raceResult = await Promise.race([
        options.waitForTcpPort('127.0.0.1', DEFAULT_X11VNC_PORT, DEFAULT_X11VNC_READY_TIMEOUT_MS).then((ok) => ({ kind: 'port' as const, ok })),
        childExitedPromise.then(() => ({ kind: 'exited' as const, ok: false })),
      ])
      const alive = !childExited && child.exitCode === null && child.signalCode === null && vncChild === child
      if (!raceResult.ok || !alive) {
        const detail = [spawnErrMessage, exitDetail, stderrTail.trim()].filter((part) => part !== undefined && part !== '').join('; ')
        log(`x11vnc failed to listen on 127.0.0.1:${String(DEFAULT_X11VNC_PORT)} (DISPLAY=${options.displayName})${detail !== '' ? `: ${detail}` : ''}`)
        await stopBackendInternal(true)
        return undefined
      }
      backendActive = true
      return { host: '127.0.0.1', port: DEFAULT_X11VNC_PORT, password }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      log(`failed to start x11vnc: ${detail}`)
      await stopBackendInternal(true)
      return undefined
    }
  }

  return {
    async startBridge(): Promise<void> {
      if (!options.enabled || vncBridge !== undefined) return
      vncBridge = await startAuthenticatedVncBridge({
        bindHost: options.bindHost,
        port: options.vncPort,
        ticketSecret: options.ticketSecret,
        expectedTenantId: options.expectedTenantId,
        expectedWorkspaceId: options.expectedWorkspaceId,
        vncHost: '127.0.0.1',
        vncPort: DEFAULT_X11VNC_PORT,
        ensureVncBackend: () => enqueueOp(() => ensureBackendInternal()),
        onConnectionClosed: () => {
          lastActivityAt = Date.now()
          scheduleIdleGraceStop()
        },
        usedJtis,
      })
      clearTimers()
      idleWatchdogTimer = setInterval(() => {
        if (vncBridge === undefined) {
          clearTimers()
          return
        }
        if (vncBridge.activeConnectionCount() > 0) {
          lastActivityAt = Date.now()
          return
        }
        const hasBackend = backendActive || vncChild !== undefined || vncPasswordFile !== undefined
        if (!hasBackend || lastActivityAt === 0) return
        if (Date.now() - lastActivityAt >= idleWatchdogMs) {
          leases.clear()
          void enqueueOp(() => stopBackendInternal(true))
        }
      }, 60_000)
      idleWatchdogTimer.unref()
    },

    acquireLease(): Promise<symbol | undefined> {
      return enqueueOp(async (): Promise<symbol | undefined> => {
        if (!options.enabled) return undefined
        const backend = await ensureBackendInternal()
        if (backend === undefined) return undefined
        const lease = Symbol('vnc-lease')
        leases.add(lease)
        return lease
      })
    },

    releaseLease(lease: symbol): Promise<void> {
      return enqueueOp(async (): Promise<void> => {
        if (!leases.has(lease)) return
        leases.delete(lease)
        if (leases.size === 0 && (vncBridge?.activeConnectionCount() ?? 0) === 0) {
          await stopBackendInternal(false)
        }
      })
    },

    activeLeaseCount(): number {
      return leases.size
    },

    bridgePort(): number | undefined {
      return vncBridge?.port
    },

    shutdown(): Promise<void> {
      return enqueueOp(async (): Promise<void> => {
        leases.clear()
        clearTimers()
        const bridgeToClose = vncBridge
        vncBridge = undefined
        if (bridgeToClose !== undefined) await bridgeToClose.close().catch(() => undefined)
        await stopBackendInternal(true)
      })
    },
  }
}
