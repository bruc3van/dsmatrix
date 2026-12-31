import type { AppContext } from '../app-context.ts'
import { CONSOLE_COOKIE, MAX_APPROVAL_SCREENSHOT_BYTES, parseBoundedInt, PNG_MAGIC, requestedProtocol, str } from '../app-helpers.ts'
import { openArtifactStream, putArtifactBlobFromBuffer, putArtifactBlobFromStream } from '../artifacts.ts'
import { getRunInputAttachment } from '../im/inbound-attachments.ts'
import type { BrowserGatewayCaller } from '../browser-gateway.ts'
import { bearer, type Context, cookies, HttpError, readBuffer, readJsonObject, readText, type Router, sendJson } from '../http.ts'
import { decodeKbHeader, formatRfc5987Attachment } from '../knowledge-store.ts'
import type { User } from '../store.ts'
import { WEB_COOKIE } from '../web-proxy.ts'
import { API, type ApprovalRequestKind, DEVICE_ID_HEADER, mergeProfiles, PROTOCOL_HEADER, RUNNER_ID_HEADER, RUNNER_LEASE_HEADER, RUNNER_PROOF_HEADER, type RunnerCompleteRequest, type RunnerEventInput } from '@dsmatrix/protocol'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'

export function registerRunnerRoutes(router: Router, app: AppContext): void {
  const { config, db, store, auth, securityStore, composer, browserGateway, approvalStore, automationStore, imOutbound, signArtifactDownloadTicket, verifyArtifactDownloadTicket } = app
  const { device, requireFullRead, assertRunnerProofHeadersPresent, authenticateRunnerRequest } = app.guards

  router.post(API.runnerRegister, async (ctx) => {
    const body = await readJsonObject(ctx.req)
    const runner = await automationStore.registerRunner({
      token: str(body['token'], 'token'),
      name: str(body['name'], 'name'),
      publicKey: str(body['publicKey'], 'publicKey'),
      labels: body['labels'],
      ...(typeof body['maxConcurrency'] === 'number' ? { maxConcurrency: body['maxConcurrency'] } : {}),
      ...(typeof body['version'] === 'string' ? { version: body['version'] } : {}),
    })
    const keys = await store.publicKeys()
    sendJson(ctx.res, 201, {
      runnerId: runner.id,
      tenantId: runner.tenant_id,
      departmentId: runner.department_id,
      name: runner.name,
      labels: JSON.parse(runner.labels_json) as string[],
      maxConcurrency: runner.max_concurrency,
      serverUrl: config.publicUrl,
      organization: { id: store.tenantId, name: (await store.tenant()).name },
      keys,
    })
  })

  router.post(API.runnerPoll, async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 64_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText)
    let body: Record<string, unknown> = {}
    if (bodyText.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(bodyText)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>
        }
      } catch {
        throw new HttpError(400, 'invalid_json')
      }
    }
    if (typeof body['version'] === 'string' && body['version'].trim() !== '') {
      await db.run('UPDATE runners SET version = $1 WHERE tenant_id = $2 AND id = $3', [body['version'].trim().slice(0, 64), store.tenantId, runner.id])
    }
    const availableSlots = typeof body['availableSlots'] === 'number' ? body['availableSlots'] : 1
    if (availableSlots < 1) {
      sendJson(ctx.res, 200, { run: null, pollIntervalMs: 3000 })
      return
    }
    const protocol = requestedProtocol(ctx.req.headers[PROTOCOL_HEADER], 17)
    const run = await automationStore.pollNextRun(runner, { skillBlobs: body['skillBlobs'] !== false, protocol })
    sendJson(ctx.res, 200, { run, pollIntervalMs: run === null ? 3000 : 100 })
  })

  async function authenticateBrowserCaller(ctx: Context): Promise<{ caller: BrowserGatewayCaller; body: Record<string, unknown> }> {
    const runnerIdHeader = ctx.req.headers[RUNNER_ID_HEADER]
    const runnerProofHeader = ctx.req.headers[RUNNER_PROOF_HEADER]
    const isRunner = typeof runnerIdHeader === 'string' && runnerIdHeader.trim() !== ''
      && typeof runnerProofHeader === 'string' && runnerProofHeader.trim() !== ''

    const rankSecurityProfile = (tier: 'relaxed' | 'standard' | 'strict' | undefined): number => {
      if (tier === 'strict') return 3
      if (tier === 'standard') return 2
      if (tier === 'relaxed') return 1
      return 0
    }
    const strictestSecurityProfile = (
      a: 'relaxed' | 'standard' | 'strict' | undefined,
      b: 'relaxed' | 'standard' | 'strict' | undefined,
    ): 'relaxed' | 'standard' | 'strict' | undefined => (rankSecurityProfile(a) >= rankSecurityProfile(b) ? a : b)

    const computePolicyForPerson = async (
      person: User,
      securityProfileOverride?: 'relaxed' | 'standard' | 'strict',
    ) => {
      const [profiles, wsPolicy] = await Promise.all([
        store.profilesFor(person),
        composer.effectiveWorkspacePolicy(person),
      ])
      const merged = mergeProfiles(profiles.map((p) => p.spec))
      const secTier = strictestSecurityProfile(merged.securityProfile, securityProfileOverride)
      const effectiveSec = await securityStore.effectiveClientSecurity(person, secTier)
      const networkDenied = merged.tools?.denyCapabilities?.includes('network') === true
        || merged.tools?.deny?.includes('dsmatrix_browser_navigate') === true
      return {
        browserPoolEnabled: wsPolicy.browserPoolEnabled,
        networkDenied,
        networkEgressPolicy: effectiveSec.security.network?.egress,
      }
    }

    if (isRunner) {
      const bodyText = await readText(ctx.req, 2 * 1024 * 1024)
      const runner = await authenticateRunnerRequest(ctx, bodyText, { allowDisabled: true })
      const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER].trim() : ''
      if (leaseToken === '') throw new HttpError(401, 'missing_lease_token', 'active runner lease token is required')
      const runRow = await db.get<{
        id: string
        user_id: string
        runner_id: string | null
        lease_token: string | null
        lease_expires_at: number | null
        status: string
        cancelled: number
        security_profile: string
      }>(
        `SELECT id, user_id, runner_id, lease_token, lease_expires_at, status, cancelled, security_profile
         FROM task_runs
         WHERE tenant_id = $1 AND runner_id = $2 AND lease_token = $3
           AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         LIMIT 1`,
        [store.tenantId, runner.id, leaseToken],
      )
      if (
        runRow === undefined
        || Number(runRow.cancelled) === 1
        || runRow.lease_expires_at === null
        || Number(runRow.lease_expires_at) <= Date.now()
      ) {
        throw new HttpError(403, 'invalid_run_lease', 'active run lease is required for browser pool access')
      }
      const person = await store.user(runRow.user_id)
      if (person === undefined || person.status !== 'active') throw new HttpError(403, 'user_disabled')
      let body: Record<string, unknown> = {}
      if (bodyText.trim() !== '') {
        try {
          const parsed: unknown = JSON.parse(bodyText)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          }
        } catch {
          throw new HttpError(400, 'invalid_json')
        }
      }
      const secProfile = runRow.security_profile === 'relaxed' || runRow.security_profile === 'standard' || runRow.security_profile === 'strict'
        ? runRow.security_profile
        : undefined
      const effective = await computePolicyForPerson(person, secProfile)
      return {
        caller: {
          kind: 'runner',
          person,
          deviceId: null,
          runnerId: runner.id,
          runId: runRow.id,
          ownerKey: person.id,
          actorType: 'system',
          actorId: runner.id,
          browserPoolEnabled: effective.browserPoolEnabled,
          networkDenied: effective.networkDenied,
          ...(effective.networkEgressPolicy !== undefined ? { networkEgressPolicy: effective.networkEgressPolicy } : {}),
        },
        body,
      }
    }

    const { person, deviceId, body } = await device(ctx, { touchActivity: true, maxBodyBytes: 2 * 1024 * 1024 })
    const bodyObj = body !== null && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {}
    const effective = await computePolicyForPerson(person)
    return {
      caller: {
        kind: 'device',
        person,
        deviceId,
        runnerId: null,
        runId: null,
        ownerKey: person.id,
        actorType: 'device',
        actorId: person.id,
        browserPoolEnabled: effective.browserPoolEnabled,
        networkDenied: effective.networkDenied,
        ...(effective.networkEgressPolicy !== undefined ? { networkEgressPolicy: effective.networkEgressPolicy } : {}),
      },
      body: bodyObj,
    }
  }

  router.post(API.browserNavigate, async (ctx) => {
    const { caller, body } = await authenticateBrowserCaller(ctx)
    sendJson(ctx.res, 200, await browserGateway.navigate(caller, body))
  })

  router.post(API.browserInteract, async (ctx) => {
    const { caller, body } = await authenticateBrowserCaller(ctx)
    sendJson(ctx.res, 200, await browserGateway.interact(caller, body))
  })

  router.post(API.browserScreenshot, async (ctx) => {
    const { caller, body } = await authenticateBrowserCaller(ctx)
    sendJson(ctx.res, 200, await browserGateway.screenshot(caller, body))
  })

  router.post(API.browserClose, async (ctx) => {
    const { caller, body } = await authenticateBrowserCaller(ctx)
    sendJson(ctx.res, 200, await browserGateway.close(caller, body))
  })

  router.post(API.runnerRuns + '/:id/heartbeat', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 64_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText, { allowDisabled: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    let body: Record<string, unknown> = {}
    if (bodyText.trim() !== '') {
      try { body = JSON.parse(bodyText) as Record<string, unknown> } catch { throw new HttpError(400, 'invalid_json') }
    }
    const statusRaw = body['status']
    const status = statusRaw === 'running' || statusRaw === 'awaiting_approval' || statusRaw === 'awaiting_takeover' ? statusRaw : undefined
    const dshSessionId = typeof body['dshSessionId'] === 'string' && body['dshSessionId'].trim() !== '' ? body['dshSessionId'].trim() : undefined
    const out = await automationStore.heartbeatRun(ctx.params['id'] ?? '', runner.id, leaseToken, { status, dshSessionId })
    sendJson(ctx.res, 200, out)
  })

  router.post(API.runnerRuns + '/:id/events', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 4 * 1024 * 1024)
    const runner = await authenticateRunnerRequest(ctx, bodyText, { allowDisabled: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    let body: { events?: unknown }
    try { body = JSON.parse(bodyText) as { events?: unknown } } catch { throw new HttpError(400, 'invalid_json') }
    if (!Array.isArray(body.events)) throw new HttpError(400, 'invalid_events', 'events must be an array')
    const out = await automationStore.ingestRunEvents(ctx.params['id'] ?? '', runner.id, leaseToken, body.events as RunnerEventInput[])
    sendJson(ctx.res, 200, out)
  })

  router.post(API.runnerRuns + '/:id/artifacts', async (ctx) => {
    const rejectStream = (err: HttpError): never => {
      ctx.req.resume()
      throw err
    }
    const runnerId = ctx.req.headers[RUNNER_ID_HEADER]
    const proof = ctx.req.headers[RUNNER_PROOF_HEADER]
    const rawBodySha = ctx.req.headers['x-dsmatrix-content-sha256']
    if (typeof rawBodySha !== 'string' || !/^[0-9a-f]{64}$/i.test(rawBodySha.trim())) {
      rejectStream(new HttpError(400, 'invalid_content_sha256', 'x-dsmatrix-content-sha256 header must be a 64-char hex SHA-256 digest'))
    }
    const expectedSha256 = (rawBodySha as string).trim().toLowerCase()
    const queryRelPath = ctx.url.searchParams.get('relPath')
    const headerRelPath = decodeKbHeader(ctx.req.headers['x-artifact-rel-path'])
    if (queryRelPath !== null && headerRelPath !== undefined && queryRelPath !== headerRelPath) {
      rejectStream(new HttpError(400, 'invalid_artifact_path', 'relPath query parameter and x-artifact-rel-path header must match'))
    }
    const relPath = queryRelPath ?? headerRelPath ?? ''
    let runner: Awaited<ReturnType<typeof automationStore.authenticateRunnerProof>>
    try {
      runner = await automationStore.authenticateRunnerProof(
        typeof runnerId === 'string' ? runnerId : undefined,
        typeof proof === 'string' ? proof : undefined,
        ctx.method,
        ctx.url.pathname + ctx.url.search,
        expectedSha256,
        Date.now(),
        { allowDisabled: true },
      )
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const runId = ctx.params['id'] ?? ''
    let normalizedRelPath: string
    try {
      normalizedRelPath = await automationStore.verifyActiveLeaseForArtifact(runId, runner.id, leaseToken, relPath)
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const mimeType = typeof ctx.req.headers['content-type'] === 'string' ? ctx.req.headers['content-type'] : undefined
    const blob = await putArtifactBlobFromStream(db, store.tenantId, config.artifactsDir, ctx.req, expectedSha256)
    const artifact = await automationStore.attachRunArtifact(runId, runner.id, leaseToken, normalizedRelPath, blob, mimeType)
    sendJson(ctx.res, 201, {
      id: artifact.id,
      runId: artifact.run_id,
      relPath: artifact.rel_path,
      sha256: artifact.sha256,
      sizeBytes: Number(artifact.size_bytes),
      mimeType: artifact.mime_type,
      createdAt: Number(artifact.created_at),
    })
  })

  router.get(API.runnerRuns + '/:id/input-attachments/:attachmentId', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const runner = await authenticateRunnerRequest(ctx, '', { allowDisabled: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const runId = ctx.params['id'] ?? ''
    const attachmentId = ctx.params['attachmentId'] ?? ''
    await automationStore.requireActiveLease(runId, runner.id, leaseToken)
    const att = await getRunInputAttachment(db, store.tenantId, runId, attachmentId)
    if (att === undefined) throw new HttpError(404, 'input_attachment_not_found')
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, att.sha256)
    if (opened === undefined) throw new HttpError(404, 'input_attachment_blob_not_found')
    ctx.res.writeHead(200, {
      'content-type': att.mime_type,
      'content-length': String(opened.sizeBytes),
      'x-dsmatrix-content-sha256': att.sha256,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    })
    try {
      await pipeline(opened.stream, ctx.res)
    } catch (streamErr) {
      const code = typeof streamErr === 'object' && streamErr !== null && 'code' in streamErr ? streamErr.code : undefined
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'EPIPE' && code !== 'ECONNRESET') {
        throw streamErr
      }
    }
  })

  router.post(API.runnerRuns + '/:id/complete', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 256_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText, { allowDisabled: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    let body: Record<string, unknown>
    try { body = JSON.parse(bodyText) as Record<string, unknown> } catch { throw new HttpError(400, 'invalid_json') }
    const payload: RunnerCompleteRequest = {
      ...(typeof body['dshSessionId'] === 'string' ? { dshSessionId: body['dshSessionId'] } : {}),
      exitCode: typeof body['exitCode'] === 'number' && Number.isSafeInteger(body['exitCode']) ? body['exitCode'] : null,
      exitSignal: typeof body['exitSignal'] === 'string' ? body['exitSignal'] : null,
      timedOut: body['timedOut'] === true,
      cancelled: body['cancelled'] === true,
      ...(typeof body['finalReason'] === 'string' ? { finalReason: body['finalReason'] } : {}),
      ...(typeof body['errorSummary'] === 'string' ? { errorSummary: body['errorSummary'] } : {}),
      ...(typeof body['assistantReplyText'] === 'string' ? { assistantReplyText: body['assistantReplyText'] } : {}),
    }
    const out = await automationStore.completeRun(ctx.params['id'] ?? '', runner.id, leaseToken, payload)
    sendJson(ctx.res, 200, out)
  })

  router.post(API.runnerRuns + '/:id/approvals/screenshot', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const expectedSha256 = typeof ctx.req.headers['x-dsmatrix-content-sha256'] === 'string'
      ? ctx.req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
      : ''
    if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
      ctx.req.resume()
      throw new HttpError(400, 'invalid_content_sha256', 'valid x-dsmatrix-content-sha256 header required')
    }
    let runnerId: string
    const runId = ctx.params['id'] ?? ''
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    try {
      const runner = await authenticateRunnerRequest(ctx, expectedSha256, { allowDisabled: true })
      runnerId = runner.id
      await automationStore.verifyActiveLeaseForArtifact(runId, runnerId, leaseToken, 'screenshot.png')
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const rawBuf = await readBuffer(ctx.req, MAX_APPROVAL_SCREENSHOT_BYTES)
    if (rawBuf.byteLength < 8 || !rawBuf.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new HttpError(400, 'invalid_screenshot_format', 'approval screenshot must be a valid PNG image')
    }
    const actualSha256 = createHash('sha256').update(rawBuf).digest('hex')
    if (actualSha256 !== expectedSha256) {
      throw new HttpError(400, 'checksum_mismatch', 'screenshot sha256 mismatch')
    }
    const blob = await putArtifactBlobFromBuffer(db, store.tenantId, config.artifactsDir, rawBuf)
    await approvalStore.recordScreenshotUpload(blob.sha256, `runner:${runnerId}`, runId)
    sendJson(ctx.res, 201, { sha256: blob.sha256, sizeBytes: blob.sizeBytes })
  })

  router.post(API.runnerRuns + '/:id/approvals', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 64_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText, { allowDisabled: true })
    const runId = ctx.params['id'] ?? ''
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    await automationStore.requireActiveLease(runId, runner.id, leaseToken)
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    let rec: Record<string, unknown> = {}
    if (bodyText.trim() !== '') {
      try { rec = JSON.parse(bodyText) as Record<string, unknown> } catch { throw new HttpError(400, 'invalid_json') }
    }
    const created = await approvalStore.createApproval(run.user_id, {
      runId,
      deviceId: run.device_id,
      runnerId: runner.id,
      kind: String(rec['kind'] ?? '') as ApprovalRequestKind,
      toolName: typeof rec['toolName'] === 'string' ? rec['toolName'] : null,
      reason: typeof rec['reason'] === 'string' ? rec['reason'] : '',
      payload: rec['payload'] !== null && typeof rec['payload'] === 'object' && !Array.isArray(rec['payload'])
        ? rec['payload'] as Record<string, unknown>
        : {},
      screenshotSha256: typeof rec['screenshotSha256'] === 'string' ? rec['screenshotSha256'] : null,
      ...(typeof rec['timeoutSeconds'] === 'number' ? { timeoutSeconds: rec['timeoutSeconds'] } : {}),
    }, Date.now(), {
      uploadedBy: `runner:${runner.id}`,
      requireActiveExecution: true,
      expectedRunnerId: runner.id,
      ...(leaseToken !== undefined ? { expectedLeaseToken: leaseToken } : {}),
    })
    await store.audit({
      actorType: 'system',
      actorId: runner.id,
      action: 'approval.requested',
      target: created.id,
      detail: { kind: created.kind, runId, runnerId: runner.id, toolName: created.toolName ?? '' },
    })
    void imOutbound.notifyApprovalCreated(created, run).catch(() => undefined)
    sendJson(ctx.res, 201, created)
  })

  router.get(API.runnerRuns + '/:id/approvals/:approvalId', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const runner = await authenticateRunnerRequest(ctx, '', { allowDisabled: true })
    const runId = ctx.params['id'] ?? ''
    const approvalId = ctx.params['approvalId'] ?? ''
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    await automationStore.requireActiveLease(runId, runner.id, leaseToken)
    const row = await approvalStore.getApprovalRow(approvalId)
    if (row === undefined || row.run_id !== runId || row.runner_id !== runner.id) {
      throw new HttpError(404, 'approval_not_found')
    }
    const waitMs = parseBoundedInt(ctx.url.searchParams.get('waitMs'), 0, 0, 25_000)
    if (waitMs > 0 && row.status === 'pending') {
      const ac = new AbortController()
      const onClose = (): void => ac.abort()
      ctx.req.once('close', onClose)
      try {
        const waited = await approvalStore.waitForDecision(approvalId, waitMs, ac.signal)
        if (waited === undefined) throw new HttpError(404, 'approval_not_found')
        sendJson(ctx.res, 200, waited)
        return
      } finally {
        ctx.req.off('close', onClose)
      }
    }
    const hydrated = await approvalStore.getApproval(approvalId)
    if (hydrated === undefined) throw new HttpError(404, 'approval_not_found')
    sendJson(ctx.res, 200, hydrated)
  })

  router.post(API.runnerRuns + '/:id/approvals/:approvalId/decision', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 16_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText, { allowDisabled: true })
    const runId = ctx.params['id'] ?? ''
    const approvalId = ctx.params['approvalId'] ?? ''
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    await automationStore.requireActiveLease(runId, runner.id, leaseToken)
    const row = await approvalStore.getApprovalRow(approvalId)
    if (row === undefined || row.run_id !== runId || row.runner_id !== runner.id) {
      throw new HttpError(404, 'approval_not_found')
    }
    let rec: Record<string, unknown> = {}
    if (bodyText.trim() !== '') {
      try { rec = JSON.parse(bodyText) as Record<string, unknown> } catch { throw new HttpError(400, 'invalid_json') }
    }
    // Runners may only cancel their own in-flight approvals on abort/timeout.
    if (rec['action'] !== 'cancel') {
      throw new HttpError(403, 'forbidden', 'runners may only cancel pending approvals')
    }
    const decided = await approvalStore.decideApproval(approvalId, { userId: `runner:${runner.id}`, runnerId: runner.id }, {
      action: 'cancel',
      ...(typeof rec['note'] === 'string' ? { note: rec['note'] } : {}),
    })
    await store.audit({
      actorType: 'system',
      actorId: runner.id,
      action: 'approval.decided',
      target: approvalId,
      detail: { action: 'cancel', runId, runnerId: runner.id },
    })
    sendJson(ctx.res, 200, decided)
  })

  router.post(API.artifacts + '/:id/download-ticket', async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    if (person.role === 'secadmin') {
      throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
    }
    const id = ctx.params['id'] ?? ''
    const art = await db.get<{ id: string; run_id: string }>(
      'SELECT id, run_id FROM task_run_artifacts WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, id],
    )
    if (art === undefined) throw new HttpError(404, 'artifact_not_found')
    const run = await automationStore.getRun(art.run_id)
    const isOwnedSvcRun = run !== undefined && run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run === undefined || (run.user_id !== person.id && run.triggered_by !== person.id && !isOwnedSvcRun)) {
      throw new HttpError(403, 'forbidden')
    }
    const issued = signArtifactDownloadTicket(art.id, person.id)
    const url = `${config.publicUrl.replace(/\/+$/u, '')}${API.artifacts}/${encodeURIComponent(art.id)}?ticket=${encodeURIComponent(issued.ticket)}`
    sendJson(ctx.res, 200, { ticket: issued.ticket, url, expiresAt: new Date(issued.expiresAt).toISOString() })
  })

  router.get(API.artifacts + '/:id', async (ctx) => {
    // Authenticate BEFORE querying task_run_artifacts; allow device proof, signed download ticket, console admin (non-secadmin), or owning web user.
    const id = ctx.params['id'] ?? ''
    let actorType: 'admin' | 'user' = 'admin'
    let actorId: string | undefined
    let checkMemberOwnerId: string | undefined
    const hasDeviceHeaders = bearer(ctx.req) !== undefined && typeof ctx.req.headers[DEVICE_ID_HEADER] === 'string'
    const ticketParam = ctx.url.searchParams.get('ticket') ?? ''
    const webCookie = cookies(ctx.req)[WEB_COOKIE]
    const consoleCookie = cookies(ctx.req)[CONSOLE_COOKIE]
    if (hasDeviceHeaders) {
      const { person } = await device(ctx)
      if (person.role === 'secadmin') {
        throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
      }
      actorType = 'user'
      actorId = person.id
      checkMemberOwnerId = person.id
    } else if (ticketParam !== '') {
      const verified = verifyArtifactDownloadTicket(ticketParam, id)
      if (verified === undefined) throw new HttpError(401, 'invalid_download_ticket')
      const ticketUser = await store.user(verified.userId)
      if (ticketUser === undefined || ticketUser.status !== 'active') throw new HttpError(401, 'unauthorized')
      if (ticketUser.role === 'secadmin') {
        throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
      }
      actorType = 'user'
      actorId = ticketUser.id
      checkMemberOwnerId = ticketUser.id
    } else {
      let authedAdmin = false
      if (consoleCookie !== undefined && consoleCookie !== '') {
        try {
          const me = await requireFullRead(ctx)
          if (me.role !== 'secadmin') {
            actorType = 'admin'
            actorId = me.id
            authedAdmin = true
          } else if (webCookie === undefined || webCookie === '') {
            throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
          }
        } catch (adminErr) {
          if (webCookie === undefined || webCookie === '') throw adminErr
        }
      }
      if (!authedAdmin && webCookie !== undefined && webCookie !== '') {
        const webCheck = await auth.authenticateWeb(webCookie, { touch: true })
        if (webCheck.status !== 'ok') throw new HttpError(401, webCheck.code)
        if (webCheck.person.role === 'secadmin') {
          throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
        }
        actorType = 'user'
        actorId = webCheck.person.id
        checkMemberOwnerId = webCheck.person.id
      } else if (!authedAdmin) {
        const me = await requireFullRead(ctx)
        if (me.role === 'secadmin') {
          throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
        }
        actorType = 'admin'
        actorId = me.id
      }
    }
    const art = await db.get<{ id: string; run_id: string; rel_path: string; sha256: string; mime_type: string | null }>(
      'SELECT id, run_id, rel_path, sha256, mime_type FROM task_run_artifacts WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, id],
    )
    if (art === undefined) throw new HttpError(404, 'artifact_not_found')
    const run = await automationStore.getRun(art.run_id)
    if (checkMemberOwnerId !== undefined) {
      const isOwnedSvcRun = run !== undefined && run.user_id !== checkMemberOwnerId && run.triggered_by !== checkMemberOwnerId
        ? await automationStore.isServiceAccountOwnedBy(run.user_id, checkMemberOwnerId)
        : false
      if (run === undefined || (run.user_id !== checkMemberOwnerId && run.triggered_by !== checkMemberOwnerId && !isOwnedSvcRun)) {
        throw new HttpError(403, 'forbidden')
      }
    } else if (actorType === 'admin') {
      const runOwner = run !== undefined ? await store.user(run.user_id) : undefined
      if (run === undefined || (runOwner?.account_kind !== 'service' && run.user_id !== actorId && run.triggered_by !== actorId)) {
        throw new HttpError(403, 'member_content_private', 'member task artifacts are private to the owning member')
      }
    }
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, art.sha256)
    if (opened === undefined) throw new HttpError(404, 'artifact_blob_not_found')
    await store.audit({
      actorType,
      actorId,
      action: 'artifact.downloaded',
      target: art.id,
      detail: { runId: art.run_id, relPath: art.rel_path, sizeBytes: opened.sizeBytes },
    })
    const fileName = art.rel_path.split('/').at(-1) ?? art.rel_path
    ctx.res.writeHead(200, {
      'content-type': art.mime_type ?? 'application/octet-stream',
      'content-length': String(opened.sizeBytes),
      'content-disposition': formatRfc5987Attachment(fileName),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'private, max-age=3600',
    })
    try {
      await pipeline(opened.stream, ctx.res)
    } catch (streamErr) {
      const code = typeof streamErr === 'object' && streamErr !== null && 'code' in streamErr ? streamErr.code : undefined
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'EPIPE' && code !== 'ECONNRESET') {
        throw streamErr
      }
    }
  })
}
