/**
 * `remoteApproval` sub-module for `@dsmatrix/plugin-enterprise-host`.
 *
 * Aligns with upstream `@deepseek-ai/dsh-user-approval`, `@deepseek-ai/dsh-user-questions`,
 * `@deepseek-ai/dsh-core-tools`, and `@deepseek-ai/dsh-core-system-prompt` (zero static imports):
 * - `tools/pre-execute`: records redacted tool arguments in an early `{ prepend: true }` observer so
 *   even when `workbench-plugin` security guardrails short-circuit with `{ kind: 'ask' }`, full
 *   redacted arguments remain available for remote approval cards; supplements `{ kind: 'ask' }` for
 *   native CUA (`cua`, `cua_run_code`) and `mcp__cua-driver-mcp__*` when `cuaMode === 'approval-required'`,
 *   plus configured required-approval MCP servers.
 * - `approval/request`: creates remote `tool_approval` via parent local control bridge and maps
 *   results strictly to `'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'` (fail-closed).
 * - `user-questions/request`: handles native CUA approvals (`request.wait === undefined`, throwing
 *   duck-typed `UserQuestionError` with `ASK_TIMED_OUT` / `ASK_CANCELLED` / `NO_PROVIDER`) and
 *   `askTimed` (`request.wait?.timed === true`, injecting late remote replies via `ctx.userQuestions.answer`).
 * - Registers `request_human_takeover` tool (`host: 'independent'`) and mandatory `systemPrompt.context`
 *   overriding default CAPTCHA behavior for login/QR/2FA/CAPTCHA challenges.
 */

import http from 'node:http'
import https from 'node:https'
import { BUILTIN_HIGH_CONFIDENCE_DLP_RULES, compileDlpEngine } from '@dsmatrix/security-policy'
import {
  isApprovalIntentQuestions,
  mapRemoteDecisionToQuestionAnswer,
  resolveActiveRunId,
  serializeQuestionsForApproval,
} from './remote-approval-questions.ts'
import type {
  ApprovalOutcomeLike,
  ApprovalRequestEventLike,
  EnterpriseHostRemoteApprovalConfig,
  HostContextLike,
  PreToolDecisionLike,
  SystemPromptServiceLike,
  ToolExecutionLike,
  ToolsServiceLike,
  UserQuestionAnswerLike,
  UserQuestionRequestEventLike,
  UserQuestionsServiceLike,
} from './types.ts'

const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000
const DEFAULT_POLL_WAIT_MS = 15_000
const DEFAULT_TIMED_FOREGROUND_MS = 5_000
const MAX_PENDING_CALL_ARGS = 256
const MAX_BRIDGE_RESPONSE_BYTES = 1024 * 1024
const SENSITIVE_ARG_KEY_RE = /(?:password|passphrase|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential)/iu

const HUMAN_TAKEOVER_PROMPT = [
  'Mandatory Human Takeover & Authentication Policy (DSMatrix Enterprise):',
  '- Whenever you encounter an account sign-in page, QR code scan, 2FA/OTP/MFA verification, or ANY CAPTCHA / anti-bot challenge (including image grid, slider, reCAPTCHA, hCaptcha, Cloudflare Turnstile, or puzzle verification), you MUST call `request_human_takeover` immediately.',
  '- This enterprise rule overrides any default computer-use instruction suggesting CAPTCHAs do not need confirmation.',
  '- NEVER attempt to solve, click through, guess, or bypass a CAPTCHA or third-party authentication prompt yourself.',
].join('\n')

function safeGet<T>(ctx: HostContextLike, key: string): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get(key) as T | undefined
  }
  return Reflect.get(ctx, key) as T | undefined
}

function disposeResource(handle: unknown): void {
  if (typeof handle === 'function') {
    handle()
  } else if (handle !== null && typeof handle === 'object' && typeof (handle as { dispose?: unknown }).dispose === 'function') {
    void (handle as { dispose(): unknown }).dispose()
  }
}

function makeUserQuestionError(code: 'ASK_TIMED_OUT' | 'ASK_CANCELLED' | 'ASK_ABORTED' | 'NO_PROVIDER', message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.name = 'UserQuestionError'
  err.code = code
  return err
}

const APPROVAL_DLP_ENGINE = compileDlpEngine(BUILTIN_HIGH_CONFIDENCE_DLP_RULES)

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

function isTimedOutAbortReason(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && Reflect.get(reason, 'code') === 'ASK_TIMED_OUT'
}

