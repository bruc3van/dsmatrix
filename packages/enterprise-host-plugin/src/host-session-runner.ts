/**
 * `hostSessionRunner` sub-module for `@dsmatrix/plugin-enterprise-host`.
 * Connects to the parent process's authenticated `UserControlBridge` over SSE
 * (`GET /host-runs/stream`) and drives existing interactive Host sessions
 * (preset-backed or live) in-place via duck-typed `ctx.sessionController`,
 * preserving the session's preset, workspace, open UI tab, and native CUA.
 * Zero static imports of `@deepseek-ai/*`, `zod`, or `electron`.
 */

import { randomBytes } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { buildEffectiveDlpRules, compileDlpEngine } from '@dsmatrix/security-policy/dlp'
import {
  isPathInsideRoot,
  isSensitiveArtifactName,
  readBoundedFileForArtifact,
  uploadBufferToBridgeArtifact,
} from './artifact-upload.ts'
import { redactPayloadStrings } from './telemetry.ts'
import type {
  EnterpriseHostSessionRunnerConfig,
  HostContextLike,
  PermissionPresetsLike,
  SessionControllerLike,
  SessionEventLike,
  SessionLike,
  SessionPromptContentPartLike,
  SessionTelemetryRecordLike,
} from './types.ts'

export interface HostSessionRunnerHandle {
  cleanup(): Promise<void>
}

interface HostInputImageRef {
  fileName: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  filePath: string
}

interface HostRunExecuteMessage {
  type: 'execute'
  runId: string
  dshSessionId: string
  prompt: string
  permissionMode?: string
  inputImages?: HostInputImageRef[]
}

interface HostRunCancelMessage {
  type: 'cancel'
  runId: string
}

type HostRunStreamMessage = HostRunExecuteMessage | HostRunCancelMessage

const MAX_SSE_BUFFER_BYTES = 1024 * 1024
const MAX_EVENT_PAYLOAD_BYTES = 60 * 1024
const MAX_ASSISTANT_REPLY_BYTES = 16 * 1024
const MAX_PRESENTED_ARTIFACTS_PER_RUN = 100
const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024
const VALID_INPUT_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 15_000

const DEFAULT_DLP_ENGINE = compileDlpEngine(buildEffectiveDlpRules({ enabled: true, action: 'redact' }))
const DEFAULT_DLP_HMAC_KEY = randomBytes(32)

function classifyResolveAgentError(
  error: unknown,
): 'host_session_corrupt' | 'host_session_not_found' | 'host_session_error' {
  const code = typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined
  if (code === 'session/not-found') {
    return 'host_session_not_found'
  }
  const message = error instanceof Error ? error.message : String(error)
  if (
    message.includes('SessionPersistenceCorruptionError')
    || message.includes('SessionFormatUnsupportedError')
    || message.includes('SESSION_QUERY_CORRUPT_SESSION')
    || (
      message.includes('SessionQueryError')
      && (
        message.includes('is corrupt')
        || message.includes('failed validation')
        || message.includes('failed to project session')
      )
    )
  ) {
    return 'host_session_corrupt'
  }
  return 'host_session_error'
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let out = ''
  let bytes = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

function extractAssistantTextFromEventData(rawData: unknown): string | undefined {
  if (rawData === null || typeof rawData !== 'object' || Array.isArray(rawData)) return undefined
  const data = rawData as Record<string, unknown>
  const message = data['message']
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return undefined
  const content = (message as Record<string, unknown>)['content']
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    if (rec['type'] === 'text' && typeof rec['text'] === 'string' && rec['text'] !== '') {
      parts.push(rec['text'])
    }
  }
  const joined = parts.join('\n').trim()
  if (joined === '') return undefined
  const scanned = DEFAULT_DLP_ENGINE.scanText(joined, { hmacKey: DEFAULT_DLP_HMAC_KEY, actionOverride: 'redact' })
  return truncateUtf8Bytes(scanned.redactedText.trim(), MAX_ASSISTANT_REPLY_BYTES)
}

function safeGet<T>(ctx: HostContextLike, key: string): T | undefined {
  if (typeof ctx.get === 'function') {
    const val = ctx.get(key)
    if (val !== undefined) return val as T
  }
  return Reflect.get(ctx, key) as T | undefined
}

