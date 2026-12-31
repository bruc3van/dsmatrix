import type { AppContext } from '../app-context.ts'
import { AUTH_AUDIENCE_COOKIE, AUTH_FLOW_COOKIE, composeCapabilities, parseBoundedInt, requestedProtocol, requestLang, SERVER_VERSION, str } from '../app-helpers.ts'
import { isLoopbackRedirect } from '../auth.ts'
import { GATEWAY_KEY_RENEW_BEFORE_MS } from '../compose.ts'
import { newId, sha256 } from '../crypto.ts'
import { retryTransaction } from '../db.ts'
import { cookies, HttpError, readForm, readJson, readJsonObject, redirect, type Router, sendHtml, sendJson, setCookie } from '../http.ts'
import { KB_DEVICE_TOKEN_RENEW_BEFORE_MS } from '../knowledge-store.ts'
import { SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS } from '../market.ts'
import { deviceVerifyPage, messagePage, signInPage } from '../pages.ts'
import { passwordLoginModeOf, type Store, tenantBranding } from '../store.ts'
import { WEB_COOKIE } from '../web-proxy.ts'
import { validateUserPreferencesInput } from '../web-workspace-store.ts'
import { API, type AuditBatch, type ClientAccountOverview, DEVICE_KINDS, type DeviceAgentRuntimeReport, type DeviceKind, type DiscoveryResponse, type Enrollment, ENROLLMENT_SCHEMA, type EnrollRequest, type EnterpriseTlsCaDocument, keyFingerprint, OAUTH_CLIENT_ID, PROTOCOL_HEADER, PROTOCOL_VERSION, type SessionCatalogSyncRequest, signDocument, type StatusReport, TLS_CA_SCHEMA, type WatchResponse } from '@dsmatrix/protocol'
import { createPublicKey, type KeyObject } from 'node:crypto'