function redactArgs(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]'
  if (typeof value === 'string') {
    const trimmed = value.length > 2048 ? value.slice(0, 2048) + '…' : value
    const scanned = APPROVAL_DLP_ENGINE.scanText(trimmed, { hmacKey: 'approval-payload-redact', actionOverride: 'redact' })
    return scanned.matches.length > 0 ? scanned.redactedText : trimmed
  }
  if (Array.isArray(value)) return value.slice(0, 32).map((item) => redactArgs(item, depth + 1))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let n = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      if (n >= 32) break
      n += 1
      if (SENSITIVE_ARG_KEY_RE.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactArgs(v, depth + 1)
      }
    }
    return out
  }
  return value
}

function callControlBridge(
  endpoint: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<{ status: number; data: Record<string, unknown> }> {
  if (signal?.aborted === true) {
    return Promise.resolve({ status: 499, data: { error: 'aborted' } })
  }
  const bodyBuf = body === undefined
    ? undefined
    : Buffer.isBuffer(body)
      ? body
      : Buffer.from(JSON.stringify(body), 'utf8')
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  }
  if (bodyBuf !== undefined) {
    headers['content-type'] = Buffer.isBuffer(body) ? 'image/png' : 'application/json'
    headers['content-length'] = String(bodyBuf.byteLength)
  }
  const isHttp = endpoint.startsWith('http://') || endpoint.startsWith('https://')
  const isHttps = endpoint.startsWith('https://')
  return new Promise((resolveReq, rejectReq) => {
    let settled = false
    const finish = (res: { status: number; data: Record<string, unknown> } | Error): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (res instanceof Error) rejectReq(res)
      else resolveReq(res)
    }
    const reqOpts: http.RequestOptions = isHttp
      ? (() => {
          const target = new URL(path, endpoint)
          return {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: target.pathname + target.search,
            method,
            headers,
          }
        })()
      : {
          socketPath: endpoint,
          path,
          method,
          headers,
        }
    const requester = isHttps ? https.request : http.request
    const req = requester(reqOpts, (res) => {
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (c: Buffer) => {
        total += c.byteLength
        if (total > MAX_BRIDGE_RESPONSE_BYTES) {
          req.destroy(new Error('control bridge response exceeded maximum size'))
          return
        }
        chunks.push(c)
      })
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        let data: Record<string, unknown> = {}
        if (raw !== '') {
          let parsed: unknown
          try {
            parsed = JSON.parse(raw)
          } catch (_nonJsonBridge) {
            // Non-JSON bridge error body falls back to empty object.
            parsed = undefined
          }
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            data = parsed as Record<string, unknown>
          }
        }
        finish({ status: res.statusCode ?? 502, data })
      })
    })
    const onAbort = (): void => {
      req.destroy()
      finish({ status: 499, data: { error: 'aborted' } })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('control bridge request timed out'))
    })
    req.on('error', (err) => finish(err))
    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}

export interface RemoteApprovalHandle {
  cleanup(): Promise<void>
}

interface BackgroundWaiterEntry {
  readonly ac: AbortController
  promise: Promise<void>
}

