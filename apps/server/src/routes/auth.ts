import type { AppContext } from '../app-context.ts'
import { AUTH_AUDIENCE_COOKIE, AUTH_FLOW_COOKIE, CONSOLE_COOKIE, passwordFormErrorText, requestLang, safeAppReturnTo, SERVER_VERSION, str } from '../app-helpers.ts'
import type { Auth } from '../auth.ts'
import { sha256 } from '../crypto.ts'
import { cookies, HttpError, readForm, readJsonObject, redirect, type Router, sendHtml, sendJson, setCookie } from '../http.ts'
import { changePasswordPage, messagePage, signInPage, WORKSPACE_WAKE_CSS, WORKSPACE_WAKE_POLL_SCRIPT } from '../pages.ts'
import { PasswordQueueFullError } from '../password.ts'
import { passwordLoginModeOf, tenantBranding } from '../store.ts'
import { WEB_COOKIE } from '../web-proxy.ts'
import { API, type WebWorkspaceKind } from '@dsmatrix/protocol'

export function registerAuthRoutes(router: Router, app: AppContext): void {
  const { config, revisionNotifier, store, auth, webWorkspaceStore, webProxy, host, secureCookies, finishLogin } = app
  const { checkAuthLoginRateLimit, checkAuthTokenRateLimit, checkDeviceCodeRateLimit, assertFlowCookie, hasActiveAdmin, optionalAdmin, discardLoginFlow } = app.guards

  router.get('/v1/auth/start/:idp', async (ctx) => {
    const flowId = ctx.url.searchParams.get('flow') ?? ''
    assertFlowCookie(ctx, flowId)
    redirect(ctx.res, await auth.redirectTo(ctx.params['idp'] ?? '', await auth.flow(flowId)))
  })

  router.post('/v1/auth/device/decision', async (ctx) => {
    const form = await readForm(ctx.req)
    const flowId = form.get('flow') ?? ''
    assertFlowCookie(ctx, flowId)
    const current = await auth.flow(flowId)
    if (current.kind !== 'device' || current.code_challenge !== 'confirm' || current.client_redirect === null || current.client_state === null) {
      throw new HttpError(400, 'login_state')
    }
    const person = await store.user(current.client_redirect)
    if (person === undefined || person.status !== 'active' || person.account_kind !== 'human') {
      throw new HttpError(403, 'user_disabled')
    }
    const approve = form.get('decision') === 'approve'
    await auth.completeDeviceCode(current.client_state, person, approve, current.id)
    setCookie(ctx.res, AUTH_FLOW_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    const lang = requestLang(ctx.req, ctx.url)
    const zh = lang === 'zh'
    sendHtml(ctx.res, 200, messagePage(
      lang,
      approve ? (zh ? '设备授权成功' : 'Device authorized') : (zh ? '已拒绝设备授权' : 'Device authorization denied'),
      approve
        ? (zh ? '终端已获授权，你可以关闭此页面并返回命令行继续操作。' : 'Your terminal device is now authorized. You may close this tab and return to the CLI.')
        : (zh ? '已拒绝该终端的登录请求。' : 'You denied the terminal sign-in request.'),
      host(),
    ))
  })

  router.post(API.deviceCode, async ({ req, res }) => {
    checkDeviceCodeRateLimit(req)
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    let clientId = ''
    if (contentType.includes('application/json')) {
      const body = await readJsonObject(req)
      clientId = typeof body['client_id'] === 'string' ? body['client_id'] : ''
    } else {
      const form = await readForm(req)
      clientId = form.get('client_id') ?? ''
    }
    sendJson(res, 200, await auth.startDeviceCode(clientId))
  })

  router.get('/v1/auth/web-login', async (ctx) => {
    checkAuthTokenRateLimit(ctx.req)
    const lang = requestLang(ctx.req, ctx.url)
    const returnTo = safeAppReturnTo(ctx.url.searchParams.get('returnTo'))
    const existing = await auth.authenticateWeb(cookies(ctx.req)[WEB_COOKIE], { touch: false })
    if (existing.status === 'ok') {
      redirect(ctx.res, returnTo)
      return
    }
    setCookie(ctx.res, AUTH_AUDIENCE_COOKIE, 'client', { secure: secureCookies, maxAge: 600 })
    const flow = await auth.startFlow('web_app', { redirect: returnTo, state: '', challenge: '' })
    setCookie(ctx.res, AUTH_FLOW_COOKIE, sha256(flow.id), { secure: secureCookies, maxAge: 600 })
    const tenant = await store.tenant()
    const branding = tenantBranding(tenant)
    const passwordMode = passwordLoginModeOf(tenant)
    const passwordLogin = passwordMode === 'all'
    const methods = auth.signInMethods(passwordMode, 'client')
    if (methods.length === 1 && methods[0] !== undefined && methods[0].id !== 'dev' && methods[0].id !== 'password') {
      redirect(ctx.res, await auth.redirectTo(methods[0].id, flow))
      return
    }
    sendHtml(ctx.res, 200, signInPage({
      organization: tenant.name,
      ...branding !== undefined && { branding },
      flowId: flow.id,
      methods,
      devLogin: config.devLogin,
      passwordLogin,
      audience: 'web_app',
      lang,
      host: host(),
    }))
  })

  router.get('/v1/web/wake.css', ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(WORKSPACE_WAKE_CSS)
  })

  router.get('/v1/web/wake-poll.js', ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(WORKSPACE_WAKE_POLL_SCRIPT)
  })

  router.get('/v1/web/workspaces/:id/status', async (ctx) => {
    const sessionCheck = await auth.authenticateWeb(cookies(ctx.req)[WEB_COOKIE], { touch: true })
    if (sessionCheck.status !== 'ok') throw new HttpError(401, sessionCheck.code)
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    if (ws.user_id !== sessionCheck.person.id) throw new HttpError(403, 'workspace_forbidden')
    const wsKind: WebWorkspaceKind = ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
    const pendingKind: WebWorkspaceKind | null = ws.pending_workspace_kind === 'virtual_desktop' || ws.pending_workspace_kind === 'web'
      ? ws.pending_workspace_kind
      : null
    const wakeError = ws.status !== 'running' ? webProxy.getLastWakeError(ws.id) : undefined
    sendJson(ctx.res, 200, {
      id: ws.id,
      status: wakeError !== undefined ? 'error' : ws.status,
      ...(wakeError !== undefined ? { error: wakeError } : {}),
      workspaceKind: wsKind,
      pendingWorkspaceKind: pendingKind,
      ready: ws.status === 'running' && pendingKind === null && ws.internal_endpoint !== null && ws.internal_endpoint !== '',
      appUrl: `${new URL(config.publicUrl).origin}/app/${encodeURIComponent(ws.id)}/`,
      updatedAt: new Date(Number(ws.updated_at)).toISOString(),
    })
  })

  router.get('/v1/auth/:idp/callback', async (ctx) => {
    assertFlowCookie(ctx, ctx.url.searchParams.get('state') ?? '')
    await finishLogin(ctx, await auth.callback(ctx.params['idp'] ?? '', ctx.url.searchParams))
  })

  router.post('/v1/auth/dev', async (ctx) => {
    checkAuthLoginRateLimit(ctx.req)
    const form = await readForm(ctx.req)
    await finishLogin(ctx, await auth.devLogin(form.get('flow') ?? '', str(form.get('email'), 'email')), { closeBootstrap: false })
  })

  router.post('/v1/auth/password', async (ctx) => {
    checkAuthLoginRateLimit(ctx.req)
    const form = await readForm(ctx.req)
    const flowId = form.get('flow') ?? ''
    assertFlowCookie(ctx, flowId)
    const email = form.get('email') ?? ''
    const password = form.get('password') ?? ''
    let result: Awaited<ReturnType<Auth['passwordLogin']>>
    const ac = new AbortController()
    const onClose = (): void => { if (!ctx.res.writableEnded) ac.abort() }
    ctx.req.once('close', onClose)
    try {
      result = await auth.passwordLogin(flowId, email, password, ac.signal)
    } catch (error) {
      if (error instanceof PasswordQueueFullError) {
        throw new HttpError(503, 'password_auth_overloaded', 'Too many concurrent sign-in requests. Please try again shortly.')
      }
      throw error
    } finally {
      ctx.req.off('close', onClose)
    }
    const lang = requestLang(ctx.req, ctx.url)
    if (result.kind === 'retry') {
      const tenant = await store.tenant()
      const branding = tenantBranding(tenant)
      const passwordMode = passwordLoginModeOf(tenant)
      const passwordLogin = result.flow.kind === 'console' ? passwordMode !== 'off' : passwordMode === 'all'
      sendHtml(ctx.res, 401, signInPage({
        organization: tenant.name,
        ...branding !== undefined && { branding },
        flowId: result.flow.id,
        methods: auth.signInMethods(passwordMode, result.flow.kind === 'console' ? 'console' : 'client'),
        devLogin: config.devLogin,
        passwordLogin,
        audience: result.flow.kind,
        lang,
        host: host(),
        emailValue: result.email,
        errorMessage: passwordFormErrorText(lang, result.errorCode, result.lockedMinutes),
      }), { allowLoopbackFormRedirect: result.flow.kind === 'client' })
      return
    }
    if (result.kind === 'must_change_password') {
      const branding = tenantBranding(await store.tenant())
      sendHtml(ctx.res, 200, changePasswordPage({
        flowId: result.flow.id,
        email: result.person.email ?? email,
        ...branding !== undefined && { branding },
        lang,
        host: host(),
      }), { allowLoopbackFormRedirect: result.flow.kind === 'client' })
      return
    }
    if (result.kind === 'refused') {
      await finishLogin(ctx, { flow: result.flow, errorCode: result.errorCode })
      return
    }
    await finishLogin(ctx, { flow: result.flow, person: result.person })
  })

  router.post('/v1/auth/password/change', async (ctx) => {
    checkAuthLoginRateLimit(ctx.req)
    const form = await readForm(ctx.req)
    const flowId = form.get('flow') ?? ''
    assertFlowCookie(ctx, flowId)
    const newPassword = form.get('new_password') ?? ''
    const confirmPassword = form.get('confirm_password') ?? ''
    const result = await auth.completePasswordChange(flowId, newPassword, confirmPassword)
    if (result.kind === 'retry') {
      const lang = requestLang(ctx.req, ctx.url)
      const branding = tenantBranding(await store.tenant())
      sendHtml(ctx.res, 400, changePasswordPage({
        flowId: result.flow.id,
        email: result.person.email ?? '',
        ...branding !== undefined && { branding },
        lang,
        host: host(),
        errorMessage: passwordFormErrorText(lang, result.errorCode),
      }), { allowLoopbackFormRedirect: result.flow.kind === 'client' })
      return
    }
    await finishLogin(ctx, { flow: result.flow, person: result.person })
  })

  router.post(API.token, async ({ req, res }) => {
    checkAuthTokenRateLimit(req)
    sendJson(res, 200, await auth.token(await readForm(req)))
  })

  router.get('/admin/login', async ({ req, res, url }) => {
    checkAuthTokenRateLimit(req)
    const lang = requestLang(req, url)
    setCookie(res, AUTH_AUDIENCE_COOKIE, 'console', { secure: secureCookies, maxAge: 600 })
    const flow = await auth.startFlow('console')
    setCookie(res, AUTH_FLOW_COOKIE, sha256(flow.id), { secure: secureCookies, maxAge: 600 })
    const tenant = await store.tenant()
    const passwordMode = passwordLoginModeOf(tenant)
    const passwordLogin = passwordMode !== 'off'
    const methods = auth.signInMethods(passwordMode, 'console')
    const requestedIdp = url.searchParams.get('idp') ?? ''
    if (requestedIdp !== '' && requestedIdp !== 'dev' && requestedIdp !== 'password' && methods.some(method => method.id === requestedIdp)) {
      redirect(res, await auth.redirectTo(requestedIdp, flow))
      return
    }
    if (requestedIdp === '' && methods.length === 1 && methods[0] !== undefined && methods[0].id !== 'dev' && methods[0].id !== 'password') {
      redirect(res, await auth.redirectTo(methods[0].id, flow))
      return
    }
    const preferredMethod = requestedIdp === 'password' || requestedIdp === 'dev' ? requestedIdp : undefined
    const branding = tenantBranding(tenant)
    sendHtml(res, 200, signInPage({ organization: tenant.name, ...branding !== undefined && { branding }, flowId: flow.id, methods, devLogin: config.devLogin, passwordLogin, audience: 'console', lang, host: host(), ...preferredMethod !== undefined && { preferredMethod } }))
  })

  router.get('/admin/api/bootstrap', async (ctx) => {
    const [open, hasAdmin, tenant, { admin: current }] = await Promise.all([
      auth.bootstrapOpen(), hasActiveAdmin(), store.tenant(), optionalAdmin(ctx, false),
    ])
    const passwordLoginMode = passwordLoginModeOf(tenant)
    sendJson(ctx.res, 200, {
      open,
      hasAdmin,
      authenticated: current !== undefined,
      serverVersion: SERVER_VERSION,
      organization: { name: tenant.name },
      passwordLoginMode,
      devLogin: config.devLogin,
      signIn: auth.signInMethods(passwordLoginMode, 'console'),
    })
  })

  router.post('/admin/api/login/password', async (ctx) => {
    checkAuthLoginRateLimit(ctx.req)
    const body = await readJsonObject(ctx.req)
    const email = typeof body['email'] === 'string' ? body['email'] : ''
    const password = typeof body['password'] === 'string' ? body['password'] : ''
    const tenant = await store.tenant()
    if (passwordLoginModeOf(tenant) === 'off') {
      throw new HttpError(403, 'password_login_disabled', 'Password sign-in is disabled for this organisation.')
    }
    if (email.trim() === '' || password === '') {
      sendJson(ctx.res, 401, { error: 'invalid_credentials' })
      return
    }
    const flow = await auth.startFlow('console')
    let result: Awaited<ReturnType<Auth['passwordLogin']>>
    const ac = new AbortController()
    const onClose = (): void => { if (!ctx.res.writableEnded) ac.abort() }
    ctx.req.once('close', onClose)
    try {
      result = await auth.passwordLogin(flow.id, email, password, ac.signal)
    } catch (error) {
      await discardLoginFlow(flow.id)
      if (error instanceof PasswordQueueFullError) {
        throw new HttpError(503, 'password_auth_overloaded', 'Too many concurrent sign-in requests. Please try again shortly.')
      }
      throw error
    } finally {
      ctx.req.off('close', onClose)
    }
    if (result.kind === 'retry') {
      await discardLoginFlow(flow.id)
      const status = result.errorCode === 'account_locked' ? 429 : 401
      sendJson(ctx.res, status, {
        error: result.errorCode,
        ...result.lockedMinutes !== undefined && { lockedMinutes: result.lockedMinutes },
      })
      return
    }
    if (result.kind === 'must_change_password') {
      setCookie(ctx.res, AUTH_FLOW_COOKIE, sha256(result.flow.id), { secure: secureCookies, maxAge: 600 })
      sendJson(ctx.res, 200, { status: 'must_change_password', flowId: result.flow.id, email: result.person.email ?? email.trim().toLowerCase() })
      return
    }
    if (result.kind === 'refused') {
      await discardLoginFlow(flow.id)
      throw new HttpError(403, result.errorCode)
    }
    let cookie: string
    try {
      cookie = await auth.consoleSession(result.person, result.flow.id, { closeBootstrap: true })
    } catch (error) {
      await discardLoginFlow(flow.id)
      throw error
    }
    setCookie(ctx.res, AUTH_FLOW_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    setCookie(ctx.res, CONSOLE_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
    sendJson(ctx.res, 200, { status: 'ok' })
  })

  router.post('/admin/api/login/password/change', async (ctx) => {
    checkAuthLoginRateLimit(ctx.req)
    const body = await readJsonObject(ctx.req)
    const flowId = typeof body['flowId'] === 'string' ? body['flowId'] : ''
    assertFlowCookie(ctx, flowId)
    const newPassword = typeof body['newPassword'] === 'string' ? body['newPassword'] : ''
    const confirmPassword = typeof body['confirmPassword'] === 'string' ? body['confirmPassword'] : ''
    const result = await auth.completePasswordChange(flowId, newPassword, confirmPassword, 'console')
    if (result.kind === 'retry') {
      sendJson(ctx.res, 400, { error: result.errorCode })
      return
    }
    const cookie = await auth.consoleSession(result.person, result.flow.id, { closeBootstrap: true })
    setCookie(ctx.res, AUTH_FLOW_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    setCookie(ctx.res, CONSOLE_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
    sendJson(ctx.res, 200, { status: 'ok' })
  })

  router.post('/admin/api/login/dev', async (ctx) => {
    checkAuthLoginRateLimit(ctx.req)
    if (!config.devLogin) throw new HttpError(404, 'not_found')
    const body = await readJsonObject(ctx.req)
    const email = str(body['email'], 'email')
    const flow = await auth.startFlow('console')
    let done: Awaited<ReturnType<Auth['devLogin']>>
    let cookie: string
    try {
      done = await auth.devLogin(flow.id, email)
      if ('errorCode' in done) {
        throw new HttpError(403, done.errorCode)
      }
      cookie = await auth.consoleSession(done.person, done.flow.id, { closeBootstrap: false })
    } catch (error) {
      await discardLoginFlow(flow.id)
      throw error
    }
    setCookie(ctx.res, CONSOLE_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
    sendJson(ctx.res, 200, { status: 'ok' })
  })

  router.post('/admin/api/session', async ({ req, res }) => {
    checkAuthLoginRateLimit(req)
    // The bootstrap token is only for the first administrator.
    const body = await readJsonObject(req)
    const session = await auth.bootstrapSession(typeof body['token'] === 'string' ? body['token'] : '')
    setCookie(res, CONSOLE_COOKIE, 'bootstrap:' + session, { secure: secureCookies, maxAge: 8 * 3600 })
    await store.audit({ actorType: 'admin', actorId: 'bootstrap', action: 'console.login', detail: { method: 'bootstrap-token' } })
    sendJson(res, 200, { ok: true })
  })

  router.post('/admin/api/logout', async ({ req, res }) => {
    const cookie = cookies(req)[CONSOLE_COOKIE] ?? ''
    const rawTok = cookie.startsWith('bootstrap:') ? cookie.slice(10) : cookie
    if (rawTok !== '') {
      const consoleSessionId = `console:${sha256(rawTok).slice(0, 24)}`
      webProxy.revokeSession(consoleSessionId)
      void revisionNotifier.notify(`ws_rev_s:${consoleSessionId}`)
    }
    await auth.consoleLogout(rawTok)
    setCookie(res, CONSOLE_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    sendJson(res, 200, { ok: true })
  })
}