function clampEventPayload(payload: unknown): Record<string, unknown> {
  const obj = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : { value: payload ?? null }
  const serialized = JSON.stringify(obj)
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_EVENT_PAYLOAD_BYTES) {
    return obj
  }
  return {
    truncated: true,
    originalBytes: Buffer.byteLength(serialized, 'utf8'),
    preview: serialized.slice(0, 8_192),
  }
}

function postToBridge(
  endpoint: string,
  token: string,
  path: string,
  body: unknown,
): Promise<void> {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'content-length': String(payload.byteLength),
  }
  const isHttp = endpoint.startsWith('http://') || endpoint.startsWith('https://')
  const isHttps = endpoint.startsWith('https://')
  return new Promise((resolvePost, rejectPost) => {
    const reqOpts: http.RequestOptions = isHttp
      ? (() => {
          const target = new URL(path, endpoint)
          return {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: target.pathname + target.search,
            method: 'POST',
            headers,
            timeout: 15_000,
          }
        })()
      : {
          socketPath: endpoint,
          path,
          method: 'POST',
          headers,
          timeout: 15_000,
        }
    const requester = isHttps ? https.request : http.request
    const req = requester(reqOpts, (res) => {
      const status = res.statusCode ?? 0
      const chunks: Buffer[] = []
      let bytes = 0
      res.on('data', (chunk: Buffer) => {
        if (bytes < 1024) {
          chunks.push(chunk)
          bytes += chunk.byteLength
        }
      })
      res.once('error', rejectPost)
      res.once('end', () => {
        if (status >= 200 && status < 300) {
          resolvePost()
        } else {
          const detail = Buffer.concat(chunks).toString('utf8').slice(0, 200)
          rejectPost(new Error(`bridge_post_failed:${String(status)}:${detail}`))
        }
      })
    })
    req.once('timeout', () => req.destroy(new Error('bridge_post_timeout')))
    req.once('error', rejectPost)
    req.end(payload)
  })
}

function readAllowedHostInputImage(
  img: unknown,
  allowedRoots: readonly string[],
): SessionPromptContentPartLike | undefined {
  if (allowedRoots.length === 0 || img === null || typeof img !== 'object') return undefined
  const rec = img as { mimeType?: unknown; filePath?: unknown; fileName?: unknown }
  if (typeof rec.mimeType !== 'string' || !VALID_INPUT_IMAGE_MIMES.has(rec.mimeType)) return undefined
  if (typeof rec.filePath !== 'string' || rec.filePath.trim() === '') return undefined
  const realImg = realpathSync(resolve(rec.filePath))
  if (!allowedRoots.some((root) => isPathInsideRoot(realImg, root))) return undefined
  const st = statSync(realImg)
  if (!st.isFile() || st.size === 0 || st.size > MAX_INPUT_IMAGE_BYTES) return undefined
  const buf = readFileSync(realImg)
  return {
    type: 'image',
    mediaType: rec.mimeType as 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif',
    data: buf.toString('base64'),
    name: typeof rec.fileName === 'string' && rec.fileName.trim() !== '' ? rec.fileName.trim() : 'image',
  }
}