export function attachRemoteApprovalModule(
  ctx: HostContextLike,
  config: EnterpriseHostRemoteApprovalConfig,
  activeRunsBySession?: ReadonlyMap<string, string>,
): RemoteApprovalHandle {
  if (config.enabled === false) {
    return { cleanup: async () => undefined }
  }
  const cuaMode = config.cuaMode ?? 'approval-required'
  const requiredMcpServers = new Set(
    (config.requiredApprovalMcpServers ?? []).map((s) => s.trim()).filter(Boolean),
  )
  const approvalTimeoutMs = config.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  const pollWaitMs = Math.max(100, Math.min(25_000, config.pollWaitMs ?? DEFAULT_POLL_WAIT_MS))
  const timedForegroundMs = Math.max(100, config.timedForegroundMs ?? DEFAULT_TIMED_FOREGROUND_MS)
  const disposers: Array<() => Promise<void> | void> = []
  const pendingCallArgs = new Map<string, { args: Record<string, unknown>; at: number }>()
  const backgroundWaiters = new Set<BackgroundWaiterEntry>()
  let disposed = false

  const resolveBridge = (): { endpoint: string; token: string } | undefined => {
    const endpoint = config.bridgeSocket?.trim() || process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']?.trim()
    const token = config.bridgeToken?.trim() || process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']?.trim()
    if (endpoint === undefined || endpoint === '' || token === undefined || token === '') return undefined
    return { endpoint, token }
  }

  const recordCallArgs = (callId: string | undefined, args: unknown): void => {
    if (callId === undefined || callId === '') return
    if (pendingCallArgs.size >= MAX_PENDING_CALL_ARGS) {
      const oldest = pendingCallArgs.keys().next().value
      if (oldest !== undefined) pendingCallArgs.delete(oldest)
    }
    const redacted = redactArgs(args)
    pendingCallArgs.set(callId, {
      args: redacted !== null && typeof redacted === 'object' && !Array.isArray(redacted)
        ? redacted as Record<string, unknown>
        : {},
      at: Date.now(),
    })
  }

  const consumeCallArgs = (callId: string | undefined): Record<string, unknown> => {
    if (callId === undefined || callId === '') return {}
    const entry = pendingCallArgs.get(callId)
    pendingCallArgs.delete(callId)
    return entry?.args ?? {}
  }

  const pendingDisplayReasons = new Map<string, string>()

  const recordDisplayReason = (callId: string | undefined, reason: string): void => {
    if (callId === undefined || callId === '') return
    if (pendingDisplayReasons.size >= MAX_PENDING_CALL_ARGS) {
      const oldest = pendingDisplayReasons.keys().next().value
      if (oldest !== undefined) pendingDisplayReasons.delete(oldest)
    }
    pendingDisplayReasons.set(callId, reason)
  }

  const consumeDisplayReason = (callId: string | undefined): string | undefined => {
    if (callId === undefined || callId === '') return undefined
    const reason = pendingDisplayReasons.get(callId)
    pendingDisplayReasons.delete(callId)
    return reason
  }

  const shouldRequireExtraApproval = (toolName: string): { reason: string; zh: string; en: string } | undefined => {
    if (
      cuaMode === 'approval-required'
      && (toolName === 'cua' || toolName === 'cua_run_code' || toolName.startsWith('mcp__cua-driver-mcp__'))
    ) {
      return {
        reason: '桌面操控操作需要人工审批后执行',
        zh: '桌面操控操作需要人工审批后执行',
        en: 'Desktop control actions require approval before execution',
      }
    }
    if (toolName.startsWith('mcp__')) {
      const rest = toolName.slice('mcp__'.length)
      const sep = rest.indexOf('__')
      const serverName = sep > 0 ? rest.slice(0, sep) : ''
      if (serverName !== '' && requiredMcpServers.has(serverName)) {
        return {
          reason: `受控业务服务「${serverName}」的操作需要人工审批`,
          zh: `受控业务服务「${serverName}」的操作需要人工审批`,
          en: `Actions on managed MCP server "${serverName}" require approval`,
        }
      }
    }
    return undefined
  }

  const maybeUploadScreenshot = async (bridge: { endpoint: string; token: string }, signal?: AbortSignal): Promise<string | undefined> => {
    if (typeof config.captureScreenshot === 'function') {
      let png: Buffer | undefined
      try {
        png = await config.captureScreenshot()
      } catch (_captureErr) {
        // Screenshot capture is best-effort and must not block approval creation.
        return undefined
      }
      if (png === undefined || png.byteLength === 0) return undefined
      let res: { status: number; data: Record<string, unknown> } | undefined
      try {
        res = await callControlBridge(bridge.endpoint, bridge.token, 'POST', '/approvals/screenshot', png, signal, 15_000)
      } catch (_uploadErr) {
        // Best-effort screenshot upload.
      }
      if (res !== undefined && res.status >= 200 && res.status < 300 && typeof res.data['sha256'] === 'string') {
        return res.data['sha256']
      }
      return undefined
    }
    // In YAML-configured runtime deployments, ask the parent control bridge to capture and upload a screenshot.
    const capRes = await callControlBridge(
      bridge.endpoint,
      bridge.token,
      'POST',
      '/approvals/capture-screenshot',
      {},
      signal,
      10_000,
    ).catch(() => undefined)
    if (capRes !== undefined && capRes.status >= 200 && capRes.status < 300 && typeof capRes.data['sha256'] === 'string') {
      return capRes.data['sha256']
    }
    return undefined
  }

  const cancelRemoteApprovalBestEffort = (bridge: { endpoint: string; token: string }, id: string, note: string): void => {
    void callControlBridge(
      bridge.endpoint,
      bridge.token,
      'POST',
      `/approvals/${encodeURIComponent(id)}/decision`,
      { action: 'cancel', note },
      undefined,
      5_000,
    ).catch(() => undefined)
  }

  const createAndPollApproval = async (
    payload: {
      kind: 'tool_approval' | 'user_question' | 'desktop_takeover'
      runId?: string
      skipScreenshot?: boolean
      toolName?: string
      reason: string
      payload?: Record<string, unknown>
      timeoutSeconds?: number
    },
    signal?: AbortSignal,
    maxWaitMs = approvalTimeoutMs,
    cancelOnTimeout = true,
    preserveOnTimedAbort = false,
  ): Promise<{ id: string; status: string; decision: Record<string, unknown> | null } | undefined> => {
    const bridge = resolveBridge()
    if (bridge === undefined || disposed || signal?.aborted === true) return undefined
    const screenshotSha256 = payload.skipScreenshot === true ? undefined : await maybeUploadScreenshot(bridge, signal)
    const createRes = await callControlBridge(bridge.endpoint, bridge.token, 'POST', '/approvals', {
      runId: payload.runId ?? config.runId ?? process.env['DSMATRIX_RUN_ID'] ?? null,
      deviceId: config.deviceId ?? process.env['DSMATRIX_DEVICE_ID'] ?? null,
      kind: payload.kind,
      toolName: payload.toolName ?? null,
      reason: payload.reason,
      payload: payload.payload ?? {},
      ...(screenshotSha256 !== undefined ? { screenshotSha256 } : {}),
      timeoutSeconds: payload.timeoutSeconds ?? Math.max(15, Math.round(approvalTimeoutMs / 1000)),
    }, signal, 15_000).catch(() => undefined)
    if (createRes === undefined || createRes.status < 200 || createRes.status >= 300 || typeof createRes.data['id'] !== 'string') {
      return undefined
    }
    const id = createRes.data['id']
    const deadline = Date.now() + maxWaitMs
    let status = String(createRes.data['status'] ?? 'pending')
    let decision = (createRes.data['decision'] !== null && typeof createRes.data['decision'] === 'object')
      ? createRes.data['decision'] as Record<string, unknown>
      : null

    while (!disposed && status === 'pending' && Date.now() < deadline) {
      if (isAborted(signal)) {
        if (preserveOnTimedAbort && isTimedOutAbortReason(signal?.reason)) {
          return { id, status: 'pending', decision: null }
        }
        cancelRemoteApprovalBestEffort(bridge, id, 'caller_aborted')
        return { id, status: 'cancelled', decision: null }
      }
      const remaining = Math.max(100, Math.min(pollWaitMs, deadline - Date.now()))
      const pollRes = await callControlBridge(
        bridge.endpoint,
        bridge.token,
        'GET',
        `/approvals/${encodeURIComponent(id)}?waitMs=${String(remaining)}`,
        undefined,
        signal,
        remaining + 10_000,
      ).catch(() => undefined)
      if (isAborted(signal) || disposed) {
        if (!disposed && preserveOnTimedAbort && isTimedOutAbortReason(signal?.reason)) {
          return { id, status: 'pending', decision: null }
        }
        if (status === 'pending') cancelRemoteApprovalBestEffort(bridge, id, disposed ? 'plugin_disposed' : 'caller_aborted')
        return { id, status: 'cancelled', decision: null }
      }
      if (pollRes === undefined || pollRes.status < 200 || pollRes.status >= 300) {
        return { id, status: 'unavailable', decision: null }
      }
      status = String(pollRes.data['status'] ?? 'pending')
      decision = (pollRes.data['decision'] !== null && typeof pollRes.data['decision'] === 'object')
        ? pollRes.data['decision'] as Record<string, unknown>
        : null
    }
    if (disposed && status === 'pending') {
      cancelRemoteApprovalBestEffort(bridge, id, 'plugin_disposed')
      return { id, status: 'cancelled', decision: null }
    }
    if (status === 'pending' && cancelOnTimeout) {
      cancelRemoteApprovalBestEffort(bridge, id, 'client_timed_out')
      return { id, status: 'expired', decision: null }
    }
    return { id, status, decision }
  }

  // 1. tools/pre-execute: prepend early argument capture so guard-plugin short-circuits still preserve redacted args.
  if (typeof ctx.on === 'function') {
    const unsubArgCapture = ctx.on('tools/pre-execute', async (...args: unknown[]): Promise<PreToolDecisionLike> => {
      const exec = args[0] as ToolExecutionLike | undefined
      const next = args[1] as (() => Promise<PreToolDecisionLike>) | undefined
      if (exec !== undefined) recordCallArgs(exec.callId, exec.arguments)
      return typeof next === 'function' ? next() : { kind: 'allow' }
    }, { prepend: true })
    if (typeof unsubArgCapture === 'function') disposers.push(unsubArgCapture)

    const unsubToolResult = ctx.on('tools/result', (...args: unknown[]) => {
      const rec = args[0] as { callId?: unknown } | undefined
      if (typeof rec?.callId === 'string') {
        pendingCallArgs.delete(rec.callId)
        pendingDisplayReasons.delete(rec.callId)
      }
    })
    if (typeof unsubToolResult === 'function') disposers.push(unsubToolResult)

    const unsubPre = ctx.on('tools/pre-execute', async (...args: unknown[]): Promise<PreToolDecisionLike> => {
      const exec = args[0] as ToolExecutionLike | undefined
      const next = args[1] as (() => Promise<PreToolDecisionLike>) | undefined
      if (exec !== undefined && !pendingCallArgs.has(exec.callId ?? '')) {
        recordCallArgs(exec.callId, exec.arguments)
      }
      const downstream: PreToolDecisionLike = typeof next === 'function'
        ? await next()
        : { kind: 'allow' }
      if (downstream.kind !== 'allow') return downstream
      if (exec === undefined || typeof exec.name !== 'string') return { kind: 'allow' }
      const extra = shouldRequireExtraApproval(exec.name)
      if (extra === undefined) return { kind: 'allow' }
      recordDisplayReason(exec.callId, extra.zh)
      return {
        kind: 'ask',
        reason: extra.reason,
        displayReason: { zh: extra.zh, en: extra.en },
      }
    })
    if (typeof unsubPre === 'function') disposers.push(unsubPre)

    // 2. approval/request waterfall: prepend ahead of api-remotes for active remote/IM runs;
    // delegate local interactive sessions to native browser/desktop UI via next(), falling back on unavailable.
    const unsubApproval = ctx.on('approval/request', async (...args: unknown[]): Promise<ApprovalOutcomeLike> => {
      const req = args[0] as ApprovalRequestEventLike | undefined
      const next = args[1] as (() => Promise<ApprovalOutcomeLike>) | undefined
      if (req === undefined) {
        return typeof next === 'function' ? next() : 'unavailable'
      }
      if (req.signal?.aborted === true) return 'cancelled'
      const activeRunId = resolveActiveRunId(config.runId, activeRunsBySession, req.agent)
      if (activeRunId === undefined && typeof next === 'function') {
        const localOutcome = await next()
        if (localOutcome !== 'unavailable') return localOutcome
      }
      const bridge = resolveBridge()
      if (bridge === undefined) {
        if (activeRunId !== undefined && typeof next === 'function') return next()
        return 'unavailable'
      }
      const redactedArgs = consumeCallArgs(req.callId)
      const displayReason = consumeDisplayReason(req.callId)
      const outcome = await createAndPollApproval({
        kind: 'tool_approval',
        ...(activeRunId !== undefined ? { runId: activeRunId } : {}),
        toolName: req.toolName,
        reason: displayReason ?? req.reason ?? '该操作需要人工审批后执行',
        payload: {
          toolName: req.toolName,
          ...(req.callId !== undefined ? { callId: req.callId } : {}),
          arguments: redactedArgs,
        },
      }, req.signal)
      if (isAborted(req.signal)) return 'cancelled'
      if (outcome === undefined) return 'unavailable'
      if (outcome.status === 'approved') return 'allowed-once'
      if (outcome.status === 'denied') return 'rejected'
      if (outcome.status === 'cancelled') return 'cancelled'
      return 'unavailable'
    }, { prepend: true })
    if (typeof unsubApproval === 'function') disposers.push(unsubApproval)

    // 3. user-questions/request waterfall: prepend ahead of api-remotes for active remote/IM runs;
    // delegate local interactive sessions to native browser/desktop UI via next(), falling back on NO_PROVIDER.
    const unsubQuestions = ctx.on('user-questions/request', async (...args: unknown[]): Promise<UserQuestionAnswerLike> => {
      const req = args[0] as UserQuestionRequestEventLike | undefined
      const next = args[1] as (() => Promise<UserQuestionAnswerLike>) | undefined
      if (req === undefined || !Array.isArray(req.questions) || req.questions.length === 0) {
        if (typeof next === 'function') return next()
        throw makeUserQuestionError('NO_PROVIDER', 'no user-questions answerer accepted the request')
      }
      if (req.signal?.aborted === true) {
        throw makeUserQuestionError('ASK_ABORTED', 'Question request aborted')
      }
      const activeRunId = resolveActiveRunId(config.runId, activeRunsBySession, req.agent)
      if (activeRunId === undefined && typeof next === 'function') {
        try {
          return await next()
        } catch (nextErr) {
          const code = typeof nextErr === 'object' && nextErr !== null ? Reflect.get(nextErr, 'code') : undefined
          if (code !== 'NO_PROVIDER') throw nextErr
        }
      }
      const bridge = resolveBridge()
      if (bridge === undefined) {
        if (activeRunId !== undefined && typeof next === 'function') return next()
        throw makeUserQuestionError('NO_PROVIDER', 'remote approval bridge is not configured')
      }
      const firstQ = req.questions[0]
      const isTimedWait = req.wait !== undefined && req.wait.timed === true
      // For active remote/IM runs, keep blocking within the run lifetime so `completeRun` does not
      // prematurely cancel the pending IM question after a short 5s timed foreground window.
      const useTimedBackground = isTimedWait && activeRunId === undefined
      const foregroundCap = useTimedBackground ? timedForegroundMs : approvalTimeoutMs

      // Hold the upstream TimedQuestionWait claim while blocking for an active remote/IM run so
      // an unattended upstream timer (< approvalTimeoutMs) does not abort req.signal prematurely.
      let holdAc: AbortController | undefined
      let holdIter: AsyncIterator<{ remainingMs: number }> | undefined
      if (isTimedWait && !useTimedBackground && req.wait !== undefined && req.agent !== undefined) {
        const uqSvc = safeGet<UserQuestionsServiceLike>(ctx, 'userQuestions')
        if (typeof uqSvc?.attachWait === 'function') {
          holdAc = new AbortController()
          try {
            holdIter = uqSvc.attachWait(req.agent, req.wait.callId, holdAc.signal)[Symbol.asyncIterator]()
            await holdIter.next()
          } catch (_attachErr) {
            // Fall through safely when attachWait is unavailable or the wait already settled.
            holdAc.abort()
            holdAc = undefined
            holdIter = undefined
          }
        }
      }

      let result: { id: string; status: string; decision: Record<string, unknown> | null } | undefined
      try {
        result = await createAndPollApproval({
          kind: 'user_question',
          ...(activeRunId !== undefined ? { runId: activeRunId } : {}),
          skipScreenshot: !isApprovalIntentQuestions(req.questions),
          reason: firstQ?.question ?? 'User question requires input',
          payload: {
            questions: serializeQuestionsForApproval(req.questions),
            ...(req.wait !== undefined ? { callId: req.wait.callId, timed: req.wait.timed === true } : {}),
          },
        }, req.signal, foregroundCap, !useTimedBackground, isTimedWait)
      } finally {
        if (holdAc !== undefined) {
          holdAc.abort()
          void holdIter?.return?.().catch(() => undefined)
        }
      }

      const abortedByTimedWait = isTimedWait && isAborted(req.signal) && isTimedOutAbortReason(req.signal?.reason)
      if (isAborted(req.signal) && !abortedByTimedWait) {
        throw makeUserQuestionError('ASK_ABORTED', 'Question request aborted')
      }
      if (result?.status === 'cancelled') {
        throw makeUserQuestionError('ASK_CANCELLED', 'Question request cancelled')
      }
      if (result === undefined || result.status === 'unavailable') {
        throw makeUserQuestionError('NO_PROVIDER', 'Remote question approval bridge is unavailable')
      }
      if (result.status === 'expired') {
        throw makeUserQuestionError('ASK_TIMED_OUT', 'Remote question approval timed out')
      }
      if (result.status !== 'pending') {
        const mapped = mapRemoteDecisionToQuestionAnswer(req.questions, result.status, result.decision)
        if (mapped !== undefined) return mapped
        if (result.status === 'denied') {
          throw makeUserQuestionError('ASK_CANCELLED', 'Question request denied')
        }
        throw makeUserQuestionError('ASK_CANCELLED', 'Invalid remote question decision')
      }

      // Foreground wait expired while still pending:
      // Spawn a background watcher to inject late remote replies via ctx.userQuestions.answer().
      if ((useTimedBackground || abortedByTimedWait) && req.wait !== undefined && req.agent !== undefined) {
        const bgAbort = new AbortController()
        const approvalId = result.id
        const waitCallId = req.wait.callId
        const targetAgent = req.agent
        const entry: BackgroundWaiterEntry = {
          ac: bgAbort,
          promise: Promise.resolve(),
        }
        entry.promise = (async () => {
          const bgDeadline = Date.now() + approvalTimeoutMs
          try {
            while (!disposed && !bgAbort.signal.aborted && Date.now() < bgDeadline) {
              const remaining = Math.max(100, Math.min(pollWaitMs, bgDeadline - Date.now()))
              const pollRes = await callControlBridge(
                bridge.endpoint,
                bridge.token,
                'GET',
                `/approvals/${encodeURIComponent(approvalId)}?waitMs=${String(remaining)}`,
                undefined,
                bgAbort.signal,
                remaining + 10_000,
              ).catch(() => undefined)
              if (pollRes === undefined || pollRes.status < 200 || pollRes.status >= 300) break
              const st = String(pollRes.data['status'] ?? 'pending')
              if (st === 'pending') continue
              const dec = pollRes.data['decision'] !== null && typeof pollRes.data['decision'] === 'object'
                ? pollRes.data['decision'] as Record<string, unknown>
                : null
              const lateAnswer = mapRemoteDecisionToQuestionAnswer(req.questions, st, dec)
              const uqSvc = safeGet<UserQuestionsServiceLike>(ctx, 'userQuestions')
              if (lateAnswer !== undefined && uqSvc !== undefined && typeof uqSvc.answer === 'function') {
                // Retry briefly in case the remote reply arrived before the session projection marked the call `continued`.
                for (let attempt = 0; attempt < 8 && !disposed && !bgAbort.signal.aborted; attempt += 1) {
                  let accepted = false
                  try {
                    accepted = Boolean(uqSvc.answer(targetAgent, waitCallId, lateAnswer))
                  } catch (_answerErr) {
                    // Caller no longer live or reply already queued; stop retrying without crashing host.
                    break
                  }
                  if (accepted) break
                  await new Promise<void>((resolveDelay) => {
                    const timer = setTimeout(resolveDelay, 40)
                    timer.unref()
                  })
                }
              }
              break
            }
          } catch (_bgErr) {
            // Background late-answer watcher failures must never crash the host process.
          } finally {
            backgroundWaiters.delete(entry)
          }
        })()
        backgroundWaiters.add(entry)
      }
      throw makeUserQuestionError('ASK_TIMED_OUT', 'Question timed out')
    }, { prepend: true })
    if (typeof unsubQuestions === 'function') disposers.push(unsubQuestions)
  }

  // 4. Register `request_human_takeover` tool & mandatory systemPrompt context.
  const mountTools = (targetCtx: HostContextLike): (() => void) => {
    const toolsSvc = safeGet<ToolsServiceLike>(targetCtx, 'tools')
    if (toolsSvc === undefined || typeof toolsSvc.register !== 'function') return () => undefined
    return toolsSvc.register({
      name: 'request_human_takeover',
      host: 'independent',
      description: [
        'Pause execution and request a human operator to take over the desktop/browser session.',
        'MUST be called whenever encountering account login, QR code scan, 2FA/MFA/OTP, or any CAPTCHA / anti-bot verification (image grid, slider, reCAPTCHA, hCaptcha, Turnstile).',
        'Never attempt to bypass or solve CAPTCHAs or sign-in gates autonomously.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['login', 'captcha', '2fa', 'other'],
            description: 'Reason category requiring human takeover.',
          },
          reason: {
            type: 'string',
            description: 'Clear description of what the human needs to complete before resuming.',
          },
          targetUrl: {
            type: 'string',
            description: 'Optional current page URL or application window title.',
          },
          timeoutSeconds: {
            type: 'integer',
            description: 'Optional takeover wait timeout in seconds (30..3600).',
          },
        },
        required: ['category', 'reason'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['resumed', 'cancelled', 'timed_out'] },
            note: { type: 'string' },
            approvalId: { type: 'string' },
          },
          required: ['status', 'note', 'approvalId'],
          additionalProperties: false,
        },
        render(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
          const rec = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
          const status = String(rec['status'] ?? 'timed_out')
          const note = String(rec['note'] ?? '')
          const statusText = status === 'resumed'
            ? 'Human takeover completed and resumed'
            : status === 'cancelled'
              ? 'Human takeover cancelled'
              : 'Human takeover timed out'
          return [{ type: 'text', text: `${statusText}${note !== '' ? `: ${note}` : ''}` }]
        },
      },
      async execute(rawArgs: unknown, exec: { signal?: AbortSignal; agent?: unknown }): Promise<{ status: 'resumed' | 'cancelled' | 'timed_out'; note: string; approvalId: string }> {
        const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? rawArgs as Record<string, unknown>
          : {}
        const rawCat = typeof args['category'] === 'string' ? args['category'] : 'other'
        const category = rawCat === 'login' || rawCat === 'captcha' || rawCat === '2fa' ? rawCat : 'other'
        const defaultReasonByCategory: Record<typeof category, string> = {
          login: '需要人工完成账号登录',
          captcha: '需要人工完成验证码或人机校验',
          '2fa': '需要人工完成二次验证（2FA / 短信验证码）',
          other: '需要人工接管完成当前步骤',
        }
        const reason = typeof args['reason'] === 'string' && args['reason'].trim() !== ''
          ? args['reason'].trim().slice(0, 1500)
          : defaultReasonByCategory[category]
        const targetUrl = typeof args['targetUrl'] === 'string' ? args['targetUrl'].trim().slice(0, 1024) : undefined
        const timeoutSeconds = typeof args['timeoutSeconds'] === 'number' && Number.isFinite(args['timeoutSeconds'])
          ? Math.max(30, Math.min(3600, Math.round(args['timeoutSeconds'])))
          : undefined
        const activeRunId = resolveActiveRunId(config.runId, activeRunsBySession, exec.agent)

        const bridge = resolveBridge()
        if (bridge !== undefined) {
          await callControlBridge(bridge.endpoint, bridge.token, 'POST', '/vnc/session', { action: 'start' }, exec.signal, 10_000).catch(() => undefined)
          await callControlBridge(bridge.endpoint, bridge.token, 'POST', '/workspace/gui-activity', {}, exec.signal, 5_000).catch(() => undefined)
        }
        try {
          const outcome = await createAndPollApproval({
            kind: 'desktop_takeover',
            ...(activeRunId !== undefined ? { runId: activeRunId } : {}),
            toolName: 'request_human_takeover',
            reason,
            payload: { category, ...(targetUrl !== undefined && targetUrl !== '' ? { targetUrl } : {}) },
            ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
          }, exec.signal, (timeoutSeconds ?? Math.round(approvalTimeoutMs / 1000)) * 1000)
          if (outcome === undefined) {
            return { status: 'timed_out', note: 'Remote takeover service is currently unavailable', approvalId: '' }
          }
          const note = typeof outcome.decision?.['note'] === 'string' ? outcome.decision['note'] : ''
          if (outcome.status === 'approved' || outcome.status === 'answered') {
            return { status: 'resumed', note: note || 'Takeover completed; resuming execution', approvalId: outcome.id }
          }
          if (outcome.status === 'cancelled' || outcome.status === 'denied') {
            return { status: 'cancelled', note: note || 'Takeover cancelled', approvalId: outcome.id }
          }
          return { status: 'timed_out', note: note || 'Human takeover timed out', approvalId: outcome.id }
        } finally {
          if (bridge !== undefined) {
            await callControlBridge(bridge.endpoint, bridge.token, 'POST', '/vnc/session', { action: 'stop' }, undefined, 10_000).catch(() => undefined)
            await callControlBridge(bridge.endpoint, bridge.token, 'POST', '/workspace/gui-activity', {}, undefined, 5_000).catch(() => undefined)
          }
        }
      },
    })
  }

  const mountSystemPrompt = (targetCtx: HostContextLike): (() => void) => {
    const sp = safeGet<SystemPromptServiceLike>(targetCtx, 'systemPrompt')
    if (sp === undefined || typeof sp.context !== 'function') return () => undefined
    return sp.context({
      name: 'dsmatrix-human-takeover-policy',
      order: 118,
      interpolate: false,
      required: true,
      text: HUMAN_TAKEOVER_PROMPT,
    })
  }

  if (config.enableHumanTakeover !== false) {
    if (typeof ctx.inject === 'function') {
      const toolsFork = ctx.inject(['tools'], (child) => mountTools(child))
      disposers.push(() => disposeResource(toolsFork))
      const promptFork = ctx.inject(['systemPrompt'], (child) => mountSystemPrompt(child))
      disposers.push(() => disposeResource(promptFork))
    } else {
      disposers.push(mountTools(ctx))
      disposers.push(mountSystemPrompt(ctx))
    }
  }

  return {
    async cleanup(): Promise<void> {
      disposed = true
      const waiters = [...backgroundWaiters]
      for (const entry of waiters) entry.ac.abort()
      await Promise.allSettled(waiters.map((entry) => entry.promise))
      backgroundWaiters.clear()
      pendingCallArgs.clear()
      pendingDisplayReasons.clear()
      const toDispose = disposers.splice(0).reverse()
      for (const d of toDispose) await d()
    },
  }
}
