import { readJsonCapped } from './bounded-fetch.ts'
import { drainResponse, retiredMessage, SessionError, type SessionTransport, signInAgainMessage } from './session-transport.ts'
import { API, type ComputerNodeRecord, createDeviceProof, type CreateMemberRunRequest, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, type DeviceRunPollResponse, type PersonalScheduleSyncChunkRequest, type PersonalScheduleSyncChunkResponse, type PersonalScheduleSyncRequest, type PersonalScheduleSyncResponse, PROTOCOL_HEADER, PROTOCOL_VERSION, RUNNER_LEASE_HEADER, type RunnerCompleteRequest, type RunnerEventsBatchRequest, type RunnerHeartbeatRequest } from '@dsmatrix/protocol'
import { createHash } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

  export async function syncPersonalSchedules(tx: SessionTransport, payload: PersonalScheduleSyncRequest): Promise<PersonalScheduleSyncResponse> {
    const response = await tx.call('PUT', API.schedulesSync, payload)
    const body = await readJsonCapped<Partial<PersonalScheduleSyncResponse>>(response, 512 * 1024, 'schedule sync').catch(() => undefined)
    return {
      ok: true,
      synced: typeof body?.synced === 'number' ? body.synced : 0,
      disableExternalIds: Array.isArray(body?.disableExternalIds)
        ? body.disableExternalIds.filter((v): v is string => typeof v === 'string')
        : [],
    }
  }

  export async function syncPersonalScheduleChunk(tx: SessionTransport, payload: PersonalScheduleSyncChunkRequest): Promise<PersonalScheduleSyncChunkResponse> {
    const response = await tx.call('PUT', API.schedulesSyncChunks, payload, { returnClientError: true })
    const body = await tx.unwrapBusinessJson<Partial<PersonalScheduleSyncChunkResponse>>(response, 512 * 1024, 'schedule sync chunk')
    return {
      ok: true,
      staged: body?.staged === true,
      receivedChunks: typeof body?.receivedChunks === 'number' ? body.receivedChunks : 0,
      totalChunks: typeof body?.totalChunks === 'number' ? body.totalChunks : payload.totalChunks,
      ...(typeof body?.synced === 'number' ? { synced: body.synced } : {}),
      ...(Array.isArray(body?.disableExternalIds)
        ? { disableExternalIds: body.disableExternalIds.filter((v): v is string => typeof v === 'string') }
        : {}),
    }
  }

  export async function listComputerNodes(tx: SessionTransport): Promise<{ nodes: ComputerNodeRecord[] }> {
    const response = await tx.call('GET', API.computerNodes, undefined, { returnClientError: true })
    const body = await tx.unwrapBusinessJson<{ nodes?: unknown }>(response, 512 * 1024, 'computer nodes')
    return { nodes: Array.isArray(body?.nodes) ? body.nodes as ComputerNodeRecord[] : [] }
  }

  export async function listSchedules(tx: SessionTransport, options?: { cursor?: string; limit?: number; sourceDeviceId?: string }): Promise<{
    schedules: unknown[]
    ownedServiceJobs: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    totalCount?: number
    sourceDevices?: unknown[]
  }> {
    const params = new URLSearchParams()
    if (options?.cursor !== undefined && options.cursor !== '') params.set('cursor', options.cursor)
    if (options?.sourceDeviceId !== undefined && options.sourceDeviceId !== '') params.set('sourceDeviceId', options.sourceDeviceId)
    if (options?.limit !== undefined && Number.isFinite(options.limit)) params.set('limit', String(Math.floor(options.limit)))
    const qs = params.toString()
    const query = qs !== '' ? `?${qs}` : undefined
    const response = await tx.call('GET', API.schedules, undefined, { ...(query !== undefined ? { query } : {}), returnClientError: true })
    const body = await tx.unwrapBusinessJson<{
      schedules?: unknown
      ownedServiceJobs?: unknown
      hasMore?: unknown
      nextCursor?: unknown
      totalCount?: unknown
      sourceDevices?: unknown
    }>(response, 1024 * 1024, 'personal schedules')
    return {
      schedules: Array.isArray(body?.schedules) ? body.schedules : [],
      ownedServiceJobs: Array.isArray(body?.ownedServiceJobs) ? body.ownedServiceJobs : [],
      ...(typeof body?.hasMore === 'boolean' ? { hasMore: body.hasMore } : {}),
      ...(typeof body?.nextCursor === 'string' || body?.nextCursor === null ? { nextCursor: body.nextCursor } : {}),
      ...(typeof body?.totalCount === 'number' ? { totalCount: body.totalCount } : {}),
      ...(Array.isArray(body?.sourceDevices) ? { sourceDevices: body.sourceDevices } : {}),
    }
  }

  export async function updateComputerNode(tx: SessionTransport, deviceId: string, patch: { remoteDispatchEnabled?: boolean; deviceKind?: 'desktop' | 'computer_node' }): Promise<{ ok: boolean }> {
    const response = await tx.call('PATCH', `${API.computerNodes}/${encodeURIComponent(deviceId)}`, patch, { returnClientError: true })
    const body = await tx.unwrapBusinessJson<{ ok?: unknown }>(response, 64 * 1024, 'update computer node')
    return { ok: body?.ok !== false }
  }

  export async function getWorkspace(tx: SessionTransport): Promise<Record<string, unknown>> {
    const response = await tx.call('GET', API.workspace, undefined, { returnClientError: true })
    return await tx.unwrapBusinessJson<Record<string, unknown>>(response, 128 * 1024, 'workspace summary')
  }

  export async function listRuns(tx: SessionTransport, 
    status?: string,
    options?: { deviceId?: string; cursor?: string; ownedCursor?: string; limit?: number },
  ): Promise<{
    runs: unknown[]
    ownedServiceRuns: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    ownedServiceHasMore?: boolean
    ownedServiceNextCursor?: string | null
  }> {
    const params = new URLSearchParams()
    if (status !== undefined && status !== '') params.set('status', status)
    if (options?.deviceId !== undefined && options.deviceId !== '') params.set('deviceId', options.deviceId)
    if (options?.cursor !== undefined && options.cursor !== '') params.set('cursor', options.cursor)
    if (options?.ownedCursor !== undefined && options.ownedCursor !== '') params.set('ownedCursor', options.ownedCursor)
    if (options?.limit !== undefined && Number.isFinite(options.limit)) params.set('limit', String(Math.floor(options.limit)))
    const qs = params.toString()
    const query = qs !== '' ? `?${qs}` : undefined
    const response = await tx.call('GET', API.runs, undefined, { ...(query !== undefined ? { query } : {}), returnClientError: true })
    const body = await tx.unwrapBusinessJson<{
      runs?: unknown
      ownedServiceRuns?: unknown
      hasMore?: unknown
      nextCursor?: unknown
      ownedServiceHasMore?: unknown
      ownedServiceNextCursor?: unknown
    }>(response, 1024 * 1024, 'runs list')
    return {
      runs: Array.isArray(body?.runs) ? body.runs : [],
      ownedServiceRuns: Array.isArray(body?.ownedServiceRuns) ? body.ownedServiceRuns : [],
      ...(typeof body?.hasMore === 'boolean' ? { hasMore: body.hasMore } : {}),
      ...(typeof body?.nextCursor === 'string' || body?.nextCursor === null ? { nextCursor: body.nextCursor } : {}),
      ...(typeof body?.ownedServiceHasMore === 'boolean' ? { ownedServiceHasMore: body.ownedServiceHasMore } : {}),
      ...(typeof body?.ownedServiceNextCursor === 'string' || body?.ownedServiceNextCursor === null ? { ownedServiceNextCursor: body.ownedServiceNextCursor } : {}),
    }
  }

  export async function getRunDetail(tx: SessionTransport, 
    runId: string,
    options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams()
    if (options?.eventOrder !== undefined) params.set('eventOrder', options.eventOrder)
    if (options?.eventCursor !== undefined && options.eventCursor !== '') params.set('eventCursor', options.eventCursor)
    if (options?.eventLimit !== undefined && Number.isFinite(options.eventLimit)) params.set('eventLimit', String(Math.floor(options.eventLimit)))
    if (options?.channel !== undefined && options.channel !== '') params.set('channel', options.channel)
    const qs = params.toString()
    const query = qs !== '' ? `?${qs}` : undefined
    const response = await tx.call('GET', `${API.runs}/${encodeURIComponent(runId)}`, undefined, { ...(query !== undefined ? { query } : {}), returnClientError: true })
    return await tx.unwrapBusinessJson<unknown>(response, 2 * 1024 * 1024, 'run detail')
  }

  export async function createRun(tx: SessionTransport, input: CreateMemberRunRequest): Promise<unknown> {
    const response = await tx.call('POST', API.runs, input, { returnClientError: true })
    return await tx.unwrapBusinessJson<unknown>(response, 256 * 1024, 'create run')
  }

  export async function cancelRun(tx: SessionTransport, runId: string, reason?: string): Promise<unknown> {
    const response = await tx.call('POST', `${API.runs}/${encodeURIComponent(runId)}/cancel`, reason !== undefined ? { reason } : {}, { returnClientError: true })
    return await tx.unwrapBusinessJson<unknown>(response, 128 * 1024, 'cancel run')
  }

  export async function emergencyStopDeviceRuns(tx: SessionTransport, reason = 'emergency_stop'): Promise<{
    ok: boolean
    cancelled: number
    remainingActive: number
    failedRunIds: string[]
    error?: string
  }> {
    const response = await tx.call('POST', API.deviceRunsEmergencyStop, { reason }, { returnClientError: true })
    if (response.status !== 404) {
      const body = await tx.unwrapBusinessJson<{
        ok?: unknown
        cancelled?: unknown
        remainingActive?: unknown
        failedRunIds?: unknown
      }>(response, 128 * 1024, 'emergency stop device runs')
      const cancelled = typeof body?.cancelled === 'number' ? body.cancelled : 0
      const remainingActive = typeof body?.remainingActive === 'number' ? body.remainingActive : 0
      const failedRunIds = Array.isArray(body?.failedRunIds)
        ? body.failedRunIds.filter((v): v is string => typeof v === 'string')
        : []
      return {
        ok: body?.ok === true && remainingActive === 0 && failedRunIds.length === 0,
        cancelled,
        remainingActive,
        failedRunIds,
      }
    }
    await drainResponse(response)
    const currentDevId = tx.device().record.deviceId ?? ''
    if (currentDevId === '') {
      return { ok: false, cancelled: 0, remainingActive: 0, failedRunIds: [], error: 'device_not_enrolled' }
    }
    const activeStatuses = ['queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover'] as const
    const seen = new Set<string>()
    let cancelled = 0
    const failedRunIds: string[] = []
    let paginationTruncated = false
    for (const status of activeStatuses) {
      let cursor: string | undefined
      let ownedCursor: string | undefined
      let personalDone = false
      let ownedDone = false
      for (let page = 0; page < 20; page += 1) {
        const res = await listRuns(tx,status, {
          deviceId: currentDevId,
          limit: 200,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(ownedCursor !== undefined ? { ownedCursor } : {}),
        })
        const items = [
          ...(!personalDone ? res.runs : []),
          ...(!ownedDone ? res.ownedServiceRuns : []),
        ]
        for (const item of items) {
          const rec = item !== null && typeof item === 'object' ? item as Record<string, unknown> : undefined
          const runId = typeof rec?.['id'] === 'string' ? rec['id'] : ''
          const targetDev = typeof rec?.['deviceId'] === 'string'
            ? rec['deviceId']
            : typeof rec?.['device_id'] === 'string'
              ? rec['device_id']
              : ''
          if (runId === '' || targetDev !== currentDevId || seen.has(runId)) continue
          seen.add(runId)
          try {
            await cancelRun(tx,runId, reason)
            cancelled += 1
          } catch (_cancelFailed) {
            // Track failed run ID so caller does not report false success.
            failedRunIds.push(runId)
          }
        }
        if (!personalDone) {
          const nextP = res.hasMore === true && typeof res.nextCursor === 'string' ? res.nextCursor : undefined
          if (nextP === undefined) personalDone = true
          else cursor = nextP
        }
        if (!ownedDone) {
          const nextO = res.ownedServiceHasMore === true && typeof res.ownedServiceNextCursor === 'string' ? res.ownedServiceNextCursor : undefined
          if (nextO === undefined) ownedDone = true
          else ownedCursor = nextO
        }
        if (personalDone && ownedDone) break
      }
      if (!(personalDone && ownedDone)) {
        paginationTruncated = true
      }
    }
    let remainingActive = 0
    const remainingSeen = new Set<string>()
    for (const status of activeStatuses) {
      let cursor: string | undefined
      let ownedCursor: string | undefined
      let personalDone = false
      let ownedDone = false
      for (let page = 0; page < 5; page += 1) {
        const check = await listRuns(tx,status, {
          deviceId: currentDevId,
          limit: 200,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(ownedCursor !== undefined ? { ownedCursor } : {}),
        })
        const items = [
          ...(!personalDone ? check.runs : []),
          ...(!ownedDone ? check.ownedServiceRuns : []),
        ]
        for (const item of items) {
          const rec = item !== null && typeof item === 'object' ? item as Record<string, unknown> : undefined
          const runId = typeof rec?.['id'] === 'string' ? rec['id'] : ''
          const targetDev = typeof rec?.['deviceId'] === 'string'
            ? rec['deviceId']
            : typeof rec?.['device_id'] === 'string'
              ? rec['device_id']
              : ''
          if (targetDev === currentDevId && (runId === '' || !remainingSeen.has(runId))) {
            if (runId !== '') remainingSeen.add(runId)
            remainingActive += 1
          }
        }
        if (!personalDone) {
          const nextP = check.hasMore === true && typeof check.nextCursor === 'string' ? check.nextCursor : undefined
          if (nextP === undefined) personalDone = true
          else cursor = nextP
        }
        if (!ownedDone) {
          const nextO = check.ownedServiceHasMore === true && typeof check.ownedServiceNextCursor === 'string' ? check.ownedServiceNextCursor : undefined
          if (nextO === undefined) ownedDone = true
          else ownedCursor = nextO
        }
        if (personalDone && ownedDone) break
      }
      if (!(personalDone && ownedDone)) {
        paginationTruncated = true
      }
    }
    if (paginationTruncated) {
      return {
        ok: false,
        cancelled,
        remainingActive,
        failedRunIds,
        error: 'emergency_stop_pagination_truncated',
      }
    }
    return {
      ok: failedRunIds.length === 0 && remainingActive === 0,
      cancelled,
      remainingActive,
      failedRunIds,
    }
  }

  export async function pollDeviceRun(tx: SessionTransport, signal?: AbortSignal): Promise<DeviceRunPollResponse> {
    const response = await tx.call('POST', API.deviceRunsPoll, { skillBlobs: true }, { returnClientError: true, signal })
    return await tx.unwrapBusinessJson<DeviceRunPollResponse>(response, 4 * 1024 * 1024, 'poll device run')
  }

  export async function heartbeatDeviceRun(tx: SessionTransport, runId: string, leaseToken: string, body: RunnerHeartbeatRequest, signal?: AbortSignal): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }> {
    const res = await tx.callWithLeaseHeader('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/heartbeat`, leaseToken, body, signal)
    return await tx.unwrapBusinessJson<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }>(res, 64 * 1024, 'device run heartbeat')
  }

  export async function postDeviceRunEvents(tx: SessionTransport, runId: string, leaseToken: string, body: RunnerEventsBatchRequest): Promise<{ accepted: number; duplicates: number }> {
    const res = await tx.callWithLeaseHeader('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/events`, leaseToken, body)
    return await tx.unwrapBusinessJson<{ accepted: number; duplicates: number }>(res, 64 * 1024, 'device run events')
  }

  export async function completeDeviceRun(tx: SessionTransport, runId: string, leaseToken: string, body: RunnerCompleteRequest): Promise<unknown> {
    const res = await tx.callWithLeaseHeader('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/complete`, leaseToken, body)
    return await tx.unwrapBusinessJson<unknown>(res, 128 * 1024, 'device run complete')
  }

  export async function uploadDeviceRunArtifact(tx: SessionTransport, 
    runId: string,
    leaseToken: string,
    relPath: string,
    data: Buffer,
    contentType = 'application/octet-stream',
  ): Promise<unknown> {
    const digest = createHash('sha256').update(data).digest('hex')
    const pathWithQuery = `${API.deviceRuns}/${encodeURIComponent(runId)}/artifacts?relPath=${encodeURIComponent(relPath)}`
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const usedToken = await tx.bearer()
      const dev = tx.device()
      if (dev.record.deviceId === undefined) {
        throw new SessionError('sign-in-required', signInAgainMessage(tx.options.chinese, 'device not enrolled'), { httpStatus: 401, code: 'unauthorized' })
      }
      const proof = createDeviceProof(dev.privateKey, 'POST', pathWithQuery, Date.now(), digest)
      const res = await tx.fetch(new URL(pathWithQuery, tx.server), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + usedToken,
          [DEVICE_ID_HEADER]: dev.record.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          [RUNNER_LEASE_HEADER]: leaseToken,
          'content-type': contentType,
          'x-dsmatrix-content-sha256': digest,
        },
        body: new Uint8Array(data),
        signal: AbortSignal.timeout(60_000),
      })
      if (res.status === 401 && attempt === 0) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'device run artifact error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'replayed_device_proof') continue
        if (tx.accessToken === usedToken) {
          tx.accessToken = undefined
          tx.accessExpiresAt = 0
        }
        continue
      }
      if (res.status === 403) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'device run artifact error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'device_revoked' || errBody.error === 'user_disabled') {
          throw new SessionError('device-revoked', retiredMessage(tx.options.chinese, errBody.error), { httpStatus: 403, code: errBody.error })
        }
        throw new Error(errBody.error ?? 'forbidden')
      }
      return await tx.unwrapBusinessJson<unknown>(res, 128 * 1024, 'device run artifact')
    }
    throw new SessionError('sign-in-required', signInAgainMessage(tx.options.chinese, 'session invalid'), { httpStatus: 401, code: 'unauthorized' })
  }

  export async function downloadDeviceRunInputAttachment(
    tx: SessionTransport,
    runId: string,
    leaseToken: string,
    attachmentId: string,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const path = `${API.deviceRuns}/${encodeURIComponent(runId)}/input-attachments/${encodeURIComponent(attachmentId)}`
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const usedToken = await tx.bearer()
      const dev = tx.device()
      if (dev.record.deviceId === undefined) {
        throw new SessionError('sign-in-required', signInAgainMessage(tx.options.chinese, 'device not enrolled'), { httpStatus: 401, code: 'unauthorized' })
      }
      const proof = createDeviceProof(dev.privateKey, 'GET', path, Date.now(), '')
      const timeoutSignal = AbortSignal.timeout(30_000)
      const reqSignal = signal !== undefined ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      const res = await tx.fetch(new URL(path, tx.server), {
        method: 'GET',
        headers: {
          authorization: 'Bearer ' + usedToken,
          [DEVICE_ID_HEADER]: dev.record.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          [RUNNER_LEASE_HEADER]: leaseToken,
        },
        signal: reqSignal,
      })
      if (res.status === 401 && attempt === 0) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'device input attachment error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'replayed_device_proof') continue
        if (tx.accessToken === usedToken) {
          tx.accessToken = undefined
          tx.accessExpiresAt = 0
        }
        continue
      }
      if (!res.ok) {
        await tx.unwrapBusinessJson(res, 64 * 1024, 'device input attachment')
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength === 0 || buf.byteLength > 10 * 1024 * 1024) {
        throw new Error('input_attachment_size_out_of_range')
      }
      const actualSha = createHash('sha256').update(buf).digest('hex')
      if (actualSha !== expectedSha256.trim().toLowerCase()) {
        throw new Error('input_attachment_sha256_mismatch')
      }
      return buf
    }
    throw new SessionError('sign-in-required', signInAgainMessage(tx.options.chinese, 'session invalid'), { httpStatus: 401, code: 'unauthorized' })
  }

  export async function downloadRunArtifact(tx: SessionTransport, artifactId: string, destPath: string, signal?: AbortSignal): Promise<{ sizeBytes: number }> {
    const response = await tx.call('GET', `${API.artifacts}/${encodeURIComponent(artifactId)}`, undefined, {
      returnClientError: true,
      timeoutMs: 120_000,
      signal,
    })
    if (!response.ok) {
      await tx.unwrapBusinessJson(response, 64 * 1024, 'download run artifact')
    }
    if (response.body === null) throw new Error('empty_artifact_body')
    mkdirSync(dirname(destPath), { recursive: true })
    let sizeBytes = 0
    const MAX_ARTIFACT_DOWNLOAD_BYTES = 100 * 1024 * 1024
    const reader = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)
    reader.on('data', (chunk: Buffer) => {
      sizeBytes += chunk.byteLength
      if (sizeBytes > MAX_ARTIFACT_DOWNLOAD_BYTES) {
        reader.destroy(new Error('artifact_too_large'))
      }
    })
    await pipeline(reader, createWriteStream(destPath, { mode: 0o600 }))
    return { sizeBytes }
  }
