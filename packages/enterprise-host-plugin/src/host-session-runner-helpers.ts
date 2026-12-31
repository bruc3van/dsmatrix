import { randomBytes } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { resolve } from 'node:path'
import { buildEffectiveDlpRules, compileDlpEngine } from '@dsmatrix/security-policy/dlp'
import { isPathInsideRoot } from './artifact-upload.ts'
import type {
  ApprovalServiceLike,
  HostContextLike,
  SandboxPolicyServiceLike,
  SessionControllerAgentLike,
  SessionLike,
  SessionPromptContentPartLike,
} from './types.ts'

const MAX_EVENT_PAYLOAD_BYTES = 60 * 1024
const MAX_ASSISTANT_REPLY_BYTES = 16 * 1024
const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024
const VALID_INPUT_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const VALID_SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

export const DEFAULT_DLP_ENGINE = compileDlpEngine(buildEffectiveDlpRules({ enabled: true, action: 'redact' }))
export const DEFAULT_DLP_HMAC_KEY = randomBytes(32)

export interface CustomPermissionKnobs {
  readonly sandbox?: string
  readonly approval?: 'ask' | 'never'
}

export function classifyResolveAgentError(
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

export function extractAssistantTextFromEventData(rawData: unknown): string | undefined {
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

export function safeGet<T>(ctx: HostContextLike, key: string): T | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get(key) as T | undefined
  }
  return Reflect.get(ctx, key) as T | undefined
}

export function findQueuedItemId(
  agent: SessionControllerAgentLike | undefined,
  requestId: string,
): string | undefined {
  const inbox = agent?.inbox
  if (inbox === undefined) return undefined
  for (const list of [inbox.nextTurn, inbox.nextStep]) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (item?.source?.rpcId === requestId && typeof item.id === 'string' && item.id !== '') {
        return item.id
      }
    }
  }
  return undefined
}

export function snapshotCustomPermissionKnobs(
  ctx: HostContextLike,
  session: SessionLike,
): CustomPermissionKnobs | undefined {
  const sandboxPolicy = safeGet<SandboxPolicyServiceLike>(ctx, 'sandboxPolicy')
  const rawSandbox = sandboxPolicy?.resolve?.({ session })?.mode
  const sandbox = typeof rawSandbox === 'string' && VALID_SANDBOX_MODES.has(rawSandbox) ? rawSandbox : undefined
  const approvalSvc = safeGet<ApprovalServiceLike>(ctx, 'approval')
  const rawApproval = approvalSvc?.overrideOf?.(session) ?? approvalSvc?.config?.policy
  const approval = rawApproval === 'ask' || rawApproval === 'never' ? rawApproval : undefined
  if (sandbox === undefined && approval === undefined) return undefined
  return {
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(approval !== undefined ? { approval } : {}),
  }
}

export function restoreCustomPermissionKnobs(session: SessionLike, knobs: CustomPermissionKnobs): void {
  if (typeof session.append !== 'function') return
  if (knobs.sandbox !== undefined) {
    session.append('sandbox/mode', { mode: knobs.sandbox })
  }
  if (knobs.approval !== undefined) {
    session.append('approval/policy', { policy: knobs.approval })
  }
}

export function clampEventPayload(payload: unknown): Record<string, unknown> {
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

export function postToBridge(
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

export function readAllowedHostInputImage(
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
