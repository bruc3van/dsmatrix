import { readJsonCapped } from './bounded-fetch.ts'
import { drainResponse, retiredMessage, SessionError, type SessionTransport, signInAgainMessage } from './session-transport.ts'
import { API, type ApprovalRequestRecord, type CreateApprovalRequestInput, createDeviceProof, type DecideApprovalRequestInput, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION } from '@dsmatrix/protocol'
import { createHash } from 'node:crypto'

  export async function getPersonalIm(tx: SessionTransport): Promise<Record<string, unknown>> {
    const response = await tx.call('GET', API.imPersonal, undefined, { returnClientError: true })
    return await tx.unwrapBusinessJson<Record<string, unknown>>(response, 128 * 1024, 'personal IM status')
  }

  export async function createPersonalImBindCode(tx: SessionTransport, provider: string, accountId?: string): Promise<Record<string, unknown>> {
    const response = await tx.call('POST', `${API.imPersonal}/bind-code`, {
      provider,
      ...(accountId !== undefined && accountId !== '' ? { accountId } : {}),
    }, { returnClientError: true })
    return await tx.unwrapBusinessJson<Record<string, unknown>>(response, 64 * 1024, 'personal IM bind code')
  }

  export async function startPersonalWeixinQr(tx: SessionTransport): Promise<Record<string, unknown>> {
    const response = await tx.call('POST', `${API.imPersonal}/weixin/qr/start`, {}, { returnClientError: true })
    return await tx.unwrapBusinessJson<Record<string, unknown>>(response, 64 * 1024, 'personal Weixin QR start')
  }

  export async function pollPersonalWeixinQr(tx: SessionTransport, qrId: string): Promise<Record<string, unknown>> {
    const response = await tx.call('GET', `${API.imPersonal}/weixin/qr/poll/${encodeURIComponent(qrId)}`, undefined, { returnClientError: true })
    return await tx.unwrapBusinessJson<Record<string, unknown>>(response, 64 * 1024, 'personal Weixin QR poll')
  }

  export async function unbindPersonalImAccount(tx: SessionTransport, accountId: string): Promise<{ ok: boolean }> {
    const response = await tx.call('DELETE', `${API.imPersonal}/accounts/${encodeURIComponent(accountId)}`, undefined, { returnClientError: true })
    const body = await tx.unwrapBusinessJson<{ ok?: unknown }>(response, 64 * 1024, 'unbind personal IM account')
    return { ok: body?.ok !== false }
  }

  export async function listApprovals(
    tx: SessionTransport,
    status?: string,
    options?: { cursor?: string; limit?: number; sort?: 'created_desc' | 'expires_asc' },
  ): Promise<{ approvals: ApprovalRequestRecord[]; hasMore?: boolean; nextCursor?: string | null }> {
    const params = new URLSearchParams()
    if (status !== undefined && status !== '') params.set('status', status)
    if (options?.cursor !== undefined && options.cursor !== '') params.set('cursor', options.cursor)
    if (options?.limit !== undefined && Number.isFinite(options.limit)) params.set('limit', String(Math.floor(options.limit)))
    if (options?.sort === 'created_desc' || options?.sort === 'expires_asc') params.set('sort', options.sort)
    const qs = params.toString()
    const query = qs !== '' ? `?${qs}` : undefined
    const response = await tx.call('GET', API.approvals, undefined, { ...(query !== undefined ? { query } : {}), returnClientError: true })
    const body = await tx.unwrapBusinessJson<{ approvals?: unknown; hasMore?: unknown; nextCursor?: unknown }>(response, 1024 * 1024, 'approvals list')
    return {
      approvals: Array.isArray(body?.approvals) ? body.approvals as ApprovalRequestRecord[] : [],
      ...(typeof body?.hasMore === 'boolean' ? { hasMore: body.hasMore } : {}),
      ...(typeof body?.nextCursor === 'string' || body?.nextCursor === null ? { nextCursor: body.nextCursor } : {}),
    }
  }

  export async function createApproval(tx: SessionTransport, input: CreateApprovalRequestInput): Promise<ApprovalRequestRecord> {
    const response = await tx.call('POST', API.approvals, input, { returnClientError: true })
    return await tx.unwrapBusinessJson<ApprovalRequestRecord>(response, 256 * 1024, 'create approval')
  }

  export async function getApproval(tx: SessionTransport, id: string, waitMs = 0, signal?: AbortSignal): Promise<ApprovalRequestRecord> {
    const query = waitMs > 0 ? `?waitMs=${String(waitMs)}` : undefined
    const response = await tx.call('GET', `${API.approvals}/${encodeURIComponent(id)}`, undefined, {
      ...(query !== undefined ? { query } : {}),
      timeoutMs: Math.max(20_000, waitMs + 10_000),
      returnClientError: true,
      signal,
    })
    return await tx.unwrapBusinessJson<ApprovalRequestRecord>(response, 256 * 1024, 'get approval')
  }

  export async function decideApproval(tx: SessionTransport, id: string, input: DecideApprovalRequestInput): Promise<ApprovalRequestRecord> {
    const response = await tx.call('POST', `${API.approvals}/${encodeURIComponent(id)}/decision`, input, { returnClientError: true })
    return await tx.unwrapBusinessJson<ApprovalRequestRecord>(response, 256 * 1024, 'decide approval')
  }

  export async function requestVncTicket(tx: SessionTransport, approvalId: string): Promise<{ ticket: string; url: string; expiresAt: string }> {
    const response = await tx.call('POST', `${API.approvals}/${encodeURIComponent(approvalId)}/vnc-ticket`, {}, { returnClientError: true })
    return await tx.unwrapBusinessJson<{ ticket: string; url: string; expiresAt: string }>(response, 64 * 1024, 'request vnc ticket')
  }

  export async function uploadApprovalScreenshot(tx: SessionTransport, png: Buffer, signal?: AbortSignal): Promise<{ sha256: string; sizeBytes: number }> {
    const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
    if (png.byteLength === 0 || png.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error('screenshot_size_invalid')
    }
    const digest = createHash('sha256').update(png).digest('hex')
    const path = `${API.approvals}/screenshot`
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const usedToken = await tx.bearer()
      let dev = tx.device()
      if (dev.record.deviceId === undefined) {
        await tx.ensureEnrolled(signal)
        dev = tx.device()
      }
      if (dev.record.deviceId === undefined) {
        throw new SessionError('sign-in-required', signInAgainMessage(tx.options.chinese, 'device not enrolled'), { httpStatus: 401, code: 'unauthorized' })
      }
      const proof = createDeviceProof(dev.privateKey, 'POST', path, Date.now(), digest)
      const res = await tx.fetch(new URL(path, tx.server), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + usedToken,
          [DEVICE_ID_HEADER]: dev.record.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          'content-type': 'image/png',
          'x-dsmatrix-content-sha256': digest,
        },
        body: new Uint8Array(png),
        signal: signal !== undefined ? AbortSignal.any([AbortSignal.timeout(20_000), signal]) : AbortSignal.timeout(20_000),
      })
      if (res.status === 401 && attempt === 0) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'upload screenshot error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'replayed_device_proof') continue
        if (tx.accessToken === usedToken) {
          tx.accessToken = undefined
          tx.accessExpiresAt = 0
        }
        continue
      }
      if (res.status === 403) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'upload screenshot error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'device_revoked' || errBody.error === 'user_disabled') {
          throw new SessionError('device-revoked', retiredMessage(tx.options.chinese, errBody.error), { httpStatus: 403, code: errBody.error })
        }
        throw new Error(errBody.error ?? 'forbidden')
      }
      return await tx.unwrapBusinessJson<{ sha256: string; sizeBytes: number }>(res, 64 * 1024, 'upload screenshot')
    }
    throw new SessionError('sign-in-required', signInAgainMessage(tx.options.chinese, 'session invalid'))
  }

  export async function fetchApprovalScreenshotDataUrl(tx: SessionTransport, id: string, signal?: AbortSignal): Promise<string | null> {
    const response = await tx.call('GET', `${API.approvals}/${encodeURIComponent(id)}/screenshot`, undefined, { returnClientError: true, signal })
    if (response.status === 404) {
      await drainResponse(response)
      return null
    }
    if (!response.ok) {
      await tx.unwrapBusinessJson(response, 64 * 1024, 'screenshot fetch')
    }
    const rawCt = (response.headers.get('content-type') ?? 'image/png').split(';')[0]?.trim().toLowerCase() ?? ''
    if (rawCt !== 'image/png' && rawCt !== 'image/jpeg' && rawCt !== 'image/webp') {
      await drainResponse(response)
      throw new Error('unsupported_screenshot_content_type')
    }
    const MAX_SHOT_BYTES = 8 * 1024 * 1024
    const chunks: Buffer[] = []
    let total = 0
    if (response.body !== null) {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined) {
          total += value.byteLength
          if (total > MAX_SHOT_BYTES) {
            await reader.cancel().catch(() => undefined)
            throw new Error('screenshot_too_large')
          }
          chunks.push(Buffer.from(value))
        }
      }
    }
    const buf = Buffer.concat(chunks)
    const isPng = buf.byteLength >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    const isJpeg = buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    const isWebp = buf.byteLength >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
    if (!isPng && !isJpeg && !isWebp) {
      throw new Error('invalid_screenshot_magic')
    }
    const verifiedMime = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : 'image/webp'
    return `data:${verifiedMime};base64,${buf.toString('base64')}`
  }
