import type { AppContext } from '../app-context.ts'
import { safeEqual } from '../crypto.ts'
import { bearer, HttpError, readJsonObject, readText, type Router, sendJson } from '../http.ts'
import { isEligibleImMember, parseWireInboundAttachments, verifyDingTalkWebhook, verifyFeishuWebhook, verifyWeComWebhook, webhookToCanonicalEvent } from '../im/index.ts'
import { type CanonicalInboundEvent, getImChannelDriver, listImChannelCapabilities, type ReplyHandle } from '@dsmatrix/im-adapters'
import { API, IM_PROVIDERS, type ImBindingTargetKind, type ImProvider } from '@dsmatrix/protocol'
import type { IncomingMessage } from 'node:http'

export function registerImRoutes(router: Router, app: AppContext): void {
  const { config, store, composer, imStore, imIdentityResolver, imGatewayClient, imProvisionSessions, imProvisionPolling, pruneImProvisionSessions, parseAndValidateImEndpoints, imDispatch } = app
  const { device, requireConsoleSession, requireFullRead, requireSystemWrite } = app.guards
  const { activeDirectoryConfig } = app.identity

  const assertImGatewayToken = (req: IncomingMessage): void => {
    const expected = config.imGateway?.token
    if (expected === undefined || expected === '') {
      throw new HttpError(404, 'im_gateway_not_configured')
    }
    const provided = bearer(req) ?? ''
    if (!safeEqual(provided, expected)) {
      throw new HttpError(401, 'unauthorized')
    }
  }

  router.post('/internal/im/reconcile', async (ctx) => {
    assertImGatewayToken(ctx.req)
    const body = await readJsonObject(ctx.req)
    const instanceId = typeof body['instanceId'] === 'string' ? body['instanceId'].trim() : ''
    if (instanceId === '') throw new HttpError(400, 'invalid_instance_id')
    const poolTag = typeof body['poolTag'] === 'string' ? body['poolTag'].trim() : 'default'
    const maxAccounts = typeof body['maxAccounts'] === 'number' && Number.isFinite(body['maxAccounts'])
      ? Math.max(1, Math.min(10_000, Math.floor(body['maxAccounts'])))
      : (config.imGateway?.maxPersonalAccounts ?? 100)
    const runningRevisions: Record<string, number> = {}
    if (body['runningRevisions'] !== null && typeof body['runningRevisions'] === 'object' && !Array.isArray(body['runningRevisions'])) {
      for (const [k, v] of Object.entries(body['runningRevisions'] as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) runningRevisions[k] = v
      }
    }
    const plan = await imStore.reconcileAccounts({ instanceId, poolTag, maxAccounts, runningRevisions })
    sendJson(ctx.res, 200, plan)
  })

  router.post('/internal/im/inbound', async (ctx) => {
    assertImGatewayToken(ctx.req)
    const body = await readJsonObject(ctx.req, 24 * 1024 * 1024)
    const providerRaw = String(body['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const accountId = typeof body['accountId'] === 'string' ? body['accountId'] : ''
    const instanceId = typeof body['instanceId'] === 'string' ? body['instanceId'].trim() : ''
    if (accountId !== '' && instanceId !== '') {
      const ownsLease = await imStore.verifyAccountLeaseOwner(accountId, instanceId)
      if (!ownsLease) {
        throw new HttpError(409, 'im_lease_lost', 'gateway instance no longer holds an active lease for this account')
      }
    } else if (accountId !== '') {
      throw new HttpError(400, 'missing_instance_id', 'instanceId is required when accountId is provided.')
    }
    const senderObj = body['sender'] !== null && typeof body['sender'] === 'object' && !Array.isArray(body['sender'])
      ? body['sender'] as Record<string, unknown>
      : {}
    const replyHandleObj = body['replyHandle'] !== null && typeof body['replyHandle'] === 'object' && !Array.isArray(body['replyHandle'])
      ? body['replyHandle'] as Record<string, unknown>
      : undefined
    const cardActionObj = body['cardAction'] !== null && typeof body['cardAction'] === 'object' && !Array.isArray(body['cardAction'])
      ? body['cardAction'] as Record<string, unknown>
      : undefined
    const replyKind = replyHandleObj?.['kind']
    const replyVal = replyHandleObj?.['value']
    const validReplyHandle: ReplyHandle | undefined = (replyKind === 'req_id' || replyKind === 'context_token' || replyKind === 'session_webhook' || replyKind === 'message_id') && typeof replyVal === 'string' && replyVal !== ''
      ? {
          kind: replyKind,
          value: replyVal,
          ...(typeof replyHandleObj?.['streamId'] === 'string' ? { streamId: replyHandleObj['streamId'] } : {}),
          ...(typeof replyHandleObj?.['expiresAt'] === 'number' ? { expiresAt: replyHandleObj['expiresAt'] } : {}),
        }
      : undefined
    const cardActionName = cardActionObj?.['action']
    const validCardAction: CanonicalInboundEvent['cardAction'] = (cardActionName === 'approve' || cardActionName === 'deny' || cardActionName === 'resume' || cardActionName === 'cancel' || cardActionName === 'answer')
      && typeof cardActionObj?.['approvalId'] === 'string' && cardActionObj['approvalId'] !== ''
      ? {
          approvalId: cardActionObj['approvalId'],
          action: cardActionName,
          ...(typeof cardActionObj['note'] === 'string' ? { note: cardActionObj['note'] } : {}),
        }
      : undefined
    const attachments = parseWireInboundAttachments(body['attachments'])
    const result = await imDispatch.handleInbound({
      provider: providerRaw,
      accountId: typeof body['accountId'] === 'string' ? body['accountId'] : '',
      transportMode: 'gateway',
      kind: body['kind'] === 'card_action' ? 'card_action' : 'message',
      chatType: body['chatType'] === 'group' ? 'group' : 'p2p',
      externalChatId: typeof body['externalChatId'] === 'string' ? body['externalChatId'] : '',
      threadId: typeof body['threadId'] === 'string' ? body['threadId'] : '',
      sender: {
        externalUserId: typeof senderObj['externalUserId'] === 'string' ? senderObj['externalUserId'] : '',
        ...(typeof senderObj['unionId'] === 'string' ? { unionId: senderObj['unionId'] } : {}),
        ...(typeof senderObj['staffId'] === 'string' ? { staffId: senderObj['staffId'] } : {}),
      },
      messageId: typeof body['messageId'] === 'string' ? body['messageId'] : '',
      text: typeof body['text'] === 'string' ? body['text'] : '',
      mentionedBot: body['mentionedBot'] !== false,
      ...(validReplyHandle !== undefined ? { replyHandle: validReplyHandle } : {}),
      ...(validCardAction !== undefined ? { cardAction: validCardAction } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      occurredAt: typeof body['occurredAt'] === 'number' ? body['occurredAt'] : Date.now(),
    })
    sendJson(ctx.res, 200, result)
  })

  router.post('/internal/im/status', async (ctx) => {
    assertImGatewayToken(ctx.req)
    const body = await readJsonObject(ctx.req)
    const instanceId = typeof body['instanceId'] === 'string' ? body['instanceId'].trim() : ''
    const rawReports = Array.isArray(body['reports']) ? body['reports'] : []
    const reports = rawReports
      .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof (r as Record<string, unknown>)['accountId'] === 'string')
      .map((r) => ({
        accountId: String(r['accountId']),
        status: (r['status'] === 'connected' || r['status'] === 'connecting' || r['status'] === 'error' ? r['status'] : 'disconnected') as 'connecting' | 'connected' | 'disconnected' | 'error',
        ...(r['lastError'] !== undefined ? { lastError: r['lastError'] === null ? null : String(r['lastError']) } : {}),
        ...(r['cursor'] !== null && typeof r['cursor'] === 'object' && !Array.isArray(r['cursor']) ? { cursor: r['cursor'] as Record<string, string> } : {}),
      }))
    await imStore.applyAccountStatusReports(instanceId, reports)
    sendJson(ctx.res, 200, { ok: true, updated: reports.length })
  })

  router.get(API.imPersonal, async (ctx) => {
    const { person } = await device(ctx)
    const [policy, accounts] = await Promise.all([
      composer.effectiveImPolicy(person),
      imStore.listAccounts({ includeRevoked: false }),
    ])
    const tenantBots = await Promise.all(
      accounts
        .filter((a) => a.scope === 'tenant' && a.enabled)
        .map(async (a) => ({
          id: a.id,
          provider: a.provider,
          label: a.label,
          status: a.status,
          identityMatched: await imIdentityResolver.hasIdentityMatch(person.id, a.provider),
        })),
    )
    const personalAccounts = accounts
      .filter((a) => a.scope === 'user' && a.ownerUserId === person.id)
      .map((a) => ({
        id: a.id,
        provider: a.provider,
        label: a.label,
        externalBotId: a.externalBotId,
        status: a.status,
        lastConnectedAt: a.lastConnectedAt,
        lastError: a.lastError,
        updatedAt: a.updatedAt,
      }))
    sendJson(ctx.res, 200, {
      gatewayConfigured: imGatewayClient !== undefined,
      personalDmEnabled: policy.personalDmEnabled,
      personalWeixinEnabled: policy.personalWeixinEnabled,
      replyBodyMode: policy.replyBodyMode,
      tenantBots,
      personalAccounts,
    })
  })

  router.post(API.imPersonal + '/bind-code', async (ctx) => {
    const { person, body } = await device(ctx, { touchActivity: true })
    if (!isEligibleImMember(person)) {
      throw new HttpError(403, 'forbidden', 'current account is not eligible for personal IM binding')
    }
    const rec = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
    const providerRaw = String(rec['provider'] ?? 'wecom')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const created = await imStore.createBindCode({
      kind: 'personal_identity',
      accountId: typeof rec['accountId'] === 'string' ? rec['accountId'] : '',
      provider: providerRaw as ImProvider,
      targetUserId: person.id,
      createdBy: person.id,
    })
    sendJson(ctx.res, 201, created)
  })

  router.post(API.imPersonal + '/weixin/qr/start', async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    if (!isEligibleImMember(person)) {
      throw new HttpError(403, 'forbidden', 'current account is not eligible for personal Weixin binding')
    }
    if (imGatewayClient === undefined) {
      throw new HttpError(503, 'im_gateway_not_configured')
    }
    const policy = await composer.effectiveImPolicy(person)
    if (!policy.personalWeixinEnabled) {
      throw new HttpError(403, 'personal_weixin_disabled', 'personal Weixin binding is not enabled for your profile')
    }
    const activeCount = await imStore.countActivePersonalAccounts()
    if (activeCount >= (config.imGateway?.maxPersonalAccounts ?? 100)) {
      throw new HttpError(429, 'im_personal_quota_exceeded', 'personal IM account limit reached')
    }
    pruneImProvisionSessions()
    const label = `${person.name} 微信`
    const session = await imGatewayClient.startProvision({ provider: 'weixin', label })
    imProvisionSessions.set(session.sessionId, {
      scope: 'user',
      ownerUserId: person.id,
      provider: 'weixin',
      label,
      expiresAt: session.expiresAt,
    })
    sendJson(ctx.res, 201, session)
  })

  router.get(API.imPersonal + '/weixin/qr/poll/:id', async (ctx) => {
    const { person } = await device(ctx)
    if (!isEligibleImMember(person)) {
      throw new HttpError(403, 'forbidden', 'current account is not eligible for personal Weixin binding')
    }
    if (imGatewayClient === undefined) {
      throw new HttpError(503, 'im_gateway_not_configured')
    }
    const policy = await composer.effectiveImPolicy(person)
    if (!policy.personalWeixinEnabled) {
      throw new HttpError(403, 'personal_weixin_disabled')
    }
    pruneImProvisionSessions()
    const qrId = ctx.params['id'] ?? ''
    const meta = imProvisionSessions.get(qrId)
    if (meta === undefined || meta.scope !== 'user' || meta.ownerUserId !== person.id || meta.provider !== 'weixin') {
      throw new HttpError(404, 'qr_session_not_found')
    }
    const result = await imGatewayClient.pollProvision(qrId)
    if (result.status !== 'confirmed') {
      if (result.status === 'expired' || result.status === 'denied') imProvisionSessions.delete(qrId)
      sendJson(ctx.res, 200, result)
      return
    }
    imProvisionSessions.delete(qrId)
    const existing = (await imStore.listAccounts({ scope: 'user', provider: 'weixin', ownerUserId: person.id }))[0]
    if (existing !== undefined) {
      await imStore.revokeAccount(existing.id)
    }
    const created = await imStore.createAccount({
      provider: 'weixin',
      scope: 'user',
      ownerUserId: person.id,
      label: meta.label,
      transportMode: 'plugin_gateway',
      externalBotId: result.externalBotId ?? null,
      credentials: result.credentials,
      enabled: true,
      createdBy: person.id,
      maxPersonalAccounts: config.imGateway?.maxPersonalAccounts ?? 100,
    })
    void imGatewayClient.wake()
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'im_account.personal_bound',
      target: created.id,
      detail: { provider: 'weixin', externalBotId: created.externalBotId ?? '' },
    })
    sendJson(ctx.res, 200, { status: 'confirmed', account: created })
  })

  router.delete(API.imPersonal + '/accounts/:id', async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    const id = ctx.params['id'] ?? ''
    const row = await imStore.getAccountRow(id)
    if (row === undefined || row.scope !== 'user' || row.owner_user_id !== person.id || row.revoked_at !== null) {
      throw new HttpError(404, 'im_account_not_found')
    }
    await imStore.revokeAccount(id)
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'im_account.personal_unbound',
      target: id,
      detail: { provider: row.provider },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.imWebhookBase + '/:provider/webhook', async (ctx) => {
    const provider = String(ctx.params['provider'] ?? '')
    if (provider !== 'wecom') throw new HttpError(405, 'method_not_allowed')
    const cfg = config.imWebhook?.wecom
    if (cfg === undefined) throw new HttpError(404, 'im_provider_not_configured')
    const msg = verifyWeComWebhook('', ctx.url.searchParams, cfg)
    ctx.res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' })
    ctx.res.end(msg.challenge ?? '')
  })

  router.post(API.imWebhookBase + '/:provider/webhook', async (ctx) => {
    const providerRaw = String(ctx.params['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(404, 'unknown_im_provider')
    }
    const provider = providerRaw as ImProvider
    const rawBody = await readText(ctx.req, 256_000)
    const imCfg = config.imWebhook
    let verified
    if (provider === 'feishu') {
      if (imCfg?.feishu === undefined) throw new HttpError(404, 'im_provider_not_configured')
      verified = verifyFeishuWebhook(rawBody, ctx.req.headers, imCfg.feishu)
      if (verified.challenge !== undefined) {
        sendJson(ctx.res, 200, { challenge: verified.challenge })
        return
      }
    } else if (provider === 'dingtalk') {
      if (imCfg?.dingtalk === undefined) throw new HttpError(404, 'im_provider_not_configured')
      verified = verifyDingTalkWebhook(rawBody, ctx.req.headers, imCfg.dingtalk)
    } else if (provider === 'wecom') {
      if (imCfg?.wecom === undefined) throw new HttpError(404, 'im_provider_not_configured')
      verified = verifyWeComWebhook(rawBody, ctx.url.searchParams, imCfg.wecom)
      if (verified.challenge !== undefined) {
        ctx.res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' })
        ctx.res.end(verified.challenge)
        return
      }
    } else {
      throw new HttpError(404, 'im_provider_not_configured')
    }
    const result = await imDispatch.handleInbound(webhookToCanonicalEvent(verified))
    sendJson(ctx.res, 200, result)
  })

  router.get('/admin/api/im-channels', async (ctx) => {
    await requireFullRead(ctx)
    const [accounts, personalCount] = await Promise.all([
      imStore.listAccounts({ includeRevoked: false }),
      imStore.countActivePersonalAccounts(),
    ])
    const dir = activeDirectoryConfig()
    const reusableIdentityProviders: Record<string, Record<string, unknown>> = {}
    if (dir?.kind === 'feishu') {
      const isLark = dir.feishu.apiUrl.toLowerCase().includes('larksuite')
      reusableIdentityProviders['feishu'] = {
        configured: true,
        appId: dir.feishu.appId,
        platform: isLark ? 'lark' : 'feishu',
        apiUrl: dir.feishu.apiUrl,
        accountsUrl: dir.feishu.accountsUrl,
      }
    } else if (dir?.kind === 'dingtalk') {
      reusableIdentityProviders['dingtalk'] = {
        configured: true,
        clientId: dir.dingtalk.clientId,
        apiUrl: dir.dingtalk.apiUrl,
        oapiUrl: dir.dingtalk.oapiUrl,
      }
    }
    sendJson(ctx.res, 200, {
      gatewayConfigured: imGatewayClient !== undefined,
      maxPersonalAccounts: config.imGateway?.maxPersonalAccounts ?? 100,
      activePersonalAccounts: personalCount,
      capabilities: listImChannelCapabilities(),
      reusableIdentityProviders,
      accounts,
    })
  })

  router.post('/admin/api/im-channels', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const providerRaw = String(body['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const driver = getImChannelDriver(providerRaw)
    if (driver === undefined || !driver.capabilities.scopes.includes('tenant')) {
      throw new HttpError(400, 'tenant_scope_not_supported', 'This IM provider does not support tenant-level channel accounts')
    }
    const credentials: Record<string, string> = {}
    let endpoints: Record<string, string> | undefined
    const reusedIdentity = body['reuseIdentity'] === true
    if (reusedIdentity) {
      // Never accept caller-supplied endpoints when reusing secadmin-owned identity source credentials.
      const dir = activeDirectoryConfig()
      if (providerRaw === 'feishu') {
        if (dir?.kind !== 'feishu') {
          throw new HttpError(400, 'identity_provider_not_configured', 'Feishu directory identity source is not configured')
        }
        const isLark = dir.feishu.apiUrl.toLowerCase().includes('larksuite')
        credentials['appId'] = dir.feishu.appId
        credentials['appSecret'] = dir.feishu.appSecret
        credentials['platform'] = isLark ? 'lark' : 'feishu'
        const rawDirEndpoints: Record<string, string> = {
          ...(dir.feishu.apiUrl !== '' ? { apiBase: dir.feishu.apiUrl } : {}),
          ...(dir.feishu.accountsUrl !== '' ? { accountsBase: dir.feishu.accountsUrl } : {}),
        }
        endpoints = parseAndValidateImEndpoints(rawDirEndpoints)
      } else if (providerRaw === 'dingtalk') {
        if (dir?.kind !== 'dingtalk') {
          throw new HttpError(400, 'identity_provider_not_configured', 'DingTalk directory identity source is not configured')
        }
        credentials['clientId'] = dir.dingtalk.clientId
        credentials['clientSecret'] = dir.dingtalk.clientSecret
        const rawDirEndpoints: Record<string, string> = {
          ...(dir.dingtalk.apiUrl !== '' ? { apiBase: dir.dingtalk.apiUrl } : {}),
          ...(dir.dingtalk.oapiUrl !== '' ? { oapiBase: dir.dingtalk.oapiUrl } : {}),
        }
        endpoints = parseAndValidateImEndpoints(rawDirEndpoints)
      } else {
        throw new HttpError(400, 'identity_reuse_not_supported', 'Only Feishu and DingTalk support reusing identity source credentials')
      }
      if (body['credentials'] !== null && typeof body['credentials'] === 'object' && !Array.isArray(body['credentials'])) {
        const extra = body['credentials'] as Record<string, unknown>
        if (providerRaw === 'dingtalk' && typeof extra['cardTemplateId'] === 'string' && extra['cardTemplateId'].trim() !== '') {
          credentials['cardTemplateId'] = extra['cardTemplateId'].trim()
        }
      }
    } else {
      endpoints = parseAndValidateImEndpoints(body['endpoints'])
      const credEndpointOverrides: Record<string, string> = {}
      if (body['credentials'] !== null && typeof body['credentials'] === 'object' && !Array.isArray(body['credentials'])) {
        for (const [k, v] of Object.entries(body['credentials'] as Record<string, unknown>)) {
          if (typeof v !== 'string' || v.trim() === '') continue
          const trimmed = v.trim()
          if (k === 'wsUrl' || k === 'apiBase' || k === 'oapiBase' || k === 'accountsBase' || k === 'cdnBase') {
            credEndpointOverrides[k] = trimmed
          }
          credentials[k] = trimmed
        }
      }
      if (Object.keys(credEndpointOverrides).length > 0) {
        parseAndValidateImEndpoints(credEndpointOverrides)
      }
      const requiredKeys: readonly string[] = providerRaw === 'wecom'
        ? ['botId', 'secret']
        : providerRaw === 'feishu'
          ? ['appId', 'appSecret']
          : ['clientId', 'clientSecret']
      if (requiredKeys.some((k) => !credentials[k])) {
        throw new HttpError(400, 'missing_im_credentials', `Missing required credentials: ${requiredKeys.join(', ')}`)
      }
    }
    const created = await imStore.createAccount({
      provider: providerRaw as ImProvider,
      scope: 'tenant',
      label: typeof body['label'] === 'string' ? body['label'] : providerRaw,
      transportMode: 'plugin_gateway',
      externalBotId: typeof body['externalBotId'] === 'string' && body['externalBotId'].trim() !== ''
        ? body['externalBotId'].trim()
        : (credentials['botId'] ?? credentials['appId'] ?? credentials['clientId'] ?? null),
      credentials,
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(reusedIdentity ? { reusedIdentity: true } : {}),
      enabled: body['enabled'] !== false,
      poolTag: typeof body['poolTag'] === 'string' ? body['poolTag'] : 'default',
      createdBy: me.id,
    })
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_account.created',
      target: created.id,
      detail: { provider: created.provider, scope: created.scope, label: created.label, reusedIdentity },
    })
    sendJson(ctx.res, 201, created)
  })

  router.put('/admin/api/im-channels/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const existingRow = await imStore.getAccountRow(id)
    if (existingRow === undefined || existingRow.revoked_at !== null) throw new HttpError(404, 'im_account_not_found')
    if (existingRow.scope !== 'tenant') {
      throw new HttpError(403, 'forbidden', 'personal IM accounts cannot be modified by administrators; use /revoke instead')
    }
    const existingCfg = imStore.unsealAccountConfig(existingRow)
    const body = await readJsonObject(ctx.req)
    let credentials: Record<string, string> | undefined
    const clearCredentialKeys: string[] = []
    const credEndpointOverrides: Record<string, string> = {}
    if (body['credentials'] !== null && typeof body['credentials'] === 'object' && !Array.isArray(body['credentials'])) {
      credentials = {}
      for (const [k, v] of Object.entries(body['credentials'] as Record<string, unknown>)) {
        if (existingRow.provider === 'dingtalk' && k === 'cardTemplateId' && typeof v === 'string' && v.trim() === '') {
          clearCredentialKeys.push('cardTemplateId')
          continue
        }
        if (typeof v === 'string' && v.trim() !== '') {
          const trimmed = v.trim()
          if (k === 'wsUrl' || k === 'apiBase' || k === 'oapiBase' || k === 'accountsBase' || k === 'cdnBase') {
            credEndpointOverrides[k] = trimmed
          }
          credentials[k] = trimmed
        }
      }
      if (Object.keys(credentials).length === 0) credentials = undefined
    }
    const validatedCredEndpoints = Object.keys(credEndpointOverrides).length > 0
      ? parseAndValidateImEndpoints(credEndpointOverrides)
      : undefined
    const endpoints = parseAndValidateImEndpoints(body['endpoints'])
    if (endpoints !== undefined || validatedCredEndpoints !== undefined) {
      if (existingCfg.reusedIdentity === true) {
        throw new HttpError(403, 'reused_identity_endpoints_locked', 'Endpoints of identity-reused channels are managed by the identity source')
      }
      const hasNewSecret = credentials !== undefined && (
        (existingRow.provider === 'wecom' && credentials['secret'] !== undefined)
        || (existingRow.provider === 'feishu' && credentials['appSecret'] !== undefined)
        || (existingRow.provider === 'dingtalk' && credentials['clientSecret'] !== undefined)
      )
      if (!hasNewSecret) {
        throw new HttpError(400, 'credentials_required_for_endpoint_change', 'Changing endpoints requires re-entering the channel secret')
      }
    }
    const updated = await imStore.updateAccount(id, {
      ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
      ...(typeof body['externalBotId'] === 'string' ? { externalBotId: body['externalBotId'].trim() } : {}),
      ...(credentials !== undefined ? { credentials } : {}),
      ...(clearCredentialKeys.length > 0 ? { clearCredentialKeys } : {}),
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
      ...(typeof body['poolTag'] === 'string' ? { poolTag: body['poolTag'] } : {}),
    })
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_account.updated',
      target: updated.id,
      detail: { provider: updated.provider, enabled: updated.enabled, revision: updated.revision },
    })
    sendJson(ctx.res, 200, updated)
  })

  router.delete('/admin/api/im-channels/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const existingRow = await imStore.getAccountRow(id)
    if (existingRow === undefined || existingRow.revoked_at !== null) throw new HttpError(404, 'im_account_not_found')
    if (existingRow.scope !== 'tenant') {
      throw new HttpError(403, 'forbidden', 'personal IM accounts must be revoked via /revoke')
    }
    const ok = await imStore.revokeAccount(id)
    if (!ok) throw new HttpError(404, 'im_account_not_found')
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_account.deleted',
      target: id,
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/im-channels/:id/revoke', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (!caps.canManageSystem && !caps.canManageSecurity) {
      throw new HttpError(403, 'forbidden', 'only system or security administrators may revoke IM channel accounts')
    }
    const id = ctx.params['id'] ?? ''
    const ok = await imStore.revokeAccount(id)
    if (!ok) throw new HttpError(404, 'im_account_not_found')
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_account.revoked',
      target: id,
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/im-channels/:id/doctor', async (ctx) => {
    await requireSystemWrite(ctx)
    if (imGatewayClient === undefined) throw new HttpError(503, 'im_gateway_not_configured')
    const id = ctx.params['id'] ?? ''
    const row = await imStore.getAccountRow(id)
    if (row === undefined || row.revoked_at !== null) throw new HttpError(404, 'im_account_not_found')
    if (row.scope !== 'tenant') {
      throw new HttpError(403, 'forbidden', 'cannot run diagnostics on personal IM accounts')
    }
    const cfg = imStore.unsealAccountConfig(row)
    const report = await imGatewayClient.doctor({
      accountId: row.id,
      provider: row.provider,
      credentials: cfg.credentials,
      enabled: Number(row.enabled) !== 0,
      ...(cfg.endpoints !== undefined ? { endpoints: cfg.endpoints } : {}),
    })
    sendJson(ctx.res, 200, report)
  })

  router.get('/admin/api/im-channels/:id/chats', async (ctx) => {
    await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const row = await imStore.getAccountRow(id)
    if (row === undefined || row.revoked_at !== null) throw new HttpError(404, 'im_account_not_found')
    if (row.scope !== 'tenant') {
      throw new HttpError(403, 'forbidden', 'cannot list chats for personal IM accounts')
    }
    if (imGatewayClient === undefined) {
      sendJson(ctx.res, 200, { groups: [] })
      return
    }
    try {
      const groups = await imGatewayClient.listGroups(id)
      sendJson(ctx.res, 200, { groups })
    } catch (err) {
      throw new HttpError(502, 'im_gateway_list_groups_failed', err instanceof Error ? err.message : String(err))
    }
  })

  router.post('/admin/api/im-channels/provision/start', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    if (imGatewayClient === undefined) throw new HttpError(503, 'im_gateway_not_configured')
    const body = await readJsonObject(ctx.req)
    const providerRaw = String(body['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const driver = getImChannelDriver(providerRaw)
    if (driver === undefined || !driver.capabilities.scopes.includes('tenant') || !driver.capabilities.provisionModes.includes('qr')) {
      throw new HttpError(400, 'qr_provision_not_supported', 'This provider does not support tenant-level QR provisioning')
    }
    const label = typeof body['label'] === 'string' && body['label'].trim() !== '' ? body['label'].trim() : providerRaw
    const endpoints = parseAndValidateImEndpoints(body['endpoints'])
    const product = body['product'] === 'lark' ? 'lark' : body['product'] === 'feishu' ? 'feishu' : undefined
    pruneImProvisionSessions()
    const session = await imGatewayClient.startProvision({
      provider: providerRaw,
      label,
      ...(product !== undefined ? { product } : {}),
      ...(endpoints !== undefined ? { endpoints } : {}),
    })
    imProvisionSessions.set(session.sessionId, {
      scope: 'tenant',
      ownerUserId: me.id,
      provider: providerRaw as ImProvider,
      label,
      ...(endpoints !== undefined ? { endpoints } : {}),
      expiresAt: session.expiresAt,
    })
    sendJson(ctx.res, 201, session)
  })

  router.get('/admin/api/im-channels/provision/poll/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    if (imGatewayClient === undefined) throw new HttpError(503, 'im_gateway_not_configured')
    pruneImProvisionSessions()
    const qrId = ctx.params['id'] ?? ''
    const existingPoll = imProvisionPolling.get(qrId)
    if (existingPoll !== undefined) {
      sendJson(ctx.res, 200, await existingPoll)
      return
    }
    const meta = imProvisionSessions.get(qrId)
    if (meta === undefined || meta.scope !== 'tenant') {
      throw new HttpError(404, 'provision_session_not_found')
    }
    const pollTask = (async (): Promise<object> => {
      const result = await imGatewayClient.pollProvision(qrId)
      if (result.status !== 'confirmed') {
        if (result.status === 'expired' || result.status === 'denied') imProvisionSessions.delete(qrId)
        return result
      }
      imProvisionSessions.delete(qrId)
      const resolvedEndpoints = result.endpoints !== undefined
        ? parseAndValidateImEndpoints(result.endpoints)
        : meta.endpoints
      // Seal credentials server-side; never expose plaintext tokens to the console browser.
      const created = await imStore.createAccount({
        provider: meta.provider,
        scope: 'tenant',
        label: meta.label,
        transportMode: 'plugin_gateway',
        externalBotId: result.externalBotId ?? null,
        credentials: result.credentials,
        ...(resolvedEndpoints !== undefined ? { endpoints: resolvedEndpoints } : {}),
        enabled: true,
        createdBy: me.id,
      })
      void imGatewayClient.wake()
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'im_account.created',
        target: created.id,
        detail: { provider: created.provider, scope: created.scope, label: created.label },
      })
      return { status: 'confirmed', account: created }
    })()
    imProvisionPolling.set(qrId, pollTask)
    try {
      sendJson(ctx.res, 200, await pollTask)
    } finally {
      imProvisionPolling.delete(qrId)
    }
  })

  router.post('/admin/api/im-bind-codes', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
    const account = accountId !== '' ? await imStore.getAccountRow(accountId) : undefined
    if (accountId !== '' && (account === undefined || account.scope !== 'tenant' || account.revoked_at !== null)) {
      throw new HttpError(404, 'im_account_not_found')
    }
    const providerRaw = account?.provider ?? String(body['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const targetKind = String(body['targetKind'] ?? '') as ImBindingTargetKind
    if (targetKind !== 'service_job' && targetKind !== 'computer_node') {
      throw new HttpError(400, 'invalid_target_kind', 'group bind code only supports service_job or computer_node')
    }
    const allowedUserIds = Array.isArray(body['allowedUserIds']) ? body['allowedUserIds'].map(String).filter(Boolean) : []
    const allowedDeptIds = Array.isArray(body['allowedDeptIds']) ? body['allowedDeptIds'].map(String).filter(Boolean) : []
    if (targetKind === 'computer_node' && allowedUserIds.length === 0 && allowedDeptIds.length === 0) {
      throw new HttpError(400, 'group_allowlist_required', 'computer_node group bind code requires allowedUserIds or allowedDeptIds')
    }
    const created = await imStore.createBindCode({
      kind: 'group_binding',
      accountId,
      provider: providerRaw as ImProvider,
      targetKind,
      targetUserId: typeof body['targetUserId'] === 'string' ? body['targetUserId'] : null,
      targetJobId: typeof body['targetJobId'] === 'string' ? body['targetJobId'] : null,
      targetDeviceId: typeof body['targetDeviceId'] === 'string' ? body['targetDeviceId'] : null,
      allowedUserIds,
      allowedDeptIds,
      allowPromptOverride: body['allowPromptOverride'] === true,
      createdBy: me.id,
    })
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_bind_code.created',
      target: created.id,
      detail: { provider: providerRaw, accountId, targetKind },
    })
    sendJson(ctx.res, 201, created)
  })

  router.get('/admin/api/im-bindings', async (ctx) => {
    await requireFullRead(ctx)
    const rawProvider = ctx.url.searchParams.get('provider') ?? undefined
    const provider = rawProvider !== undefined && (IM_PROVIDERS as readonly string[]).includes(rawProvider)
      ? rawProvider as ImProvider
      : undefined
    const bindings = await imStore.listBindings(provider)
    const imCfg = config.imWebhook
    const configured = {
      feishu: Boolean(imCfg?.feishu && (imCfg.feishu.encryptKey || imCfg.feishu.verificationToken)),
      dingtalk: Boolean(imCfg?.dingtalk?.signSecret),
      wecom: Boolean(imCfg?.wecom && imCfg.wecom.callbackToken && imCfg.wecom.callbackAesKey && imCfg.wecom.corpId),
    }
    sendJson(ctx.res, 200, { bindings, configured, gatewayConfigured: imGatewayClient !== undefined, publicUrl: config.publicUrl })
  })

  router.post('/admin/api/im-bindings', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const saved = await imStore.saveBinding({
      provider: String(body['provider'] ?? '') as ImProvider,
      accountId: typeof body['accountId'] === 'string' ? body['accountId'] : '',
      externalChatId: String(body['externalChatId'] ?? ''),
      externalUserId: typeof body['externalUserId'] === 'string' ? body['externalUserId'] : null,
      targetKind: String(body['targetKind'] ?? '') as ImBindingTargetKind,
      targetUserId: String(body['targetUserId'] ?? ''),
      targetDeviceId: typeof body['targetDeviceId'] === 'string' ? body['targetDeviceId'] : null,
      targetJobId: typeof body['targetJobId'] === 'string' ? body['targetJobId'] : null,
      allowedUserIds: Array.isArray(body['allowedUserIds']) ? body['allowedUserIds'].map(String) : undefined,
      allowedDeptIds: Array.isArray(body['allowedDeptIds']) ? body['allowedDeptIds'].map(String) : undefined,
      allowPromptOverride: body['allowPromptOverride'] === true,
      enabled: body['enabled'] !== false,
    }, me.id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_binding.created',
      target: saved.id,
      detail: { provider: saved.provider, accountId: saved.accountId, externalChatId: saved.externalChatId, targetKind: saved.targetKind },
    })
    sendJson(ctx.res, 201, saved)
  })

  router.put('/admin/api/im-bindings/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const id = ctx.params['id'] ?? ''
    const hasExternalUserId = Object.prototype.hasOwnProperty.call(body, 'externalUserId') && body['externalUserId'] !== undefined
    const saved = await imStore.saveBinding({
      provider: String(body['provider'] ?? '') as ImProvider,
      accountId: typeof body['accountId'] === 'string' ? body['accountId'] : '',
      externalChatId: String(body['externalChatId'] ?? ''),
      ...(hasExternalUserId ? { externalUserId: typeof body['externalUserId'] === 'string' ? body['externalUserId'] : null } : {}),
      targetKind: String(body['targetKind'] ?? '') as ImBindingTargetKind,
      targetUserId: String(body['targetUserId'] ?? ''),
      targetDeviceId: typeof body['targetDeviceId'] === 'string' ? body['targetDeviceId'] : null,
      targetJobId: typeof body['targetJobId'] === 'string' ? body['targetJobId'] : null,
      allowedUserIds: Array.isArray(body['allowedUserIds']) ? body['allowedUserIds'].map(String) : undefined,
      allowedDeptIds: Array.isArray(body['allowedDeptIds']) ? body['allowedDeptIds'].map(String) : undefined,
      allowPromptOverride: body['allowPromptOverride'] === true,
      enabled: body['enabled'] !== false,
    }, me.id, id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_binding.updated',
      target: saved.id,
      detail: { provider: saved.provider, enabled: saved.enabled },
    })
    sendJson(ctx.res, 200, saved)
  })

  router.delete('/admin/api/im-bindings/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const deleted = await imStore.deleteBinding(id)
    if (!deleted) throw new HttpError(404, 'im_binding_not_found')
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_binding.deleted',
      target: id,
    })
    sendJson(ctx.res, 200, { ok: true })
  })
}