export function registerClientDeviceRoutes(router: Router, app: AppContext): void {
  const { config, db, revisionNotifier, store, auth, market, knowledgeStore, webWorkspaceStore, composer, automationStore, webProxy, host, secureCookies, maxWatchConcurrent, watchPollIntervalMs, activeWatchWakers, activeWatchByDevice } = app
  const { checkDeviceCodeRateLimit, signedIn, device } = app.guards

  router.get(API.discovery, async ({ req, res }) => {
    const [tenant, publicKeys] = await Promise.all([store.tenant(), store.publicKeys()])
    // Answer with the highest version both sides know. A protocol-2 client can
    // keep working because the server filters newer optional document sections;
    // a newer client still rejects a lower answer when it needs newer semantics.
    const protocol = Math.min(requestedProtocol(req.headers[PROTOCOL_HEADER], PROTOCOL_VERSION), PROTOCOL_VERSION)
    const branding = protocol >= 4 ? tenantBranding(tenant) : undefined
    // Keep pre-auth discovery lightweight: only expose appName before sign-in;
    // full logoSvg and workbenchTitle arrive in the signed desired-state.
    const discoveryBranding = branding?.appName !== undefined ? { appName: branding.appName } : undefined
    const body: DiscoveryResponse = {
      protocol,
      organization: { id: tenant.id, name: tenant.name },
      signIn: auth.signInMethods(passwordLoginModeOf(tenant), 'client'),
      keyFingerprint: keyFingerprint(publicKeys),
      ...discoveryBranding !== undefined && { branding: discoveryBranding },
    }
    sendJson(res, 200, body)
  })

  router.get(API.authorize, async ({ req, res, url }) => {
    const lang = requestLang(req, url)
    const zh = lang === 'zh'
    setCookie(res, AUTH_AUDIENCE_COOKIE, 'client', { secure: secureCookies, maxAge: 600 })
    const redirectUri = url.searchParams.get('redirect_uri') ?? ''
    if (url.searchParams.get('client_id') !== OAUTH_CLIENT_ID || !isLoopbackRedirect(redirectUri)) {
      // Never redirect to an unverified address: show the error here.
      sendHtml(res, 400, messagePage(lang, zh ? '无法开始登录' : 'This sign-in link is not valid', zh ? '请回到 DSMatrix，从客户端里点击登录。' : 'Go back to DSMatrix and sign in from there.', host()))
      return
    }
    if (url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256'
      || (url.searchParams.get('code_challenge') ?? '').length < 43) {
      sendHtml(res, 400, messagePage(lang, zh ? '无法开始登录' : 'This sign-in link is not valid', zh ? '这个客户端版本发起的登录请求不完整（缺少 PKCE），请更新 DSMatrix 后重试。' : 'This client sent an incomplete request (PKCE is missing). Update DSMatrix and try again.', host()))
      return
    }
    const flow = await auth.startFlow('client', { redirect: redirectUri, state: url.searchParams.get('state') ?? '', challenge: url.searchParams.get('code_challenge') ?? '' })
    setCookie(res, AUTH_FLOW_COOKIE, sha256(flow.id), { secure: secureCookies, maxAge: 600 })
    const tenant = await store.tenant()
    const passwordMode = passwordLoginModeOf(tenant)
    const passwordLogin = passwordMode === 'all'
    const methods = auth.signInMethods(passwordMode, 'client')
    // One real provider and no local password / development login: go straight to it.
    if (methods.length === 1 && methods[0] !== undefined && methods[0].id !== 'dev' && methods[0].id !== 'password') { redirect(res, await auth.redirectTo(methods[0].id, flow)); return }
    const branding = tenantBranding(tenant)
    sendHtml(res, 200, signInPage({ organization: tenant.name, ...branding !== undefined && { branding }, flowId: flow.id, methods, devLogin: config.devLogin, passwordLogin, audience: 'client', lang, host: host() }), { allowLoopbackFormRedirect: true })
  })

  router.get(API.deviceVerify, async (ctx) => {
    const lang = requestLang(ctx.req, ctx.url)
    const tenant = await store.tenant()
    const branding = tenantBranding(tenant)
    const userCode = ctx.url.searchParams.get('user_code') ?? ''
    sendHtml(ctx.res, 200, deviceVerifyPage({
      organization: tenant.name,
      ...branding !== undefined && { branding },
      ...(userCode !== '' ? { userCode } : {}),
      lang,
      host: host(),
    }))
  })

  router.post(API.deviceVerify, async (ctx) => {
    checkDeviceCodeRateLimit(ctx.req)
    const lang = requestLang(ctx.req, ctx.url)
    const zh = lang === 'zh'
    const tenant = await store.tenant()
    const branding = tenantBranding(tenant)
    const form = await readForm(ctx.req)
    const rawCode = form.get('user_code') ?? ''
    const pending = await auth.lookupPendingDeviceCode(rawCode)
    if (pending === undefined) {
      sendHtml(ctx.res, 400, deviceVerifyPage({
        organization: tenant.name,
        ...branding !== undefined && { branding },
        userCode: rawCode,
        lang,
        host: host(),
        errorMessage: zh ? '授权码无效或已过期，请在终端重新生成' : 'Verification code is invalid or expired. Generate a new code in your terminal.',
      }))
      return
    }
    setCookie(ctx.res, AUTH_AUDIENCE_COOKIE, 'client', { secure: secureCookies, maxAge: 600 })
    const flow = await auth.startFlow('device', { redirect: '', state: pending.userCode, challenge: '' })
    setCookie(ctx.res, AUTH_FLOW_COOKIE, sha256(flow.id), { secure: secureCookies, maxAge: 600 })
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
      audience: 'device',
      lang,
      host: host(),
    }))
  })

  router.post(API.webLogout, async (ctx) => {
    const cookie = cookies(ctx.req)[WEB_COOKIE]
    if (cookie !== undefined && cookie !== '') {
      const done = await auth.webLogout(cookie)
      if (done !== undefined) {
        webProxy.revokeSession(done.sessionId)
        await revisionNotifier.notify(`ws_rev_s:${done.sessionId}`)
      }
    }
    setCookie(ctx.res, WEB_COOKIE, '', { secure: secureCookies, maxAge: 0, path: '/' })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post(API.webWorkspaceBootstrap, async (ctx) => {
    const body = await readJsonObject(ctx.req)
    const workspaceId = typeof body['workspaceId'] === 'string' ? body['workspaceId'].trim() : ''
    const bootstrapToken = typeof body['bootstrapToken'] === 'string' ? body['bootstrapToken'].trim() : ''
    const rawPublicKey = typeof body['publicKey'] === 'string' ? body['publicKey'].trim() : ''
    let parsedKey: KeyObject
    try {
      parsedKey = createPublicKey({ key: Buffer.from(rawPublicKey, 'base64'), format: 'der', type: 'spki' })
    } catch {
      throw new HttpError(400, 'invalid_key', 'Expected an Ed25519 SPKI DER public key encoded as base64.')
    }
    if (parsedKey.asymmetricKeyType !== 'ed25519') {
      throw new HttpError(400, 'invalid_key', 'Only Ed25519 device keys are accepted.')
    }
    const canonicalPublicKey = parsedKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const platform = String(body['platform'] ?? 'linux').slice(0, 40)
    const arch = String(body['arch'] ?? 'x64').slice(0, 40)
    const clientVersion = String(body['clientVersion'] ?? SERVER_VERSION).slice(0, 40)
    const hostname = `workspace-${workspaceId}`.slice(0, 200)
    const ws = await webWorkspaceStore.getWorkspace(workspaceId)
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const consumed = await auth.consumeWorkspaceBootstrapToken(bootstrapToken, workspaceId)
    if (consumed.person.id !== ws.user_id) {
      await auth.revokeSession(consumed.sessionId, 'workspace_forbidden')
      throw new HttpError(403, 'workspace_forbidden')
    }
    const now = Date.now()
    const deviceId = newId('dev')
    try {
      await retryTransaction(db, async (tx) => {
        await tx.run(
          "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, client_version, status, created_at, last_seen_at, protocol, device_kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $9, $10, 'web_managed')",
          [deviceId, store.tenantId, consumed.person.id, canonicalPublicKey, platform, arch, hostname, clientVersion, now, PROTOCOL_VERSION],
        )
        await tx.run(
          'UPDATE sessions SET device_id = $1 WHERE tenant_id = $2 AND id = $3',
          [deviceId, store.tenantId, consumed.sessionId],
        )
        const boundWs = await tx.run(
          'UPDATE web_workspaces SET device_id = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND device_id IS NULL',
          [deviceId, now, store.tenantId, workspaceId],
        )
        if (boundWs !== 1) {
          throw new HttpError(409, 'workspace_already_bootstrapped', 'workspace already bound to an enrolled device')
        }
        await automationStore.bindQueuedRunsForWorkspace(tx, workspaceId, consumed.person.id, deviceId)
      })
    } catch (bootErr) {
      await auth.revokeSession(consumed.sessionId, 'bootstrap_failed').catch(() => undefined)
      throw bootErr
    }
    await store.audit({
      actorType: 'user',
      actorId: consumed.person.id,
      action: 'device.enrolled',
      target: deviceId,
      detail: { platform, hostname, deviceKind: 'web_managed', workspaceId },
    })
    sendJson(ctx.res, 200, {
      access_token: consumed.accessToken,
      token_type: 'Bearer',
      expires_in: consumed.expiresIn,
      refresh_token: consumed.refreshToken,
      deviceId,
      user: {
        id: consumed.person.id,
        name: consumed.person.name,
        ...(consumed.person.email !== null ? { email: consumed.person.email } : {}),
      },
      organization: {
        id: store.tenantId,
        name: (await store.tenant()).name,
      },
      keys: await store.publicKeys(),
    })
  })

  router.post(API.logout, async ({ req, res }) => {
    const loggedOut = await auth.logout((await readForm(req)).get('refresh_token') ?? '')
    if (loggedOut?.deviceId !== undefined && loggedOut.deviceId !== null && loggedOut.deviceId !== '') {
      await knowledgeStore.revokeDeviceToken(loggedOut.deviceId)
      await market.revokeSkillDeviceToken(loggedOut.deviceId)
    }
    sendJson(res, 200, { ok: true })
  })

  router.get(API.enrollment, async (ctx) => {
    const { person, deviceId } = await device(ctx)
    const tenant = await store.tenant()
    const enrollment: Enrollment = { schema: ENROLLMENT_SCHEMA, version: 1, server: new URL(config.publicUrl).origin, organization: { id: tenant.id, name: tenant.name }, keys: await store.publicKeys() }
    await store.audit({ actorType: 'device', actorId: person.id, action: 'device.joined', target: deviceId })
    sendJson(ctx.res, 200, enrollment)
  })

  router.post(API.devices, async (ctx) => {
    const { person, sessionId } = await signedIn(ctx)
    const body = await readJson(ctx.req) as Partial<EnrollRequest>
    const publicKey = str(body.publicKey, 'public_key', 1024)
    let canonicalPublicKey: string
    try {
      const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519')
      canonicalPublicKey = key.export({ type: 'spki', format: 'der' }).toString('base64')
    } catch {
      throw new HttpError(400, 'invalid_public_key')
    }
    const requestedDeviceId = typeof body.deviceId === 'string' && body.deviceId.trim() !== '' ? body.deviceId.trim() : undefined
    const rawDeviceKind = body.deviceKind
    let deviceKind: DeviceKind = 'desktop'
    if (rawDeviceKind !== undefined) {
      if (
        typeof rawDeviceKind !== 'string'
        || !(DEVICE_KINDS as readonly string[]).includes(rawDeviceKind)
        || rawDeviceKind === 'web_managed'
      ) {
        throw new HttpError(400, 'invalid_device_kind', 'deviceKind must be desktop, web_cli, or computer_node')
      }
      deviceKind = rawDeviceKind as DeviceKind
    }
    const platform = String(body.platform ?? '').slice(0, 40)
    const arch = String(body.arch ?? '').slice(0, 40)
    const hostname = String(body.hostname ?? '').slice(0, 200)
    const clientVersion = String(body.clientVersion ?? '').slice(0, 40)
    const protocol = requestedProtocol(ctx.req.headers[PROTOCOL_HEADER])
    const now = Date.now()

    const outcome = await retryTransaction(db, async (tx) => {
      const sessionRow = await tx.get<{ id: string; device_id: string | null; revoked: number }>(
        'SELECT id, device_id, revoked FROM sessions WHERE tenant_id = $1 AND id = $2',
        [store.tenantId, sessionId],
      )
      if (sessionRow === undefined || Number(sessionRow.revoked) !== 0) {
        throw new HttpError(401, 'unauthorized')
      }
      const tenantRow = await tx.get<{ max_devices_per_user: number; device_limit_policy: string }>(
        'SELECT max_devices_per_user, device_limit_policy FROM tenants WHERE id = $1',
        [store.tenantId],
      )
      const maxDevices = Math.max(0, Number(tenantRow?.max_devices_per_user ?? 1))
      const limitPolicy = tenantRow?.device_limit_policy === 'reject' ? 'reject' : 'kick_oldest'

      const allActiveUserDevices = await tx.all<{ id: string; public_key: string; device_kind: string; last_seen_at: number; created_at: number }>(
        "SELECT id, public_key, device_kind, last_seen_at, created_at FROM devices WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' ORDER BY last_seen_at ASC, created_at ASC, id ASC",
        [store.tenantId, person.id],
      )
      const activeDesktopDevices = allActiveUserDevices.filter(item => item.device_kind === 'desktop' || item.device_kind === 'computer_node')
      const sameKindDevices = allActiveUserDevices.filter(item => item.device_kind === deviceKind)
      const existing = (requestedDeviceId !== undefined
        ? sameKindDevices.find(item => item.id === requestedDeviceId && item.public_key === canonicalPublicKey)
        : undefined) ?? sameKindDevices.find(item => item.public_key === canonicalPublicKey)

      if (existing !== undefined) {
        if (sessionRow.device_id !== null && sessionRow.device_id !== existing.id) {
          if (allActiveUserDevices.some(item => item.id === sessionRow.device_id)) {
            throw new HttpError(409, 'session_already_bound')
          }
        }
        await tx.run(
          'UPDATE devices SET platform = $1, arch = $2, hostname = $3, client_version = $4, last_seen_at = $5, protocol = $6 WHERE tenant_id = $7 AND id = $8',
          [platform, arch, hostname, clientVersion, now, protocol, store.tenantId, existing.id],
        )
        const priorSessions = await tx.all<{ id: string }>(
          'SELECT id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND id <> $3 AND revoked = 0',
          [store.tenantId, existing.id, sessionId],
        )
        await tx.run(
          'UPDATE sessions SET revoked = 1 WHERE tenant_id = $1 AND device_id = $2 AND id <> $3 AND revoked = 0',
          [store.tenantId, existing.id, sessionId],
        )
        for (const prior of priorSessions) {
          await tx.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, prior.id])
        }
        await tx.run('UPDATE sessions SET device_id = $1 WHERE tenant_id = $2 AND id = $3', [existing.id, store.tenantId, sessionId])
        return { kind: 'reused' as const, deviceId: existing.id }
      }

      if (sessionRow.device_id !== null && allActiveUserDevices.some(item => item.id === sessionRow.device_id)) {
        throw new HttpError(409, 'session_already_bound')
      }

      const evictedIds: string[] = []
      if ((deviceKind === 'desktop' || deviceKind === 'computer_node') && maxDevices > 0 && activeDesktopDevices.length >= maxDevices) {
        if (limitPolicy === 'reject') {
          return { kind: 'rejected' as const, maxDevices, activeCount: activeDesktopDevices.length }
        }
        const evictCount = activeDesktopDevices.length - maxDevices + 1
        for (const victim of activeDesktopDevices.slice(0, evictCount)) {
          await tx.run("UPDATE devices SET status = 'evicted' WHERE tenant_id = $1 AND id = $2 AND status = 'active'", [store.tenantId, victim.id])
          const victimSessions = await tx.all<{ id: string }>(
            'SELECT id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND revoked = 0',
            [store.tenantId, victim.id],
          )
          await tx.run(
            "UPDATE sessions SET revoked = 1, revoked_reason = 'device_evicted' WHERE tenant_id = $1 AND device_id = $2 AND revoked = 0",
            [store.tenantId, victim.id],
          )
          for (const vs of victimSessions) {
            await tx.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, vs.id])
          }
          evictedIds.push(victim.id)
        }
        const legacySessions = await tx.all<{ id: string }>(
          "SELECT id FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND kind = 'client' AND device_id IS NULL AND id <> $3 AND revoked = 0",
          [store.tenantId, person.id, sessionId],
        )
        await tx.run(
          "UPDATE sessions SET revoked = 1, revoked_reason = 'device_evicted' WHERE tenant_id = $1 AND user_id = $2 AND kind = 'client' AND device_id IS NULL AND id <> $3 AND revoked = 0",
          [store.tenantId, person.id, sessionId],
        )
        for (const ls of legacySessions) {
          await tx.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, ls.id])
        }
      }

      const id = newId('dev')
      await tx.run(
        'INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, client_version, status, created_at, last_seen_at, protocol, device_kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12)',
        [id, store.tenantId, person.id, canonicalPublicKey, platform, arch, hostname, clientVersion, 'active', now, protocol, deviceKind],
      )
      await tx.run('UPDATE sessions SET device_id = $1 WHERE tenant_id = $2 AND id = $3', [id, store.tenantId, sessionId])
      return { kind: 'enrolled' as const, deviceId: id, evictedIds, maxDevices }
    })

    if (outcome.kind === 'rejected') {
      await auth.revokeSession(sessionId, 'device_limit_reached')
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'device.enroll_refused',
        detail: { reason: 'device_limit_reached', maxDevices: outcome.maxDevices, activeDevices: outcome.activeCount, platform, hostname },
      })
      throw new HttpError(403, 'device_limit_reached', 'Maximum active device limit reached.', {
        maxDevices: outcome.maxDevices,
        activeDevices: outcome.activeCount,
      })
    }

    if (outcome.kind === 'enrolled') {
      for (const victimId of outcome.evictedIds) {
        await composer.revokeDeviceKey(victimId)
        await knowledgeStore.revokeDeviceToken(victimId)
        await market.revokeSkillDeviceToken(victimId)
        revisionNotifier.notify('device_evicted')
        await store.audit({
          actorType: 'system',
          actorId: person.id,
          action: 'device.evicted',
          target: victimId,
          detail: { replacedBy: outcome.deviceId, maxDevices: outcome.maxDevices },
        })
      }
      await store.audit({ actorType: 'user', actorId: person.id, action: 'device.enrolled', target: outcome.deviceId, detail: { platform, hostname } })
    }

    sendJson(ctx.res, 200, { deviceId: outcome.deviceId })
  })

  router.post(API.leaveDevice, async (ctx) => {
    const { person, deviceId } = await device(ctx)
    const devRow = await db.get<{ device_kind: string }>('SELECT device_kind FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, deviceId])
    if (devRow?.device_kind === 'web_managed') {
      throw new HttpError(403, 'web_managed_locked', 'Managed web workspaces cannot leave the organisation.')
    }
    await db.run("UPDATE devices SET status = 'left', last_seen_at = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'active'",
      [Date.now(), store.tenantId, deviceId])
    await composer.revokeDeviceKey(deviceId)
    await knowledgeStore.revokeDeviceToken(deviceId)
    await market.revokeSkillDeviceToken(deviceId)
    revisionNotifier.notify('device_left')
    await store.audit({ actorType: 'device', actorId: person.id, action: 'device.left', target: deviceId })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.account, async (ctx) => {
    const { person, deviceId } = await device(ctx, { touchActivity: true })
    const [tenant, layers, allProfiles, rows] = await Promise.all([
      store.tenant(),
      store.profilesFor(person),
      store.profiles({ includeArchived: true }),
      db.all<{ id: string; hostname: string; platform: string; arch: string; client_version: string; device_kind: string | null; created_at: number; last_seen_at: number }>(
        "SELECT id, hostname, platform, arch, client_version, device_kind, created_at, last_seen_at FROM devices WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' ORDER BY last_seen_at DESC, created_at DESC",
        [store.tenantId, person.id],
      ),
    ])
    const profileNames = new Map(allProfiles.map(item => [item.id, item.name]))
    const payload: ClientAccountOverview = {
      user: {
        id: person.id,
        name: person.name,
        ...person.email !== null && { email: person.email },
        hasPassword: person.has_password,
      },
      passwordLoginMode: passwordLoginModeOf(tenant),
      profiles: layers.map(layer => ({
        id: layer.id,
        name: profileNames.get(layer.id) ?? layer.id,
        version: layer.version,
      })),
      deviceLimit: {
        max: Math.max(0, Number(tenant.max_devices_per_user ?? 1)),
        policy: tenant.device_limit_policy === 'reject' ? 'reject' : 'kick_oldest',
      },
      currentDeviceId: deviceId,
      devices: rows.map(row => ({
        id: row.id,
        hostname: row.hostname ?? '',
        platform: row.platform ?? '',
        arch: row.arch ?? '',
        clientVersion: row.client_version ?? '',
        ...(row.device_kind !== null ? { deviceKind: row.device_kind as DeviceKind } : {}),
        createdAt: new Date(Number(row.created_at)).toISOString(),
        lastSeenAt: new Date(Number(row.last_seen_at)).toISOString(),
        current: row.id === deviceId,
      })),
    }
    sendJson(ctx.res, 200, payload)
  })

  router.post(API.devices + '/:id/revoke', async (ctx) => {
    const { person, deviceId } = await device(ctx, { touchActivity: true })
    const targetId = ctx.params['id'] ?? ''
    if (targetId === '' || targetId === deviceId) {
      throw new HttpError(400, 'cannot_revoke_current_device')
    }
    const targetRow = await db.get<{ device_kind: string | null }>(
      "SELECT device_kind FROM devices WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'active'",
      [store.tenantId, targetId, person.id],
    )
    if (targetRow === undefined) throw new HttpError(404, 'device_not_found')
    if (targetRow.device_kind === 'web_managed') {
      throw new HttpError(403, 'web_managed_locked', 'Managed web workspaces cannot be revoked from self-service settings.')
    }
    const updated = await db.run(
      "UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'active'",
      [store.tenantId, targetId, person.id],
    )
    if (updated === 0) throw new HttpError(404, 'device_not_found')
    await auth.revokeDeviceSessions(targetId, 'device_revoked')
    await composer.revokeDeviceKey(targetId)
    await knowledgeStore.revokeDeviceToken(targetId)
    await market.revokeSkillDeviceToken(targetId)
    revisionNotifier.notify('device_revoked')
    await store.audit({ actorType: 'user', actorId: person.id, action: 'device.self_revoked', target: targetId, detail: { fromDevice: deviceId } })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.desiredState, async (ctx) => {
    const { person, deviceId, protocol } = await device(ctx)
    const { signed, fingerprint } = await composer.signedFor(person, deviceId, composeCapabilities(protocol))
    const served = await db.get<{ served_fingerprint: string | null }>('SELECT served_fingerprint FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, deviceId])
    // Record only a snapshot at least as new as what this device already has.
    // Same revision may still refresh the fingerprint (content/key can change).
    const recorded = await db.run(
      'UPDATE devices SET served_revision = $1, served_fingerprint = $2 WHERE tenant_id = $3 AND id = $4 AND (served_revision IS NULL OR served_revision <= $5)',
      [signed.payload.revision, fingerprint, store.tenantId, deviceId, signed.payload.revision])
    // Audited when the device is given something new, not on every fetch.
    if (recorded > 0 && served?.served_fingerprint !== fingerprint) {
      await store.audit({ actorType: 'device', actorId: person.id, action: 'desired-state.served', target: deviceId, detail: { revision: signed.payload.revision } })
    }
    sendJson(ctx.res, 200, signed)
  })

  router.get(API.watch, async (ctx) => {
    const { person, deviceId, sessionId, protocol } = await device(ctx)
    if (ctx.res.closed || ctx.res.destroyed) return
    const existingSupersede = activeWatchByDevice.get(deviceId)
    if (existingSupersede !== undefined) existingSupersede()
    if (app.getActiveWatchCount() >= maxWatchConcurrent) {
      const retryAfter = 3 + Math.floor(Math.random() * 6)
      ctx.res.setHeader('retry-after', String(retryAfter))
      sendJson(ctx.res, 503, { error: 'watch_capacity_reached' })
      return
    }
    app.incActiveWatchCount()
    let slotReleased = false
    const releaseSlot = (): void => {
      if (slotReleased) return
      slotReleased = true
      app.decActiveWatchCount()
    }
    const deadline = Date.now() + 50_000
    let closed = false
    let superseded = false
    let wakeSleep: (() => void) | undefined
    let lastRevision = 0
    const cancelWatch = (isSupersede = false): void => {
      if (isSupersede) {
        superseded = true
        releaseSlot()
      }
      closed = true
      wakeSleep?.()
    }
    const supersedeWatch = (): void => {
      cancelWatch(true)
      if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.writableEnded) {
        try { sendJson(ctx.res, 200, { revision: lastRevision, changed: false } satisfies WatchResponse) } catch (_socketClosed) { /* socket already closed */ }
      }
    }
    const onClose = (): void => {
      cancelWatch(false)
    }
    activeWatchByDevice.set(deviceId, supersedeWatch)
    const unsubscribeRevision = revisionNotifier.subscribe(() => {
      wakeSleep?.()
    })
    const sleepWithWake = (ms: number): Promise<void> => new Promise<void>((resolve) => {
      if (closed || app.isShuttingDown() || ms <= 0) { resolve(); return }
      let done = false
      const wake = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        wakeSleep = undefined
        activeWatchWakers.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      wakeSleep = wake
      activeWatchWakers.add(wake)
    })
    let previous: {
      revision: number
      kbRevision: number
      marketBucket: number
      deviceKind: string | null
      remoteDispatchEnabled: number
      keyCreatedAt: number | null
      kbTokenHash: string | null
      skillTokenHash: string | null
      fingerprint: string | undefined
    } | undefined
    const trackKb = protocol >= 9
    ctx.res.on('close', onClose)
    try {
      for (;;) {
        if (closed) return
        if (app.isShuttingDown()) { if (!ctx.res.headersSent) sendJson(ctx.res, 503, { error: 'shutting_down' }); return }
        const row = await db.get<{
          revision: number
          kb_revision: number
          idle_timeout_enabled: number
          idle_timeout_minutes: number
          device_status: string | null
          device_kind: string | null
          remote_dispatch_enabled: number | null
          served_fingerprint: string | null
          person_status: string | null
          key_created_at: number | null
          key_expires_at: number | null
          kb_token_hash: string | null
          kb_token_created_at: number | null
          kb_token_expires_at: number | null
          skill_token_hash: string | null
          skill_token_created_at: number | null
          skill_token_expires_at: number | null
          session_revoked: number | null
          session_expires_at: number | null
          session_created_at: number | null
          session_last_active_at: number | null
        }>(
          `SELECT t.config_revision AS revision, t.kb_revision AS kb_revision, t.idle_timeout_enabled, t.idle_timeout_minutes,
            d.status AS device_status, d.device_kind AS device_kind, d.remote_dispatch_enabled AS remote_dispatch_enabled, d.served_fingerprint,
            u.status AS person_status, k.created_at AS key_created_at, k.expires_at AS key_expires_at,
            kt.token_hash AS kb_token_hash, kt.created_at AS kb_token_created_at, kt.expires_at AS kb_token_expires_at,
            st.token_hash AS skill_token_hash, st.created_at AS skill_token_created_at, st.expires_at AS skill_token_expires_at,
            s.revoked AS session_revoked, s.expires_at AS session_expires_at,
            s.created_at AS session_created_at, s.last_active_at AS session_last_active_at
          FROM tenants t
          LEFT JOIN devices d ON d.id = $2 AND d.tenant_id = t.id
          LEFT JOIN users u ON u.id = $3 AND u.tenant_id = t.id
          LEFT JOIN device_keys k ON k.tenant_id = t.id AND k.device_id = d.id AND k.gateway = $4
          LEFT JOIN kb_device_tokens kt ON kt.tenant_id = t.id AND kt.device_id = d.id
          LEFT JOIN skill_device_tokens st ON st.tenant_id = t.id AND st.device_id = d.id
          LEFT JOIN sessions s ON s.id = $5 AND s.tenant_id = t.id
          WHERE t.id = $1`,
          [store.tenantId, deviceId, person.id, config.gateway.kind, sessionId])
        if (closed) return
        const revision = row?.revision ?? 0
        lastRevision = revision
        const kbRevision = trackKb ? Number(row?.kb_revision ?? 0) : 0
        const now = Date.now()
        const idleEnabled = Number(row?.idle_timeout_enabled ?? 0) !== 0
        const idleTimeoutMs = Math.max(15, Number(row?.idle_timeout_minutes ?? 120) || 120) * 60_000
        const sessionIdleExpired = idleEnabled
          && row?.session_created_at !== null && row?.session_created_at !== undefined
          && now - Number(row.session_last_active_at ?? row.session_created_at) > idleTimeoutMs
        const sessionValid = row?.session_revoked !== null && row?.session_revoked !== undefined
          && Number(row.session_revoked) === 0
          && Number(row.session_expires_at ?? 0) >= now
          && !sessionIdleExpired
        if (sessionIdleExpired && Number(row?.session_revoked ?? 1) === 0) {
          await auth.checkClientSessionIdle(sessionId, now)
        }
        let changed = true
        if (row?.device_status === 'active' && row.person_status === 'active' && sessionValid) {
          const marketBucket = market.tokenBucket()
          const keyFresh = row.key_created_at !== null
            && (row.key_expires_at === null || Number(row.key_expires_at) - now > GATEWAY_KEY_RENEW_BEFORE_MS)
          const kbTokenFresh = trackKb
            && row.kb_token_hash !== null
            && row.kb_token_created_at !== null
            && row.kb_token_expires_at !== null
            && Number(row.kb_token_expires_at) - now > KB_DEVICE_TOKEN_RENEW_BEFORE_MS
          const skillTokenFresh = row.skill_token_hash !== null
            && row.skill_token_created_at !== null
            && row.skill_token_expires_at !== null
            && Number(row.skill_token_expires_at) - now > SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS
          const keyCreatedAt = keyFresh ? row.key_created_at : null
          const kbTokenHash = kbTokenFresh ? row.kb_token_hash : null
          const skillTokenHash = skillTokenFresh ? row.skill_token_hash : null
          const deviceKind = row.device_kind ?? null
          const remoteDispatchEnabled = Number(row.remote_dispatch_enabled ?? 0)
          if (
            previous === undefined
            || previous.revision !== revision
            || previous.kbRevision !== kbRevision
            || previous.marketBucket !== marketBucket
            || previous.deviceKind !== deviceKind
            || previous.remoteDispatchEnabled !== remoteDispatchEnabled
            || previous.keyCreatedAt !== keyCreatedAt
            || previous.kbTokenHash !== kbTokenHash
            || previous.skillTokenHash !== skillTokenHash
          ) {
            const revisionChanged = previous !== undefined && (previous.revision !== revision || previous.kbRevision !== kbRevision)
            if (revisionChanged) {
              store.invalidateTenantCacheIfStale(revision, kbRevision)
            }
            const expected = await composer.expected([{
              id: deviceId,
              user_id: person.id,
              protocol,
              device_kind: deviceKind,
              remote_dispatch_enabled: remoteDispatchEnabled,
              prefetched: {
                ...(!revisionChanged ? { person } : {}),
                keyCreatedAt,
                keyExpiresAt: keyFresh ? row.key_expires_at : null,
                kbToken: kbTokenFresh && kbTokenHash !== null && row.kb_token_created_at !== null
                  ? { created_at: row.kb_token_created_at, token_hash: kbTokenHash, expires_at: row.kb_token_expires_at }
                  : undefined,
                skillToken: skillTokenFresh && skillTokenHash !== null && row.skill_token_created_at !== null
                  ? { created_at: row.skill_token_created_at, token_hash: skillTokenHash, expires_at: row.skill_token_expires_at }
                  : undefined,
              },
            }])
            previous = { revision, kbRevision, marketBucket, deviceKind, remoteDispatchEnabled, keyCreatedAt, kbTokenHash, skillTokenHash, fingerprint: expected.get(deviceId) }
          }
          changed = previous.fingerprint !== row.served_fingerprint
        }
        if (changed || closed || Date.now() >= deadline) {
          if (!superseded && !closed && !ctx.res.headersSent && !ctx.res.destroyed) {
            sendJson(ctx.res, 200, { revision, changed } satisfies WatchResponse)
          }
          return
        }
        const remaining = deadline - Date.now()
        const jitter = Math.floor(Math.random() * Math.max(50, Math.floor(watchPollIntervalMs * 0.5)))
        const pollDelay = Math.min(Math.max(0, remaining), watchPollIntervalMs + jitter)
        await sleepWithWake(pollDelay)
      }
    } finally {
      ctx.res.off('close', onClose)
      unsubscribeRevision()
      if (activeWatchByDevice.get(deviceId) === supersedeWatch) activeWatchByDevice.delete(deviceId)
      releaseSlot()
      wakeSleep?.()
    }
  })

  router.post(API.activity, async (ctx) => {
    await device(ctx, { touchActivity: true })
    const tenant = await store.tenant()
    sendJson(ctx.res, 200, {
      ok: true,
      idleTimeoutEnabled: tenant.idle_timeout_enabled !== 0,
      idleTimeoutMinutes: tenant.idle_timeout_minutes,
    })
  })

  router.post(API.changePassword, async (ctx) => {
    const { person, deviceId, sessionId, body: payload } = await device(ctx, { touchActivity: true })
    const body = payload as { currentPassword?: unknown; newPassword?: unknown }
    if (typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string') {
      throw new HttpError(400, 'invalid_password_payload')
    }
    const revokedDevices = await auth.changeOwnPassword(person.id, body.currentPassword, body.newPassword, sessionId)
    for (const revokedDeviceId of revokedDevices) {
      await composer.revokeDeviceKey(revokedDeviceId)
      await knowledgeStore.revokeDeviceToken(revokedDeviceId)
      await market.revokeSkillDeviceToken(revokedDeviceId)
    }
    await knowledgeStore.revokeOtherUserTokens(person.id, deviceId)
    await market.revokeOtherUserSkillTokens(person.id, deviceId)
    if (revokedDevices.length > 0) revisionNotifier.notify('password_changed')
    sendJson(ctx.res, 200, { ok: true })
  })

  function sanitizeAgentRuntimeReport(raw: unknown): DeviceAgentRuntimeReport | undefined {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const obj = raw as Record<string, unknown>
    const pythonKind = obj['pythonKind']
    if (pythonKind !== 'bundled' && pythonKind !== 'local' && pythonKind !== 'placeholder'
      && pythonKind !== 'installing' && pythonKind !== 'missing' && pythonKind !== 'unsupported') {
      return undefined
    }
    const mode = obj['mode'] === 'local-first' ? 'local-first' : obj['mode'] === 'bundled' ? 'bundled' : undefined
    if (mode === undefined) return undefined
    const integrity = obj['integrity']
    if (integrity !== 'ok' && integrity !== 'checking' && integrity !== 'corrupted' && integrity !== 'none') {
      return undefined
    }
    const str = (key: string, maxLen: number): string | undefined => {
      const v = obj[key]
      return typeof v === 'string' && v !== '' ? v.slice(0, maxLen) : undefined
    }
    const trust = obj['trust'] === 'official-signed' || obj['trust'] === 'org-pinned' ? obj['trust'] : undefined
    const officeLibraries = obj['officeLibraries'] === 'ready'
      || obj['officeLibraries'] === 'partial'
      || obj['officeLibraries'] === 'unavailable'
      || obj['officeLibraries'] === 'unknown'
      ? obj['officeLibraries']
      : undefined
    const pythonVersion = str('pythonVersion', 32)
    const installedVersion = str('installedVersion', 40)
    const bundledVersion = str('bundledVersion', 40)
    const corruptReason = str('corruptReason', 240)
    return {
      pythonKind,
      ...pythonVersion !== undefined && { pythonVersion },
      ...installedVersion !== undefined && { installedVersion },
      ...bundledVersion !== undefined && { bundledVersion },
      mode,
      ...trust !== undefined && { trust },
      integrity,
      ...corruptReason !== undefined && { corruptReason },
      ...officeLibraries !== undefined && { officeLibraries },
      ...obj['belowMinAllowed'] === true && { belowMinAllowed: true },
      ...obj['hardened'] === true && { hardened: true },
    }
  }

  router.post(API.status, async (ctx) => {
    const { person, deviceId, body } = await device(ctx)
    const report = body as Partial<StatusReport>
    const result = report.result === 'applied' || report.result === 'partial' || report.result === 'failed' ? report.result : 'failed'
    const problems = Array.isArray(report.problems) ? report.problems.filter((item): item is string => typeof item === 'string').map(item => item.slice(0, 500)).slice(0, 20) : []
    const revision = typeof report.revision === 'number' && Number.isSafeInteger(report.revision) && report.revision >= 0 ? report.revision : null
    const agentRuntime = sanitizeAgentRuntimeReport(report.agentRuntime)
    const agentRuntimeJson = agentRuntime !== undefined ? JSON.stringify(agentRuntime) : null
    const outcome = await retryTransaction(db, async (tx) => {
      const before = await tx.get<{ served_revision: number | null; served_fingerprint: string | null; applied_fingerprint: string | null; applied_result: string | null; applied_revision: number | null; agent_runtime: string | null }>(
        'SELECT served_revision, served_fingerprint, applied_fingerprint, applied_result, applied_revision, agent_runtime FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, deviceId])
      if (before === undefined) return { shouldAudit: false, runtimeCorrupted: false }
      // A newer document can already be in flight. Compare to the last
      // applied revision so intermediate reports still record progress.
      if (before.applied_revision !== null && (revision === null || revision < before.applied_revision)) {
        return { shouldAudit: false, runtimeCorrupted: false }
      }
      // A fingerprint only describes the revision it was recorded for.
      const applied = revision !== null && revision === before.served_revision
        ? before.served_fingerprint
        : revision === before.applied_revision ? before.applied_fingerprint : null
      await tx.run("UPDATE devices SET applied_revision = $1, applied_result = $2, applied_problems = $3, applied_at = $4, client_version = $5, dsh_version = $6, mode = 'organization', applied_fingerprint = $7, agent_runtime = COALESCE($8, agent_runtime) WHERE tenant_id = $9 AND id = $10", [
        revision, result, JSON.stringify(problems), Date.now(),
        String(report.clientVersion ?? '').slice(0, 40), String(report.dshVersion ?? '').slice(0, 40), applied, agentRuntimeJson, store.tenantId, deviceId,
      ])
      const prevRuntime = typeof before.agent_runtime === 'string'
        ? (() => { try { return JSON.parse(before.agent_runtime) as Partial<DeviceAgentRuntimeReport> } catch { return undefined } })()
        : undefined
      const runtimeCorrupted = agentRuntime?.integrity === 'corrupted' && prevRuntime?.integrity !== 'corrupted'
      return {
        shouldAudit: applied !== before.applied_fingerprint || result !== before.applied_result || result !== 'applied',
        runtimeCorrupted,
      }
    })
    // Audited when the outcome changes, not on every report.
    if (outcome.shouldAudit) {
      await store.audit({ actorType: 'device', actorId: person.id, action: 'desired-state.' + result, target: deviceId, detail: { revision, problems: problems.length } })
    }
    if (outcome.runtimeCorrupted && agentRuntime !== undefined) {
      await store.audit({
        actorType: 'device',
        actorId: person.id,
        action: 'agent-runtime.corrupted',
        target: deviceId,
        detail: {
          ...agentRuntime.corruptReason !== undefined && { reason: agentRuntime.corruptReason },
          ...agentRuntime.hardened === true && { hardened: true },
        },
      })
    }
    sendJson(ctx.res, 200, { ok: true })
  })

  function sanitizeClientAuditDetail(raw: unknown): Record<string, string | number | boolean> | undefined {
    if (raw === undefined) return undefined
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail must be a plain object.')
    }
    const proto = Object.getPrototypeOf(raw)
    if (proto !== Object.prototype && proto !== null) {
      throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail must be a plain object.')
    }
    const entries = Object.entries(raw as Record<string, unknown>)
    if (entries.length > 16) {
      throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail cannot exceed 16 keys.')
    }
    const clean: Record<string, string | number | boolean> = {}
    for (const [k, v] of entries) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail contains forbidden key.')
      }
      if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
        clean[k] = v
      } else {
        throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail values must be scalar string, number, or boolean.')
      }
    }
    if (Buffer.byteLength(JSON.stringify(clean), 'utf8') > 2048) {
      throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail exceeds 2048 bytes.')
    }
    return clean
  }

  router.post(API.audit, async (ctx) => {
    const { person, deviceId, body } = await device(ctx)
    const batch = body as Partial<AuditBatch>
    const events = Array.isArray(batch.events) ? batch.events.slice(0, 500) : []
    const toWrite: Parameters<Store['audit']>[0][] = []
    let switchedPersonal = false
    for (const event of events) {
      if (typeof event.action !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(event.action)) continue
      if (event.action === 'mode.personal') switchedPersonal = true
      const detail = sanitizeClientAuditDetail(event.detail)
      const at = Date.parse(String(event.at))
      toWrite.push({
        actorType: 'user', actorId: person.id, action: 'client.' + event.action, source: 'client', target: typeof event.target === 'string' ? event.target.slice(0, 200) : deviceId,
        ...Number.isFinite(at) && { at },
        ...detail !== undefined && { detail },
      })
    }
    if (switchedPersonal) {
      await db.run("UPDATE devices SET mode = 'personal' WHERE tenant_id = $1 AND id = $2", [store.tenantId, deviceId])
    }
    await store.auditBatch(toWrite)
    sendJson(ctx.res, 200, { accepted: events.length })
  })

  router.get(API.preferences, async (ctx) => {
    const { person } = await device(ctx)
    sendJson(ctx.res, 200, await webWorkspaceStore.getPreferences(person.id))
  })

  router.put(API.preferences, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const patch = validateUserPreferencesInput(body)
    const saved = await webWorkspaceStore.upsertPreferences(person.id, patch)
    await store.bumpRevision()
    await store.audit({
      actorType: 'device',
      actorId: person.id,
      action: 'preferences.updated',
      target: deviceId,
      detail: {
        hasManualPlugins: patch.manualPlugins !== undefined,
        hasDefaultModel: patch.defaultModel !== undefined,
        hasUiPrefs: patch.uiPrefs !== undefined,
      },
    })
    sendJson(ctx.res, 200, saved)
  })

  router.get(API.sessionsIndex, async (ctx) => {
    const { person } = await device(ctx)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 50, 1, 200)
    const includeDeleted = ctx.url.searchParams.get('includeDeleted') === '1'
    const deviceId = ctx.url.searchParams.get('deviceId')?.trim() || undefined
    const sessions = await webWorkspaceStore.listSessionCatalog(person.id, {
      limit,
      includeDeleted,
      ...(deviceId !== undefined ? { deviceId } : {}),
    })
    sendJson(ctx.res, 200, { sessions })
  })

  router.put(API.sessionsIndex, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = body as Partial<SessionCatalogSyncRequest>
    if (!Array.isArray(payload.entries)) throw new HttpError(400, 'invalid_session_catalog')
    const synced = await webWorkspaceStore.upsertSessionCatalog(person.id, deviceId, payload.entries)
    sendJson(ctx.res, 200, { ok: true, synced })
  })

  router.get(API.tlsCa, async (ctx) => {
    if (config.tlsCaPem === undefined) throw new HttpError(404, 'tls_ca_not_configured')
    const [tenant, publicKeys, key] = await Promise.all([store.tenant(), store.publicKeys(), store.signingKey()])
    const payload: EnterpriseTlsCaDocument = {
      schema: TLS_CA_SCHEMA,
      version: 1,
      server: new URL(config.publicUrl).origin,
      organization: { id: tenant.id, name: tenant.name },
      keys: publicKeys,
      caPem: config.tlsCaPem,
    }
    ctx.res.setHeader('cache-control', 'no-cache')
    sendJson(ctx.res, 200, signDocument(payload, key.privateKey, key.record.keyId))
  })
}