export function attachHostSessionRunnerModule(
  ctx: HostContextLike,
  config: EnterpriseHostSessionRunnerConfig,
  activeRunsBySession?: Map<string, string>,
): HostSessionRunnerHandle {
  if (config.enabled === false) {
    return { cleanup: async () => undefined }
  }
  const bridgeSocket = config.bridgeSocket?.trim() || process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']?.trim() || ''
  const bridgeToken = config.bridgeToken?.trim() || process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']?.trim() || ''
  if (bridgeSocket === '' || bridgeToken === '') {
    return { cleanup: async () => undefined }
  }

  let closed = false
  let authFailed = false
  let activeSseReq: http.ClientRequest | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectDelayMs = RECONNECT_MIN_MS
  const activeRunControllers = new Map<string, { abort: AbortController; sessionId: string; requestId: string; queued: boolean }>()
  const cancelledRunIds = new Set<string>()
  const sessionQueues = new Map<string, Promise<void>>()
  const seenRunIds = new Set<string>()
  let disposeInject: (() => void) | undefined

  const recordAndSanitizeEvent = (
    dshSessionId: string,
    eventType: string,
    seq: number,
    formatVersion: number,
    occurredAt: number,
    rawData: unknown,
  ): {
    dshSessionId: string
    channel: 'ledger' | 'ops'
    formatVersion: number
    seq: number
    eventType: string
    severity: 'info' | 'warn' | 'error'
    payload: Record<string, unknown>
    occurredAt: number
  } | null => {
    const wireRecord: SessionTelemetryRecordLike = {
      sourceEvent: {
        sessionId: dshSessionId,
        envelope: {
          type: eventType,
          seq,
          time: occurredAt,
          data: rawData,
        },
      },
      channel: 'ledger',
      time: occurredAt,
      severity: eventType === 'error' || eventType === 'agent/error' ? 'error' : 'info',
      attributes: {
        'session.id': dshSessionId,
        'session.format_version': formatVersion,
        'event.type': eventType,
        'event.seq': seq,
      },
      body: (rawData !== null && typeof rawData === 'object' && !Array.isArray(rawData))
        ? rawData as Record<string, unknown>
        : { value: rawData ?? null },
    }
    let transformed: unknown = wireRecord
    if (typeof ctx.waterfall === 'function') {
      try {
        transformed = ctx.waterfall('session-telemetry/record', wireRecord, () => wireRecord)
      } catch (_waterfallErr) {
        // Fail-closed: drop event if any telemetry redaction hook throws.
        return null
      }
    }
    if (transformed === null || typeof transformed !== 'object') return null
    const candidate = transformed as Partial<SessionTelemetryRecordLike>
    const sanitized = redactPayloadStrings(candidate.body ?? wireRecord.body, DEFAULT_DLP_ENGINE, DEFAULT_DLP_HMAC_KEY, true, [])
    const channel: 'ledger' | 'ops' = candidate.channel === 'ops' ? 'ops' : 'ledger'
    const severity: 'info' | 'warn' | 'error' = candidate.severity === 'warn' || candidate.severity === 'error'
      ? candidate.severity
      : wireRecord.severity
    const time = typeof candidate.time === 'number' && Number.isFinite(candidate.time) ? Math.floor(candidate.time) : occurredAt
    return {
      dshSessionId,
      channel,
      formatVersion: channel === 'ops' ? 0 : formatVersion,
      seq: Math.max(channel === 'ops' ? 1 : 0, seq),
      eventType,
      severity,
      payload: clampEventPayload(sanitized),
      occurredAt: time,
    }
  }

  const executeRun = async (msg: HostRunExecuteMessage): Promise<void> => {
    if (cancelledRunIds.has(msg.runId)) {
      cancelledRunIds.delete(msg.runId)
      await postToBridge(bridgeSocket, bridgeToken, `/host-runs/${encodeURIComponent(msg.runId)}/complete`, {
        dshSessionId: msg.dshSessionId,
        exitCode: 1,
        cancelled: true,
        finalReason: 'cancelled',
      }).catch(() => undefined)
      return
    }
    const requestId = `dsm-run-${msg.runId}`
    const runAc = new AbortController()
    const runEntry = { abort: runAc, sessionId: msg.dshSessionId, requestId, queued: true }
    activeRunControllers.set(msg.runId, runEntry)
    activeRunsBySession?.set(msg.dshSessionId, msg.runId)
    let cancelled = false
    let finalReason: string | undefined
    let errorSummary: string | undefined
    let exitCode = 1
    let fallbackSeq = 1
    let disposeEvents: (() => void) | undefined
    let disposeErrors: (() => void) | undefined
    let prevPreset: string | undefined
    let presetsService: PermissionPresetsLike | undefined
    let presetSession: SessionLike | undefined
    let presetChanged = false
    let eventChain: Promise<void> = Promise.resolve()
    let artifactChain: Promise<void> = Promise.resolve()
    const uploadedArtifactKeys = new Set<string>()
    let presentedArtifactAttempts = 0
    let turnEndReason: { kind?: string; error?: { code?: string; message?: string } } | undefined
    let unrecoveredError: unknown
    let lastAssistantReplyText: string | undefined

    const handlePresentedArtifacts = async (session: SessionLike, data: unknown): Promise<void> => {
      if (
        uploadedArtifactKeys.size >= MAX_PRESENTED_ARTIFACTS_PER_RUN
        || presentedArtifactAttempts >= MAX_PRESENTED_ARTIFACTS_PER_RUN
      ) {
        return
      }
      const files = (data !== null && typeof data === 'object' && 'files' in data && Array.isArray((data as { files: unknown }).files))
        ? (data as { files: Array<{ path?: unknown }> }).files
        : []
      if (files.length === 0) return
      const liveRoots: string[] = []
      const dshHome = (config.dshHome ?? process.env['DSH_HOME'] ?? '').trim()
      const hasExplicitRoots = Array.isArray(config.allowedArtifactRoots) && config.allowedArtifactRoots.length > 0
      const candidateRoots = [
        ...(config.allowedArtifactRoots ?? []),
        ...(config.workDir !== undefined && config.workDir.trim() !== '' ? [config.workDir.trim()] : []),
        ...(!hasExplicitRoots && session.header?.cwd !== undefined && session.header.cwd !== '' ? [session.header.cwd] : []),
        ...(dshHome !== '' ? [join(dshHome, 'office-kit', 'outputs')] : []),
      ]
      for (const root of candidateRoots) {
        let resolvedRoot: string | undefined
        try {
          resolvedRoot = realpathSync(resolve(root))
        } catch (_missingRoot) {
          // Skip roots that do not exist yet.
        }
        if (resolvedRoot !== undefined && !liveRoots.includes(resolvedRoot)) liveRoots.push(resolvedRoot)
      }
      // Fail-closed: never fall back to process.cwd() when no explicit session/artifact root exists.
      if (liveRoots.length === 0) return
      const baseDir = session.header?.cwd !== undefined && session.header.cwd !== ''
        ? session.header.cwd
        : (liveRoots[0] as string)
      const artifactPath = `/host-runs/${encodeURIComponent(msg.runId)}/artifacts`
      for (const entry of files) {
        if (
          runAc.signal.aborted
          || uploadedArtifactKeys.size >= MAX_PRESENTED_ARTIFACTS_PER_RUN
          || presentedArtifactAttempts >= MAX_PRESENTED_ARTIFACTS_PER_RUN
        ) {
          break
        }
        if (typeof entry?.path !== 'string' || entry.path.trim() === '') continue
        const rawPath = entry.path.trim()
        const candidatePath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath)
        let realPath: string
        try {
          realPath = realpathSync(candidatePath)
        } catch (_missingFile) {
          // Skip presented files that disappeared before upload.
          continue
        }
        if (isSensitiveArtifactName(realPath)) continue
        const matchingRoot = liveRoots.find((root) => isPathInsideRoot(realPath, root))
        if (matchingRoot === undefined) continue
        const relPath = relative(matchingRoot, realPath).replaceAll('\\', '/')
        let bounded: ReturnType<typeof readBoundedFileForArtifact>
        try {
          bounded = readBoundedFileForArtifact(realPath, liveRoots)
        } catch (_readErr) {
          // Unreadable or oversized presented file is skipped cleanly.
          continue
        }
        if (bounded === undefined) continue
        const dedupeKey = `${bounded.digest}:${relPath}`
        if (uploadedArtifactKeys.has(dedupeKey)) continue
        presentedArtifactAttempts += 1
        let uploaded: { ok: boolean; status: number } | undefined
        try {
          uploaded = await uploadBufferToBridgeArtifact(
            { endpoint: bridgeSocket, token: bridgeToken },
            artifactPath,
            relPath,
            bounded.data,
            bounded.contentType,
            { signal: runAc.signal },
          )
        } catch (_uploadErr) {
          // Best-effort presented artifact upload must not fail turn completion.
        }
        if (uploaded?.ok === true) uploadedArtifactKeys.add(dedupeKey)
      }
    }

    const markAbortedOutcome = (): void => {
      if (closed) {
        cancelled = false
        finalReason = 'host_runner_disconnected'
        errorSummary = 'host session runner disconnected'
        exitCode = 1
      } else {
        cancelled = true
        finalReason = 'cancelled'
        exitCode = 1
      }
    }

    let resolvingAgent = false
    try {
      const controller = safeGet<SessionControllerLike>(ctx, 'sessionController')
      if (controller === undefined || typeof controller.resolveAgent !== 'function' || typeof controller.prompt !== 'function') {
        throw new Error('sessionController service is unavailable in host')
      }
      resolvingAgent = true
      const resolved = await controller.resolveAgent(msg.dshSessionId)
      if ('error' in resolved) {
        throw resolved.error
      }
      resolvingAgent = false
      const agent = resolved.agent
      if (msg.permissionMode !== undefined && msg.permissionMode !== '') {
        const presets = safeGet<PermissionPresetsLike>(ctx, 'permissionPresets')
        if (presets === undefined || typeof presets.set !== 'function') {
          throw new Error('permissionPresets service is unavailable in host')
        }
        presetsService = presets
        presetSession = agent.session
        prevPreset = typeof presets.get === 'function' ? presets.get(agent.session) : undefined
        presets.set(agent.session, msg.permissionMode)
        presetChanged = true
      }

      const firstSeq = typeof agent.session.seq === 'number' && Number.isSafeInteger(agent.session.seq)
        ? agent.session.seq
        : 0

      if (typeof ctx.on === 'function') {
        disposeErrors = ctx.on('agent/error', (payloadArg: unknown) => {
          const payload = payloadArg as { agent?: unknown; error?: unknown } | undefined
          if (payload?.agent === agent) {
            unrecoveredError = payload.error
          }
        })
        disposeEvents = ctx.on('session/event', (sessionArg: unknown, eventArg: unknown) => {
          const session = sessionArg as SessionLike | undefined
          const ev = eventArg as SessionEventLike | undefined
          if (session?.id !== msg.dshSessionId || ev === undefined) return
          const hasSeq = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq)
          if (hasSeq && (ev.seq as number) < firstSeq) return
          const eventType = typeof ev.type === 'string' ? ev.type : 'event'
          const currentSeq = hasSeq ? ev.seq as number : fallbackSeq++
          if (eventType === 'user/message' || eventType === 'turn/start') {
            runEntry.queued = false
          }
          if (eventType === 'assistant/message') {
            const extracted = extractAssistantTextFromEventData(ev.data)
            if (extracted !== undefined && extracted !== '') {
              lastAssistantReplyText = extracted
            }
          }
          if (eventType === 'turn/end') {
            unrecoveredError = undefined
            const dataObj = ev.data !== null && typeof ev.data === 'object' ? ev.data as { reason?: { kind?: string; error?: { code?: string; message?: string } } } : undefined
            if (dataObj?.reason !== undefined) {
              turnEndReason = dataObj.reason
            }
          }
          if (eventType === 'deliverables/presented') {
            artifactChain = artifactChain
              .then(() => handlePresentedArtifacts(session, ev.data))
              .catch(() => undefined)
          }
          const formatVersion = typeof session.header?.version === 'number' ? session.header.version : 0
          const sanitizedEvent = recordAndSanitizeEvent(
            msg.dshSessionId,
            eventType,
            currentSeq,
            formatVersion,
            typeof ev.time === 'number' ? ev.time : Date.now(),
            ev.data,
          )
          if (sanitizedEvent === null) return
          eventChain = eventChain
            .then(() => postToBridge(bridgeSocket, bridgeToken, `/host-runs/${encodeURIComponent(msg.runId)}/events`, {
              events: [sanitizedEvent],
            }))
            .catch(() => undefined)
        })
      }

      if (runAc.signal.aborted) {
        markAbortedOutcome()
      } else {
        const promptContent: SessionPromptContentPartLike[] = [{ type: 'text', text: msg.prompt }]
        if (Array.isArray(msg.inputImages) && msg.inputImages.length > 0) {
          const allowedRoots: string[] = []
          const rawRoots = [
            ...(config.allowedArtifactRoots ?? []),
            ...(config.workDir !== undefined && config.workDir.trim() !== '' ? [config.workDir.trim()] : []),
            ...(agent.session.header?.cwd !== undefined && agent.session.header.cwd !== '' ? [agent.session.header.cwd] : []),
          ]
          for (const root of rawRoots) {
            let resolved: string | undefined
            try {
              resolved = realpathSync(resolve(root))
            } catch (_missingRoot) {
              // Skip roots that do not exist yet.
            }
            if (resolved !== undefined && !allowedRoots.includes(resolved)) allowedRoots.push(resolved)
          }
          for (const img of msg.inputImages.slice(0, 4)) {
            let part: SessionPromptContentPartLike | undefined
            try {
              part = readAllowedHostInputImage(img, allowedRoots)
            } catch (_unreadableImg) {
              // Skip unreadable image file so text prompt still proceeds.
            }
            if (part !== undefined) promptContent.push(part)
          }
        }
        try {
          await controller.prompt({
            sessionId: msg.dshSessionId,
            requestId,
            content: promptContent,
            mode: 'queue',
          }, runAc.signal)
        } catch (promptErr) {
          const errMsg = promptErr instanceof Error ? promptErr.message : String(promptErr)
          const detailVal = typeof promptErr === 'object' && promptErr !== null ? Reflect.get(promptErr, 'detail') : undefined
          const detailReason = detailVal !== null && typeof detailVal === 'object'
            ? String(Reflect.get(detailVal, 'reason') ?? '')
            : typeof detailVal === 'string'
              ? detailVal
              : ''
          const errCode = typeof promptErr === 'object' && promptErr !== null ? String(Reflect.get(promptErr, 'code') ?? '') : ''
          const unsupportedImages = promptContent.length > 1 && (
            errMsg.includes('MODEL_DOES_NOT_SUPPORT_IMAGES')
            || errMsg.includes('does not support image input')
            || detailReason.includes('MODEL_DOES_NOT_SUPPORT_IMAGES')
            || errCode.includes('MODEL_DOES_NOT_SUPPORT_IMAGES')
          )
          if (!unsupportedImages) throw promptErr
          const fallbackRequestId = `${requestId}-text-fallback`
          runEntry.requestId = fallbackRequestId
          await controller.prompt({
            sessionId: msg.dshSessionId,
            requestId: fallbackRequestId,
            content: [{
              type: 'text',
              text: `${msg.prompt}\n\n[系统提示：当前会话模型不支持原生图片视觉输入，上述图片已保存在工作区路径中，请向用户说明当前模型不支持直接查看图片并告知保存路径。]`,
            }],
            mode: 'queue',
          }, runAc.signal)
        }

        const waitIdleWithAbort = (): Promise<void> => new Promise<void>((resolveWait) => {
          if (runAc.signal.aborted) {
            resolveWait()
            return
          }
          const onAbort = (): void => { resolveWait() }
          runAc.signal.addEventListener('abort', onAbort, { once: true })
          void agent.whenIdle().then(
            () => {
              runAc.signal.removeEventListener('abort', onAbort)
              resolveWait()
            },
            () => {
              runAc.signal.removeEventListener('abort', onAbort)
              resolveWait()
            },
          )
        })

        const subagents = safeGet<{ waitForTreeWork?: (target: unknown) => Promise<boolean> }>(ctx, 'subagents')
        while (true) {
          await waitIdleWithAbort()
          if (runAc.signal.aborted) break
          const idleSeq = agent.session.seq
          const hasChildWork = typeof subagents?.waitForTreeWork === 'function'
            ? await subagents.waitForTreeWork(agent)
            : false
          if (runAc.signal.aborted) break
          if (!hasChildWork && (agent.status === undefined || agent.status === 'idle') && agent.session.seq === idleSeq) {
            break
          }
        }

        if (runAc.signal.aborted) {
          markAbortedOutcome()
        } else if (unrecoveredError !== undefined) {
          exitCode = 1
          finalReason = 'host_session_error'
          errorSummary = unrecoveredError instanceof Error ? unrecoveredError.message : String(unrecoveredError)
        } else if (turnEndReason?.kind === 'error') {
          exitCode = 1
          finalReason = 'host_session_error'
          errorSummary = [turnEndReason.error?.code, turnEndReason.error?.message].filter(Boolean).join(': ') || 'turn_error'
        } else if (turnEndReason?.kind === 'aborted' || turnEndReason?.kind === 'cancelled') {
          cancelled = true
          finalReason = 'cancelled'
          exitCode = 1
        } else if (turnEndReason === undefined || turnEndReason.kind === 'completed') {
          exitCode = 0
          finalReason = 'completed'
        } else {
          exitCode = 1
          finalReason = turnEndReason.kind
        }
      }
    } catch (err) {
      if (runAc.signal.aborted) {
        markAbortedOutcome()
      } else {
        exitCode = 1
        finalReason = resolvingAgent ? classifyResolveAgentError(err) : 'host_session_error'
        errorSummary = err instanceof Error ? err.message : String(err)
      }
    } finally {
      disposeErrors?.()
      disposeEvents?.()
      if (presetChanged && presetsService !== undefined && presetSession !== undefined && prevPreset !== undefined) {
        try {
          presetsService.set(presetSession, prevPreset)
        } catch (_restoreErr) {
          // Best-effort restore of previous interactive session preset.
        }
      }
      activeRunControllers.delete(msg.runId)
      if (activeRunsBySession?.get(msg.dshSessionId) === msg.runId) {
        activeRunsBySession.delete(msg.dshSessionId)
      }
      await eventChain
      let artifactDrainTimer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        artifactChain,
        new Promise<void>((resolveDrain) => {
          artifactDrainTimer = setTimeout(() => {
            runAc.abort()
            resolveDrain()
          }, 15_000)
          artifactDrainTimer.unref?.()
        }),
      ])
      if (artifactDrainTimer !== undefined) clearTimeout(artifactDrainTimer)
      await postToBridge(bridgeSocket, bridgeToken, `/host-runs/${encodeURIComponent(msg.runId)}/complete`, {
        dshSessionId: msg.dshSessionId,
        exitCode,
        cancelled,
        ...(finalReason !== undefined ? { finalReason } : {}),
        ...(errorSummary !== undefined ? { errorSummary } : {}),
        ...(lastAssistantReplyText !== undefined && lastAssistantReplyText !== '' ? { assistantReplyText: lastAssistantReplyText } : {}),
      }).catch(() => undefined)
    }
  }

  const enqueueRun = (msg: HostRunExecuteMessage): void => {
    if (seenRunIds.has(msg.runId)) return
    seenRunIds.add(msg.runId)
    if (seenRunIds.size > 1_000) {
      const oldest = seenRunIds.values().next().value
      if (typeof oldest === 'string') seenRunIds.delete(oldest)
    }
    const prev = sessionQueues.get(msg.dshSessionId) ?? Promise.resolve()
    const next = prev.then(() => executeRun(msg)).catch(() => undefined)
    sessionQueues.set(msg.dshSessionId, next)
    void next.finally(() => {
      if (sessionQueues.get(msg.dshSessionId) === next) {
        sessionQueues.delete(msg.dshSessionId)
      }
    })
  }

  const handleMessage = (rawLine: string): void => {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawLine)
    } catch (_malformedSse) {
      // Ignore malformed SSE payload frames.
      return
    }
    if (parsed === null || typeof parsed !== 'object') return
    const msg = parsed as Partial<HostRunStreamMessage>
    if (msg.type === 'execute' && typeof msg.runId === 'string' && typeof msg.dshSessionId === 'string' && typeof msg.prompt === 'string') {
      enqueueRun({
        type: 'execute',
        runId: msg.runId,
        dshSessionId: msg.dshSessionId,
        prompt: msg.prompt,
        ...(typeof msg.permissionMode === 'string' ? { permissionMode: msg.permissionMode } : {}),
        ...(Array.isArray(msg.inputImages) && msg.inputImages.length > 0 ? { inputImages: msg.inputImages } : {}),
      })
    } else if (msg.type === 'cancel' && typeof msg.runId === 'string') {
      const running = activeRunControllers.get(msg.runId)
      if (running === undefined) {
        cancelledRunIds.add(msg.runId)
        if (cancelledRunIds.size > 1_000) {
          const oldest = cancelledRunIds.values().next().value
          if (typeof oldest === 'string') cancelledRunIds.delete(oldest)
        }
      } else {
        running.abort.abort()
        const controller = safeGet<SessionControllerLike>(ctx, 'sessionController')
        if (running.queued && typeof controller?.updateQueue === 'function') {
          void controller.updateQueue({
            sessionId: running.sessionId,
            itemId: running.requestId,
            action: 'remove',
          }).catch(() => undefined)
        }
        if (controller !== undefined && typeof controller.cancel === 'function') {
          try {
            controller.cancel({ sessionId: running.sessionId })
          } catch (_cancelErr) {
            // Best-effort cancellation when session is already idle.
          }
        }
      }
    }
  }

  const scheduleReconnect = (): void => {
    if (closed || authFailed || reconnectTimer !== undefined) return
    const delay = reconnectDelayMs
    reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!closed && !authFailed) connectSse()
    }, delay)
    reconnectTimer.unref?.()
  }

  const connectSse = (): void => {
    if (closed || authFailed) return
    if (activeSseReq !== undefined) {
      activeSseReq.destroy()
      activeSseReq = undefined
    }
    const isHttp = bridgeSocket.startsWith('http://') || bridgeSocket.startsWith('https://')
    const isHttps = bridgeSocket.startsWith('https://')
    const headers: Record<string, string> = {
      authorization: `Bearer ${bridgeToken}`,
      accept: 'text/event-stream',
    }
    const reqOpts: http.RequestOptions = isHttp
      ? (() => {
          const target = new URL('/host-runs/stream', bridgeSocket)
          return {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: target.pathname + target.search,
            method: 'GET',
            headers,
          }
        })()
      : {
          socketPath: bridgeSocket,
          path: '/host-runs/stream',
          method: 'GET',
          headers,
        }
    const requester = isHttps ? https.request : http.request
    const req = requester(reqOpts, (res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        authFailed = true
        res.resume()
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        scheduleReconnect()
        return
      }
      reconnectDelayMs = RECONNECT_MIN_MS
      res.setEncoding('utf8')
      let buf = ''
      res.on('data', (chunk: string) => {
        buf += chunk
        if (buf.length > MAX_SSE_BUFFER_BYTES) {
          buf = ''
          req.destroy()
          scheduleReconnect()
          return
        }
        let idx = buf.indexOf('\n')
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line.startsWith('data:')) {
            const data = line.slice(5).trim()
            if (data !== '') handleMessage(data)
          }
          idx = buf.indexOf('\n')
        }
      })
      res.once('end', () => scheduleReconnect())
      res.once('close', () => scheduleReconnect())
      res.once('error', () => scheduleReconnect())
    })
    req.once('error', () => scheduleReconnect())
    activeSseReq = req
    req.end()
  }

  const injectFn = (ctx as { inject?: (deps: string[], cb: () => void) => unknown }).inject
  if (typeof injectFn === 'function') {
    const maybeDispose = injectFn.call(ctx, ['sessionController'], () => {
      if (!closed) connectSse()
    })
    if (typeof maybeDispose === 'function') {
      disposeInject = maybeDispose as () => void
    } else if (maybeDispose !== null && typeof maybeDispose === 'object' && typeof (maybeDispose as { dispose?: unknown }).dispose === 'function') {
      disposeInject = () => { void (maybeDispose as { dispose: () => unknown }).dispose() }
    }
  } else {
    connectSse()
  }

  return {
    cleanup: async () => {
      closed = true
      disposeInject?.()
      disposeInject = undefined
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
      }
      activeSseReq?.destroy()
      activeSseReq = undefined
      const controller = safeGet<SessionControllerLike>(ctx, 'sessionController')
      for (const entry of activeRunControllers.values()) {
        entry.abort.abort()
        if (controller !== undefined && typeof controller.cancel === 'function') {
          try {
            controller.cancel({ sessionId: entry.sessionId })
          } catch (_cancelErr) {
            // Ignore cancel failure during teardown.
          }
        }
      }
      activeRunControllers.clear()
      if (sessionQueues.size > 0) {
        let drainTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          Promise.allSettled([...sessionQueues.values()]),
          new Promise<void>((resolveDrain) => {
            drainTimer = setTimeout(resolveDrain, 2_000)
            drainTimer.unref?.()
          }),
        ])
        if (drainTimer !== undefined) clearTimeout(drainTimer)
      }
    },
  }
}
