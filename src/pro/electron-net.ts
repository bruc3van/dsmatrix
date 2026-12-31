import { execFile } from 'node:child_process'
import { randomBytes, type X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { app, dialog, net, safeStorage, session } from 'electron'
import { API } from '@dsmatrix/protocol'
import type { ClientSettings } from './client-settings.ts'
import type { DiagnosticsRecorder } from './diagnostics/index.ts'
import type { EnterpriseController } from './enterprise/controller.ts'
import { buildNodeCaEnv, normalizeTlsHost, verifyPeerCertificateAgainstCa, type ActiveEnterpriseCa } from './enterprise/tls-ca.ts'
import { resolvePluginManagerGuardPath } from './host-overlays.ts'
import { applySessionProxy, runtimeNetworkEnv } from './network/index.ts'
import { resolveKeychainRuntimeRoot } from './resources.ts'
import { createPlatformSecretCodecManager, defaultOpenMacKeychain } from './security/secret-codec.ts'

const runExecFile = promisify(execFile)

export interface ElectronNetState {
  activeRuntimeAnchor: string
  creatingBootstrapSession: boolean
  activeEnterpriseCa: ActiveEnterpriseCa | undefined
  resolvedSystemProxy: string | undefined
  readonly managedSessions: Set<Electron.Session>
}

export interface ElectronNetDeps {
  readonly clientHome: string
  readonly state: ElectronNetState
  readonly isChineseLocale: () => boolean
  readonly loadSettings: () => ClientSettings
  readonly enterprise: () => EnterpriseController
  readonly getMainWindow: () => Electron.BrowserWindow | undefined
  readonly diagnosticsRecorder: DiagnosticsRecorder
}

export function createElectronNet(deps: ElectronNetDeps) {
  const { clientHome, state: ext, isChineseLocale, loadSettings, diagnosticsRecorder } = deps
  const settingsStore = { loadSettings }
  const ent = (): EnterpriseController => deps.enterprise()


  const showNativePermissionBox = async (
    box: Electron.MessageBoxOptions,
    parent?: Electron.BrowserWindow,
  ): Promise<Electron.MessageBoxReturnValue> => (
    parent && !parent.isDestroyed()
      ? await dialog.showMessageBox(parent, box)
      : await dialog.showMessageBox(box)
  )

  const secretCodec = createPlatformSecretCodecManager({
    platform: process.platform,
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: (plain) => safeStorage.encryptString(plain),
    decryptString: (cipher) => safeStorage.decryptString(cipher),
    applicationName: app.isPackaged ? app.getName() : 'Electron',
    chinese: isChineseLocale,
    allowPlaintextFallback: !app.isPackaged && process.env.DSH_DESKTOP_ALLOW_PLAINTEXT_SECRETS === '1',
    openKeychain: () => defaultOpenMacKeychain(resolveKeychainRuntimeRoot(ext.activeRuntimeAnchor)),
    confirmAuthorization: async (opts) => {
      const res = await showNativePermissionBox({
        type: 'question',
        title: opts.title,
        message: opts.message,
        detail: opts.detail,
        buttons: [...opts.buttons],
        defaultId: opts.defaultId,
        cancelId: opts.cancelId,
      }, deps.getMainWindow())
      return res.response
    },
  })

  const applyCaEnvToTarget = (env: NodeJS.ProcessEnv): void => {
    const caOverlay = buildNodeCaEnv(env, ent().activeEnterpriseCa()?.path, join(clientHome, 'enterprise'), {
      onWarn: (msg) => { console.warn('[pro]', msg) },
    })
    for (const [key, value] of Object.entries(caOverlay)) {
      if (value === undefined) Reflect.deleteProperty(env, key)
      else env[key] = value
    }
  }

  
  const trialEnterpriseCas = new Map<symbol, { serverOrigin: string; pem: string; certs: X509Certificate[] }>()

  const collectCertificateChainPems = (cert: Electron.Certificate): { peerCertPem: string; issuerChainPems: string[] } => {
    const issuerChainPems: string[] = []
    let cursor = cert.issuerCert
    const seen = new Set<string>([cert.data])
    while (cursor && cursor.data && !seen.has(cursor.data) && issuerChainPems.length < 8) {
      seen.add(cursor.data)
      issuerChainPems.push(cursor.data)
      cursor = cursor.issuerCert
    }
    return { peerCertPem: cert.data, issuerChainPems }
  }

  const applyEnterpriseTlsToSession = (targetSession: Electron.Session): void => {
    targetSession.setCertificateVerifyProc((request, callback) => {
      if (request.errorCode === 0) {
        callback(-3)
        return
      }
      const candidates = [
        ...trialEnterpriseCas.values(),
        ...(ext.activeEnterpriseCa !== undefined ? [ext.activeEnterpriseCa] : []),
      ]
      if (candidates.length === 0) {
        callback(-3)
        return
      }
      const reqHost = normalizeTlsHost(request.hostname)
      const matched = candidates.filter((item) => {
        try {
          return normalizeTlsHost(new URL(item.serverOrigin).hostname) === reqHost
        } catch {
          return false
        }
      })
      if (matched.length === 0) {
        callback(-3)
        return
      }
      const { peerCertPem, issuerChainPems } = collectCertificateChainPems(request.certificate)
      const ok = matched.some((item) => verifyPeerCertificateAgainstCa({
        hostname: request.hostname,
        peerCertPem,
        issuerChainPems,
        trustedCaCerts: item.certs,
      }))
      callback(ok ? 0 : -3)
    })
  }

  const applyEnterpriseTlsToAllSessions = (): void => {
    const targets = new Set<Electron.Session>([session.defaultSession, ...ext.managedSessions])
    for (const sess of targets) {
      applyEnterpriseTlsToSession(sess)
    }
  }

  const electronFetch: typeof fetch = async (input, init) => {
    const startedAt = performance.now()
    const rawUrl = typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input)
    let pathLabel = rawUrl
    try {
      const parsed = new URL(rawUrl)
      pathLabel = parsed.pathname
    } catch {
      pathLabel = rawUrl.split('?')[0] ?? rawUrl
    }
    try {
      const fetchInit: RequestInit = init?.credentials !== undefined ? init : { ...init, credentials: 'omit' }
      const response = typeof net?.fetch === 'function'
        ? await net.fetch(typeof Request !== 'undefined' && input instanceof Request ? input : String(input), fetchInit)
        : await fetch(input, fetchInit)
      const requestId = response.headers.get('x-request-id') ?? response.headers.get('x-correlation-id') ?? response.headers.get('cf-ray') ?? undefined
      if (requestId !== undefined && requestId.trim() !== '') {
        diagnosticsRecorder.noteRequestId(requestId)
      }
      const durationMs = Math.round(performance.now() - startedAt)
      if (!response.ok || durationMs >= 1_000) {
        diagnosticsRecorder.record({
          category: 'network',
          level: response.ok ? 'info' : response.status >= 500 ? 'error' : 'warn',
          code: response.ok ? 'enterprise_http_slow' : 'enterprise_http_status',
          message: `${init?.method ?? 'GET'} ${pathLabel} -> HTTP ${String(response.status)}`,
          durationMs,
          httpStatus: response.status,
          ...(requestId !== undefined ? { requestId } : {}),
        })
      }
      return response
    } catch (error) {
      const durationMs = Math.round(performance.now() - startedAt)
      const errCode = error instanceof Error
        ? ((error as { code?: string; cause?: { code?: string } }).code ?? (error.cause as { code?: string } | undefined)?.code ?? error.name)
        : 'fetch_error'
      diagnosticsRecorder.record({
        category: 'network',
        level: 'error',
        code: 'enterprise_http_error',
        message: `${init?.method ?? 'GET'} ${pathLabel} failed: ${errCode}`,
        durationMs,
      })
      throw error
    }
  }

  const electronOmitCredsFetch: typeof fetch = (input, init) => {
    if (typeof net?.fetch === 'function') {
      const target = typeof Request !== 'undefined' && input instanceof Request ? input : String(input)
      return net.fetch(target, { credentials: 'omit', ...init })
    }
    return fetch(input, { credentials: 'omit', ...init })
  }

  const fetchTlsCaViaElectronSession = async (
    serverOrigin: string,
    timeoutMs = 15_000,
  ): Promise<{ status: number; body?: unknown }> => {
    const target = new URL(API.tlsCa, serverOrigin)
    if (target.protocol !== 'https:') {
      throw new Error('TLS CA bootstrap requires HTTPS origin')
    }
    const targetHost = normalizeTlsHost(target.hostname)
    let bootstrapSession: Electron.Session
    ext.creatingBootstrapSession = true
    try {
      bootstrapSession = session.fromPartition(`inmemory-tls-ca-bootstrap-${randomBytes(6).toString('hex')}`, { cache: false })
    } finally {
      ext.creatingBootstrapSession = false
    }
    const currentSettings = settingsStore.loadSettings()
    await applySessionProxy(bootstrapSession, currentSettings.networkProxyMode ?? 'system', currentSettings.networkProxyUrl)
    bootstrapSession.setCertificateVerifyProc((req, cb) => {
      cb(normalizeTlsHost(req.hostname) === targetHost ? 0 : -3)
    })
    try {
      return await new Promise<{ status: number; body?: unknown }>((resolve, reject) => {
        const req = net.request({
          url: target.toString(),
          method: 'GET',
          session: bootstrapSession,
          redirect: 'manual',
          credentials: 'omit',
          headers: { accept: 'application/json' },
        })
        let settled = false
        const done = (fn: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          fn()
        }
        const timer = setTimeout(() => {
          req.abort()
          done(() => reject(new Error('TLS CA bootstrap request timed out')))
        }, timeoutMs)
        timer.unref?.()
        req.on('redirect', () => {
          req.abort()
          done(() => reject(new Error('TLS CA bootstrap refused redirect')))
        })
        req.on('response', (res) => {
          const status = res.statusCode ?? 0
          const chunks: Buffer[] = []
          let total = 0
          res.on('data', (chunk: Buffer) => {
            total += chunk.length
            if (total > 512 * 1024) {
              req.abort()
              done(() => reject(new Error('TLS CA response exceeds size limit')))
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let body: unknown
            try {
              body = text === '' ? undefined : JSON.parse(text)
            } catch {
              body = undefined
            }
            done(() => resolve({ status, body }))
          })
          res.on('error', (err) => {
            done(() => reject(err))
          })
        })
        req.on('error', (err) => {
          done(() => reject(err))
        })
        req.end()
      })
    } finally {
      bootstrapSession.setCertificateVerifyProc(null)
      void bootstrapSession.clearStorageData().catch(() => undefined)
    }
  }

  const runDshPluginCommand = async (
    args: string[],
    targetHome: string,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<{ ok: boolean; output: string }> => {
    const desktopCliEntry = ext.activeRuntimeAnchor
      ? join(dirname(dirname(ext.activeRuntimeAnchor)), 'dsh-desktop-host', 'lib', 'cli.js')
      : ''
    const fallbackCliEntry = ext.activeRuntimeAnchor ? join(dirname(ext.activeRuntimeAnchor), 'lib', 'bin.js') : ''
    const cliEntry = desktopCliEntry && existsSync(desktopCliEntry) ? desktopCliEntry : fallbackCliEntry
    if (!cliEntry || !existsSync(cliEntry)) {
      return { ok: false, output: 'bundled dsh CLI entry is unavailable' }
    }
    const settings = settingsStore.loadSettings()
    const PLUGIN_CMD_ENV_ALLOWLIST = new Set([
      'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
      'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
      'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
      'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'USER', 'LOGNAME', 'SHELL',
      'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'GIT_SSL_CAINFO', 'SSH_AUTH_SOCK', 'PNPM_HOME',
      'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
      'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY',
    ])
    const baseEnv: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: targetHome,
      DSH_TELEMETRY_DISABLED: '1',
    }
    for (const [k, v] of Object.entries(process.env)) {
      const upper = k.toUpperCase()
      if (v !== undefined && (PLUGIN_CMD_ENV_ALLOWLIST.has(upper) || upper.startsWith('NPM_CONFIG_'))) {
        baseEnv[k] = v
      }
    }
    const guardPath = resolvePluginManagerGuardPath(import.meta.url, process.resourcesPath, app.isPackaged)
    if (guardPath !== undefined) baseEnv['DSH_PRO_PLUGIN_MANAGER_GUARD'] = guardPath
    else Reflect.deleteProperty(baseEnv, 'DSH_PRO_PLUGIN_MANAGER_GUARD')
    const netEnv = runtimeNetworkEnv({
      proxyMode: settings.networkProxyMode ?? 'system',
      proxyUrl: settings.networkProxyUrl,
      systemProxy: ext.resolvedSystemProxy,
      baseEnv,
    })
    const env: NodeJS.ProcessEnv = { ...baseEnv }
    for (const [key, value] of Object.entries(netEnv)) {
      if (value === undefined || value === null) Reflect.deleteProperty(env, key)
      else env[key] = String(value)
    }
    applyCaEnvToTarget(env)
    if (extraEnv !== undefined) {
      for (const [key, value] of Object.entries(extraEnv)) {
        if (value === undefined) Reflect.deleteProperty(env, key)
        else env[key] = value
      }
    }
    try {
      const { stdout, stderr } = await runExecFile(process.execPath, ['--expose-internals', cliEntry, ...args], {
        cwd: targetHome,
        env,
        timeout: 180_000,
        windowsHide: true,
      })
      return { ok: true, output: `${stdout}${stderr}` }
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string; killed?: boolean }
      const timeout = err.killed ? 'ETIMEDOUT ' : ''
      return { ok: false, output: timeout + `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}` }
    }
  }

  return {
    showNativePermissionBox,
    secretCodec,
    applyCaEnvToTarget,
    trialEnterpriseCas,
    applyEnterpriseTlsToSession,
    applyEnterpriseTlsToAllSessions,
    electronFetch,
    electronOmitCredsFetch,
    fetchTlsCaViaElectronSession,
    runDshPluginCommand,
  }
}
