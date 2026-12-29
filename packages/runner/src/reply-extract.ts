/**
 * Shared DLP-safe extraction and UTF-8 capping helpers for final assistant reply text
 * reported by headless `executor.ts`, `control-bridge.ts`, and `device-executor.ts`.
 */

import { randomBytes } from 'node:crypto'
import { buildEffectiveDlpRules, compileDlpEngine } from '@dsmatrix/security-policy'

export const MAX_ASSISTANT_REPLY_BYTES = 16 * 1024

const REPLY_REDACTION_ENGINE = compileDlpEngine(buildEffectiveDlpRules({ enabled: true, action: 'redact' }))
const REPLY_REDACTION_HMAC_KEY = randomBytes(32)

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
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

export function redactAndCapReplyText(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const res = REPLY_REDACTION_ENGINE.scanText(trimmed, { hmacKey: REPLY_REDACTION_HMAC_KEY, actionOverride: 'redact' })
  const redacted = truncateUtf8Bytes(res.redactedText.trim(), MAX_ASSISTANT_REPLY_BYTES)
  return redacted === '' ? undefined : redacted
}

export function extractAssistantTextFromPayload(rawData: unknown): string | undefined {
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
  return redactAndCapReplyText(joined)
}

export function extractAssistantReplyFromEventsJson(rawJson: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (_malformedBatch) {
    // Malformed event batches are rejected upstream; reply extraction stays best-effort.
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const events = (parsed as Record<string, unknown>)['events']
  if (!Array.isArray(events)) return undefined
  let latest: string | undefined
  for (const ev of events) {
    if (ev === null || typeof ev !== 'object' || Array.isArray(ev)) continue
    const rec = ev as Record<string, unknown>
    if (rec['eventType'] === 'assistant/message') {
      const extracted = extractAssistantTextFromPayload(rec['payload'])
      if (extracted !== undefined) latest = extracted
    }
  }
  return latest
}
