import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import { posix } from 'node:path'
import { WEB_TICKET_HEADER } from '@dsmatrix/protocol'
import { cookies, redirect, sendJson } from '../http.ts'
import { workspaceForbiddenPage, workspaceWakePage } from '../pages.ts'
import { tenantBranding } from '../store.ts'
import { resolveWorkspaceTierSpec } from '../web-workspace-store.ts'
import { rewriteWorkspaceHtmlBranding } from './html-brand.ts'
import {
  acceptsHtml,
  AUTH_REQUIRED_HEADER,
  HOP_BY_HOP_HEADERS,
  HTTP_UPSTREAM_TIMEOUT_MS,
  parseConnectionNominatedHeaders,
  requestLang,
  rewriteSetCookieForWorkspace,
  stripWorkspaceRequestCookies,
  VNC_TICKET_HEADER,
  WEB_COOKIE,
  WORKSPACE_STATUS_HEADER,
  type WebProxyDeps,
} from './tickets.ts'
import type { WebProxyWorkspaceOps } from './workspace-ops.ts'

export function createAppHttpHandler(deps: WebProxyDeps, ops: WebProxyWorkspaceOps) {
  const { config, store, auth, workspaceStore, orchestrator } = deps
  const {
    getPublicUrl,
    appBusinessActivity,
    parseAppRoute,
    isCrossOriginRequest,
    isInvalidHost,
    ensureWorkspaceRunning,
    buildTicketFor,
    sendProxyError,
  } = ops
  // Dedicated non-keep-alive upstream agents prevent stale socket FIN races across
  // Linux docker-proxy / Docker Desktop host-gateway against dsh web's 5s keepAliveTimeout.
  const upstreamHttpAgent = new http.Agent({ keepAlive: false, maxSockets: 128 })
  const upstreamHttpsAgent = new https.Agent({
    keepAlive: false,
    maxSockets: 128,
    ...(config.tlsCaPem !== undefined ? { ca: config.tlsCaPem } : {}),
  })
  const closeHttpAgents = (): void => {
    upstreamHttpAgent.destroy()
    upstreamHttpsAgent.destroy()
  }

  async function handleAppHttpRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const parsed = parseAppRoute(url.pathname)
    if (parsed === null) {
      sendJson(res, 400, { error: 'bad_request' })
      return true
    }

    const pubUrl = getPublicUrl()
    const isHttps = pubUrl.protocol === 'https:'
    const externalHost = pubUrl.host.toLowerCase()

    if (isInvalidHost(req, pubUrl)) {
      if (acceptsHtml(req)) {
        sendProxyError(req, res, url, pubUrl, 400, 'invalid_host', {
          zhTitle: '请通过正式访问地址打开',
          enTitle: 'Open via the configured server address',
          zhMessage: `当前访问地址与管理员配置的服务端地址（${pubUrl.origin}）不一致，请点击下方按钮前往正式地址访问。`,
          enMessage: `The requested host does not match the configured server URL (${pubUrl.origin}). Use the official address below.`,
          actions: [{ zhLabel: '前往正式地址', enLabel: 'Open official address', href: `${pubUrl.origin}${url.pathname}${url.search}`, primary: true }],
        })
      } else {
        sendJson(res, 400, { error: 'invalid_host' })
      }
      return true
    }

    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD' && isCrossOriginRequest(req, pubUrl)) {
      sendJson(res, 403, { error: 'cross_site_request' })
      return true
    }

    // Rule 2: `/app/:workspaceId` without trailing slash → 308 Permanent Redirect to `/app/:workspaceId/`
    if (parsed.kind === 'no-slash') {
      const target = `/app/${encodeURIComponent(parsed.workspaceId)}/${url.search}`
      res.writeHead(308, { location: target, 'cache-control': 'no-store' })
      res.end()
      return true
    }

    const webCookie = cookies(req)[WEB_COOKIE]
    const sessionCheck = await auth.authenticateWeb(webCookie, { touch: true })
    if (sessionCheck.status !== 'ok') {
      if (acceptsHtml(req)) {
        const returnTo = url.pathname + url.search
        redirect(res, `/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`)
      } else {
        res.setHeader(AUTH_REQUIRED_HEADER, '1')
        sendJson(res, 401, { error: sessionCheck.code })
      }
      return true
    }

    const { person, sessionId } = sessionCheck
    const wsPolicy = deps.resolveWorkspacePolicy !== undefined
      ? await deps.resolveWorkspacePolicy(person)
      : undefined
    if (wsPolicy !== undefined && !wsPolicy.cloudExecutionEnabled) {
      if (acceptsHtml(req)) {
        const lang = requestLang(req, url)
        const tenant = await store.tenant({ fresh: true })
        const branding = tenantBranding(tenant)
        const html = workspaceForbiddenPage({
          organization: tenant.name,
          ...(branding !== undefined ? { branding } : {}),
          lang,
          host: pubUrl.host,
        })
        const body = Buffer.from(html, 'utf8')
        res.writeHead(403, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.byteLength),
          'content-security-policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
          'cache-control': 'no-store',
        })
        res.end(body)
      } else {
        sendJson(res, 403, { error: 'cloud_execution_disabled' })
      }
      return true
    }
    const defaultKind = wsPolicy?.defaultKind ?? 'web'
    const defaultTierSpec = resolveWorkspaceTierSpec(config, defaultKind)

    if (parsed.kind === 'root') {
      const ws = await workspaceStore.getOrCreateWorkspace(person.id, {
        memoryLimitBytes: defaultTierSpec.memoryLimitBytes,
        diskQuotaBytes: defaultTierSpec.diskQuotaBytes,
        workspaceKind: defaultKind,
      })
      redirect(res, `/app/${encodeURIComponent(ws.id)}/`)
      return true
    }

    const workspace = await workspaceStore.getWorkspace(parsed.workspaceId)
    if (workspace === undefined) {
      sendProxyError(req, res, url, pubUrl, 404, 'workspace_not_found', {
        zhTitle: '未找到云端工作区',
        enTitle: 'Cloud workspace not found',
        zhMessage: '该云端工作区不存在或已被删除，请重新打开云端工作区入口或联系管理员。',
        enMessage: 'This cloud workspace does not exist or has been removed. Reopen the cloud workspace portal or contact your administrator.',
        actions: [{ zhLabel: '返回我的云端工作区', enLabel: 'Open my cloud workspace', href: '/app/', primary: true }],
      })
      return true
    }
    if (workspace.user_id !== person.id) {
      sendProxyError(req, res, url, pubUrl, 403, 'workspace_forbidden', {
        zhTitle: '无权访问该云端工作区',
        enTitle: 'Access to cloud workspace denied',
        zhMessage: '该云端工作区属于其他成员。请返回个人云端工作区入口。',
        enMessage: 'This cloud workspace belongs to another member. Return to your own cloud workspace portal.',
        actions: [{ zhLabel: '返回我的云端工作区', enLabel: 'Open my cloud workspace', href: '/app/', primary: true }],
      })
      return true
    }

    if (workspace.pending_workspace_kind !== null && workspace.pending_workspace_kind !== undefined) {
      if (acceptsHtml(req)) {
        const lang = requestLang(req, url)
        const tenant = await store.tenant({ fresh: true })
        const branding = tenantBranding(tenant)
        const html = workspaceWakePage({
          workspaceId: workspace.id,
          organization: tenant.name,
          ...(branding !== undefined ? { branding } : {}),
          lang,
          host: pubUrl.host,
          escalatingTo: workspace.pending_workspace_kind,
        })
        const body = Buffer.from(html, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.byteLength),
          'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
          'cache-control': 'no-store',
        })
        res.end(body)
        return true
      }
      const containerStillDraining = workspace.status === 'running'
        && workspace.internal_endpoint !== null
        && workspace.internal_endpoint !== ''
      if (!containerStillDraining) {
        res.setHeader('retry-after', '2')
        res.setHeader(WORKSPACE_STATUS_HEADER, 'escalating')
        sendJson(res, 503, { error: 'workspace_escalating', pendingWorkspaceKind: workspace.pending_workspace_kind })
        return true
      }
    }

    if (workspace.status !== 'running' || workspace.internal_endpoint === null || workspace.internal_endpoint === '') {
      if (orchestrator === undefined) {
        sendProxyError(req, res, url, pubUrl, 503, 'orchestrator_not_configured', {
          zhTitle: '云端工作区服务暂不可用',
          enTitle: 'Cloud workspace service unavailable',
          zhMessage: '服务端尚未启用云端工作区编排服务，请联系管理员检查配置。',
          enMessage: 'Cloud workspace orchestration is not configured on this server. Contact your administrator.',
          actions: [
            { zhLabel: '重试', enLabel: 'Retry', href: url.pathname + url.search, primary: true },
            { zhLabel: '前往客户端下载', enLabel: 'Download desktop client', href: '/download' },
          ],
        })
        return true
      }
      // Trigger asynchronous wake-up without blocking HTML wake page.
      void ensureWorkspaceRunning(workspace).catch((err: unknown) => {
        console.warn('[web-proxy] workspace wake failed:', workspace.id, err)
      })
      if (acceptsHtml(req)) {
        const lang = requestLang(req, url)
        const tenant = await store.tenant({ fresh: true })
        const branding = tenantBranding(tenant)
        const html = workspaceWakePage({
          workspaceId: workspace.id,
          organization: tenant.name,
          ...(branding !== undefined ? { branding } : {}),
          lang,
          host: pubUrl.host,
        })
        const body = Buffer.from(html, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.byteLength),
          'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
          'cache-control': 'no-store',
        })
        res.end(body)
      } else {
        res.setHeader('retry-after', '2')
        res.setHeader(WORKSPACE_STATUS_HEADER, 'starting')
        sendJson(res, 503, { error: 'workspace_starting', status: workspace.status })
      }
      return true
    }

    let endpointUrl: URL
    let upstreamTarget: URL
    try {
      endpointUrl = new URL(workspace.internal_endpoint)
      upstreamTarget = new URL(parsed.strippedPath + url.search, endpointUrl)
    } catch {
      sendProxyError(req, res, url, pubUrl, 502, 'invalid_workspace_endpoint', {
        zhTitle: '云端工作区连接异常',
        enTitle: 'Cloud workspace connection error',
        zhMessage: '云端工作区地址配置异常，请稍后重试或联系管理员。',
        enMessage: 'The cloud workspace endpoint is invalid. Try again later or contact your administrator.',
        actions: [
          { zhLabel: '重试', enLabel: 'Retry', href: url.pathname + url.search, primary: true },
          { zhLabel: '前往客户端下载', enLabel: 'Download desktop client', href: '/download' },
        ],
      })
      return true
    }
    if (upstreamTarget.origin !== endpointUrl.origin) {
      sendProxyError(req, res, url, pubUrl, 400, 'invalid_workspace_path', {
        zhTitle: '请求路径无效',
        enTitle: 'Invalid request path',
        zhMessage: '当前访问路径无效，请返回云端工作区首页重试。',
        enMessage: 'The requested path is invalid. Return to your cloud workspace home page and try again.',
        actions: [{ zhLabel: '返回云端工作区首页', enLabel: 'Return to workspace home', href: '/app/', primary: true }],
      })
      return true
    }

    appBusinessActivity.set(workspace.id, Date.now())
    void workspaceStore.touchWorkspaceActivity(workspace.id).catch(() => undefined)

    // Rule 1, 3, 6: strip `/app/:workspaceId`, forward Host, strip spoofed ticket & server auth cookies, inject signed ticket, rewrite Set-Cookie.
    const normalizedPath = posix.normalize(parsed.strippedPath)
    const isWorkspaceRootPath = normalizedPath === '/' || normalizedPath === '/index.html' || normalizedPath === '/preview.html'
    const isWorkspaceRootGet = method === 'GET' && isWorkspaceRootPath
    const isWorkspaceRootHead = method === 'HEAD' && isWorkspaceRootPath
    const forwardHeaders: Record<string, string | string[]> = {}
    const connNominated = parseConnectionNominatedHeaders(req.headers['connection'])
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(lower) || connNominated.has(lower)) continue
      if (lower === WEB_TICKET_HEADER || lower === VNC_TICKET_HEADER) continue
      if (lower === 'x-forwarded-proto' || lower === 'x-forwarded-prefix' || lower === 'x-forwarded-for') continue
      if ((isWorkspaceRootGet || isWorkspaceRootHead) && (lower === 'if-none-match' || lower === 'if-modified-since')) continue
      if (isWorkspaceRootGet && lower === 'accept-encoding') continue
      if (lower === 'cookie') {
        const cleaned = stripWorkspaceRequestCookies(value)
        if (cleaned !== undefined) forwardHeaders['cookie'] = cleaned
        continue
      }
      forwardHeaders[lower] = value
    }
    if (isWorkspaceRootGet) {
      forwardHeaders['accept-encoding'] = 'identity'
    }
    forwardHeaders['host'] = externalHost
    forwardHeaders['connection'] = 'close'
    forwardHeaders[WEB_TICKET_HEADER] = buildTicketFor(workspace.id, person, sessionId)
    forwardHeaders['x-forwarded-proto'] = isHttps ? 'https' : 'http'
    forwardHeaders['x-forwarded-prefix'] = `/app/${encodeURIComponent(workspace.id)}`

    if (res.destroyed || res.writableEnded) return true

    const hasNoDeclaredBody = req.headers['transfer-encoding'] === undefined
      && (req.headers['content-length'] === '0'
        || ((method === 'GET' || method === 'HEAD') && req.headers['content-length'] === undefined))
    const isBodylessRequest = req.readableEnded || hasNoDeclaredBody
    const canRetryTransient = (method === 'GET' || method === 'HEAD') && isBodylessRequest
    const isUpstreamHttps = upstreamTarget.protocol === 'https:'
    const sendUnreachable502 = (): void => {
      sendProxyError(req, res, url, pubUrl, 502, 'workspace_unreachable', {
        zhTitle: '暂时无法连接云端工作区',
        enTitle: 'Cloud workspace unreachable',
        zhMessage: '云端工作区正在重启或暂时不可达，请稍候刷新重试；如持续出现请联系管理员。',
        enMessage: 'Your cloud workspace is restarting or temporarily unreachable. Refresh shortly or contact your administrator if the issue persists.',
        actions: [
          { zhLabel: '重试', enLabel: 'Retry', href: url.pathname + url.search, primary: true },
          { zhLabel: '前往客户端下载', enLabel: 'Download desktop client', href: '/download' },
        ],
      })
    }

    await new Promise<void>((resolveProxy) => {
      let settled = false
      let clientAborted = false
      let retryTimer: ReturnType<typeof setTimeout> | undefined
      let activeUpstreamReq: http.ClientRequest | undefined
      const onClientAborted = (): void => {
        clientAborted = true
        activeUpstreamReq?.destroy()
        done()
      }
      const onResClose = (): void => {
        if (!res.writableEnded) {
          clientAborted = true
          activeUpstreamReq?.destroy()
          done()
        }
      }
      const done = (): void => {
        if (!settled) {
          settled = true
          if (retryTimer !== undefined) {
            clearTimeout(retryTimer)
            retryTimer = undefined
          }
          req.off('aborted', onClientAborted)
          res.off('close', onResClose)
          resolveProxy()
        }
      }
      req.once('aborted', onClientAborted)
      res.once('close', onResClose)

      const startUpstreamAttempt = (attempt: number): void => {
        if (settled || clientAborted || res.destroyed || res.writableEnded) {
          done()
          return
        }
        let handledUpstream401 = false
        let responseReceived = false
        let htmlResponseEnded = false
        const requestFn = isUpstreamHttps ? https.request : http.request
        const upstreamReq = requestFn({
          protocol: upstreamTarget.protocol,
          hostname: upstreamTarget.hostname,
          port: upstreamTarget.port,
          method: req.method,
          path: upstreamTarget.pathname + upstreamTarget.search,
          headers: forwardHeaders,
          agent: isUpstreamHttps ? upstreamHttpsAgent : upstreamHttpAgent,
          timeout: HTTP_UPSTREAM_TIMEOUT_MS,
        }, (upstreamRes) => {
        responseReceived = true
        const upstreamStatus = upstreamRes.statusCode ?? 502
        if (upstreamStatus === 401 && acceptsHtml(req)) {
          handledUpstream401 = true
          req.unpipe(upstreamReq)
          upstreamReq.destroy()
          upstreamRes.once('error', () => undefined)
          upstreamRes.destroy()
          void auth.authenticateWeb(webCookie, { touch: false }).then((recheck) => {
            if (res.headersSent || res.destroyed) {
              done()
              return
            }
            if (recheck.status !== 'ok') {
              const returnTo = url.pathname + url.search
              redirect(res, `/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`)
            } else {
              sendProxyError(req, res, url, pubUrl, 401, 'workspace_unauthorized', {
                zhTitle: '云端工作区身份校验未通过',
                enTitle: 'Cloud workspace authentication failed',
                zhMessage: '当前云端工作区会话凭证未通过校验，请刷新页面或重新登录后重试；如持续出现请联系管理员。',
                enMessage: 'Your cloud workspace session credentials could not be verified. Refresh or sign in again, or contact your administrator if this persists.',
                actions: [
                  { zhLabel: '重新登录', enLabel: 'Sign in again', href: `/v1/auth/web-login?returnTo=${encodeURIComponent(url.pathname + url.search)}`, primary: true },
                ],
              })
            }
            done()
          }, () => {
            if (!res.headersSent && !res.destroyed) {
              sendProxyError(req, res, url, pubUrl, 401, 'workspace_unauthorized', {
                zhTitle: '云端工作区身份校验未通过',
                enTitle: 'Cloud workspace authentication failed',
                zhMessage: '当前云端工作区会话凭证未通过校验，请刷新页面或重新登录后重试；如持续出现请联系管理员。',
                enMessage: 'Your cloud workspace session credentials could not be verified. Refresh or sign in again, or contact your administrator if this persists.',
                actions: [
                  { zhLabel: '重新登录', enLabel: 'Sign in again', href: `/v1/auth/web-login?returnTo=${encodeURIComponent(url.pathname + url.search)}`, primary: true },
                ],
              })
            }
            done()
          })
          return
        }
        const STRIPPED_UPSTREAM_RESPONSE_HEADERS = new Set([
          'x-frame-options',
          'x-content-type-options',
          'strict-transport-security',
          'referrer-policy',
          'permissions-policy',
          'cross-origin-opener-policy',
          'cross-origin-resource-policy',
          'server',
          'x-powered-by',
          'access-control-allow-origin',
          'access-control-allow-credentials',
          'access-control-allow-methods',
          'access-control-allow-headers',
        ])
        const PROTECTED_RESPONSE_HEADERS = new Set([
          'content-type',
          'content-length',
          'content-encoding',
          'set-cookie',
          'location',
          'etag',
          'last-modified',
        ])
        const upstreamConnNominated = parseConnectionNominatedHeaders(upstreamRes.headers['connection'])
        const outHeaders: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue
          const lower = k.toLowerCase()
          if (
            HOP_BY_HOP_HEADERS.has(lower)
            || (upstreamConnNominated.has(lower) && !PROTECTED_RESPONSE_HEADERS.has(lower))
            || lower === AUTH_REQUIRED_HEADER
            || lower === WORKSPACE_STATUS_HEADER
            || STRIPPED_UPSTREAM_RESPONSE_HEADERS.has(lower)
          ) continue
          if (lower === 'set-cookie') {
            const list = Array.isArray(v) ? v : [v]
            const rewritten = list
              .map((item) => rewriteSetCookieForWorkspace(item, workspace.id, isHttps))
              .filter((item): item is string => item !== null)
            if (rewritten.length > 0) outHeaders['set-cookie'] = rewritten
          } else {
            outHeaders[lower] = v
          }
        }
        // Hosted web workspaces need their own framing/popup/media policies while still blocking external clickjacking.
        if (outHeaders['content-security-policy'] === undefined) {
          res.removeHeader('content-security-policy')
        }
        res.removeHeader('permissions-policy')
        res.removeHeader('cross-origin-opener-policy')
        res.removeHeader('cross-origin-resource-policy')
        res.setHeader('x-frame-options', 'SAMEORIGIN')

        const rawContentType = outHeaders['content-type']
        const contentTypeStr = Array.isArray(rawContentType) ? rawContentType.join(';') : (rawContentType ?? '')
        const isHtmlResponse = /\btext\/html\b/iu.test(contentTypeStr)
        const rawEncoding = outHeaders['content-encoding']
        const encodingStr = (Array.isArray(rawEncoding) ? rawEncoding.join(',') : (rawEncoding ?? '')).trim().toLowerCase()
        const MAX_REWRITE_HTML_BYTES = 256 * 1024
        const rawDeclaredLen = outHeaders['content-length']
        const declaredLenStr = Array.isArray(rawDeclaredLen) ? rawDeclaredLen[0] : rawDeclaredLen
        const declaredLen = typeof declaredLenStr === 'string' && /^\d+$/u.test(declaredLenStr.trim())
          ? Number.parseInt(declaredLenStr.trim(), 10)
          : undefined

        if (isWorkspaceRootHead && upstreamStatus === 200 && isHtmlResponse) {
          delete outHeaders['etag']
          delete outHeaders['last-modified']
          delete outHeaders['content-length']
          outHeaders['cache-control'] = 'no-store'
        }

        const shouldRewriteHtml = isWorkspaceRootGet
          && upstreamStatus === 200
          && isHtmlResponse
          && (encodingStr === '' || encodingStr === 'identity')
          && (declaredLen === undefined || declaredLen <= MAX_REWRITE_HTML_BYTES)

        if (!shouldRewriteHtml) {
          if (res.destroyed || res.writableEnded) {
            upstreamRes.destroy()
            done()
            return
          }
          let streamEnded = false
          res.writeHead(upstreamStatus, outHeaders)
          upstreamRes.pipe(res)
          upstreamRes.once('end', () => {
            streamEnded = true
            done()
          })
          upstreamRes.once('error', () => {
            if (!res.writableEnded && !res.destroyed) res.destroy()
            done()
          })
          upstreamRes.once('close', () => {
            if (streamEnded) return
            if (!res.writableEnded && !res.destroyed) res.destroy()
            done()
          })
          return
        }

        const htmlChunks: Buffer[] = []
        let totalHtmlBytes = 0
        let switchedToPipe = false
        let htmlEnded = false

        const onHtmlData = (chunk: Buffer | string): void => {
          if (res.destroyed || res.writableEnded) {
            htmlChunks.length = 0
            upstreamRes.off('data', onHtmlData)
            upstreamRes.off('end', onHtmlEnd)
            upstreamRes.destroy()
            done()
            return
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          totalHtmlBytes += buf.byteLength
          if (totalHtmlBytes > MAX_REWRITE_HTML_BYTES) {
            switchedToPipe = true
            upstreamRes.off('data', onHtmlData)
            upstreamRes.off('end', onHtmlEnd)
            htmlChunks.push(buf)
            const merged = Buffer.concat(htmlChunks)
            htmlChunks.length = 0
            res.writeHead(upstreamStatus, outHeaders)
            const ok = res.write(merged)
            upstreamRes.once('end', () => {
              htmlEnded = true
              done()
            })
            if (!ok) {
              upstreamRes.pause()
              res.once('drain', () => {
                if (!res.destroyed && !res.writableEnded) upstreamRes.pipe(res)
              })
            } else {
              upstreamRes.pipe(res)
            }
            return
          }
          htmlChunks.push(buf)
        }

        const onHtmlEnd = (): void => {
          if (switchedToPipe) return
          htmlEnded = true
          htmlResponseEnded = true
          upstreamReq.setTimeout(0)
          if (res.destroyed || res.writableEnded) {
            htmlChunks.length = 0
            done()
            return
          }
          void (async () => {
            if (res.headersSent || res.destroyed || res.writableEnded) return
            const tenant = await store.tenant({ fresh: true })
            const branding = tenantBranding(tenant)
            const rewritten = rewriteWorkspaceHtmlBranding(Buffer.concat(htmlChunks).toString('utf8'), branding, tenant.name, tenant.config_revision)
            const outBuf = Buffer.from(rewritten, 'utf8')
            delete outHeaders['etag']
            delete outHeaders['last-modified']
            outHeaders['cache-control'] = 'no-store'
            outHeaders['content-length'] = String(outBuf.byteLength)
            if (res.headersSent || res.destroyed || res.writableEnded) return
            res.writeHead(upstreamStatus, outHeaders)
            res.end(outBuf)
          })().catch(() => {
            if (!res.headersSent && !res.destroyed && !res.writableEnded) {
              const fallback = Buffer.concat(htmlChunks)
              delete outHeaders['etag']
              delete outHeaders['last-modified']
              outHeaders['cache-control'] = 'no-store'
              outHeaders['content-length'] = String(fallback.byteLength)
              const writeFallback = (): void => {
                res.writeHead(upstreamStatus, outHeaders)
                res.end(fallback)
              }
              try {
                writeFallback()
              } catch (_fallbackWriteErr) {
                // Socket closed concurrently while writing fallback response.
              }
            }
          }).finally(() => {
            htmlChunks.length = 0
            done()
          })
        }

        const onHtmlAbort = (): void => {
          if (htmlEnded) return
          htmlChunks.length = 0
          if (res.writableEnded || res.destroyed) {
            done()
            return
          }
          if (!res.headersSent) {
            sendUnreachable502()
          } else {
            res.destroy()
          }
          done()
        }

        upstreamRes.on('data', onHtmlData)
        upstreamRes.once('end', onHtmlEnd)
        upstreamRes.once('error', onHtmlAbort)
        upstreamRes.once('close', onHtmlAbort)
        })

        activeUpstreamReq = upstreamReq

        upstreamReq.once('timeout', () => {
          upstreamReq.destroy(new Error('upstream_timeout'))
        })

        upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
          if (handledUpstream401 || settled || htmlResponseEnded) return
          const isTransientReset = err.code === 'ECONNRESET' || err.code === 'EPIPE'
          if (canRetryTransient && attempt === 0 && !responseReceived && isTransientReset && !clientAborted && !res.headersSent && !res.destroyed) {
            retryTimer = setTimeout(() => {
              retryTimer = undefined
              startUpstreamAttempt(1)
            }, 100)
            retryTimer.unref()
            return
          }
          console.warn('[web-proxy] upstream request failed', {
            workspaceId: workspace.id,
            method,
            path: parsed.strippedPath,
            code: err.code ?? 'UNKNOWN',
            message: err.message,
          })
          if (err.code === 'ECONNREFUSED') {
            void workspaceStore.updateWorkspace(workspace.id, {
              status: 'sleeping',
              internalEndpoint: null,
              vncInternalEndpoint: null,
              expectedStatus: 'running',
              requireNoPendingEscalation: true,
            }).catch(() => undefined)
          }
          if (!res.headersSent && !res.destroyed && !res.writableEnded) {
            sendUnreachable502()
          } else if (!res.destroyed) {
            res.destroy()
          }
          done()
        })

        if (isBodylessRequest) {
          req.resume()
          upstreamReq.end()
        } else {
          req.pipe(upstreamReq)
        }
      }

      startUpstreamAttempt(0)
    })
    return true
  }

  return { handleAppHttpRequest, closeHttpAgents }
}
