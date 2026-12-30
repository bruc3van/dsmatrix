/**
 * Shared run-event cursor encoding, payload projection, and byte-budgeted
 * pagination used by both member (`/v1/runs/*`) and admin (`/admin/api/runs/*`)
 * endpoints. Strips duplicate `payload_json` so every event is serialized once.
 * @module @dsmatrix/server/run-events-view
 */

import type { TaskRunEventRow } from './automation-store.ts'
import { HttpError } from './http.ts'

export const DEFAULT_RUN_DETAIL_EVENTS_MAX_BYTES = 1_500_000
export const DEFAULT_RUN_EVENTS_PAGE_MAX_BYTES = 1_000_000
export const DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES = 16 * 1024

export interface RunEventCursor {
  readonly occurredAt: number
  readonly seq: number
  readonly id: string
}

export interface RunEventViewItem extends Omit<TaskRunEventRow, 'payload_json'> {
  readonly payload: unknown
  readonly payloadBytes: number
  readonly payloadTruncated?: boolean
}

export interface RunEventsMeta {
  readonly totalCount: number
  readonly returnedCount: number
  readonly truncatedCount: number
  readonly hasMore: boolean
  readonly nextCursor: string | null
  readonly order: 'asc' | 'desc'
  readonly truncatedByBytes: boolean
}

export function encodeRunEventCursor(cursor: RunEventCursor): string {
  return Buffer.from(
    JSON.stringify({ t: cursor.occurredAt, s: cursor.seq, i: cursor.id }),
    'utf8',
  ).toString('base64url')
}

export function decodeRunEventCursor(raw: string | null | undefined): RunEventCursor | undefined {
  if (raw === null || raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8'))
  } catch (_badCursor) {
    throw new HttpError(400, 'invalid_cursor', 'malformed run event cursor')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_cursor', 'malformed run event cursor')
  }
  const rec = parsed as Record<string, unknown>
  const t = rec['t']
  const s = rec['s']
  const i = rec['i']
  if (
    typeof t !== 'number' || !Number.isSafeInteger(t)
    || typeof s !== 'number' || !Number.isSafeInteger(s)
    || typeof i !== 'string' || i.trim() === '' || i.length > 128
  ) {
    throw new HttpError(400, 'invalid_cursor', 'invalid run event cursor fields')
  }
  return { occurredAt: t, seq: s, id: i }
}

export function parseEventPayloadJson(rawJson: string): unknown {
  try {
    return JSON.parse(rawJson)
  } catch (_badJson) {
    // Malformed stored payload_json falls back to an empty object.
    return {}
  }
}

export function projectRunEvent(
  row: TaskRunEventRow,
  options: { readonly includePayload?: boolean; readonly inlinePayloadMaxBytes?: number } = {},
): RunEventViewItem {
  const { payload_json: rawPayloadJson, ...rest } = row
  const payloadBytes = Buffer.byteLength(rawPayloadJson, 'utf8')
  const inlineLimit = options.inlinePayloadMaxBytes
  if (options.includePayload !== true && inlineLimit !== undefined && payloadBytes > inlineLimit) {
    const preview = rawPayloadJson.slice(0, 512)
    return {
      ...rest,
      payload: { _truncated: true, preview },
      payloadBytes,
      payloadTruncated: true,
    }
  }
  return {
    ...rest,
    payload: parseEventPayloadJson(rawPayloadJson),
    payloadBytes,
  }
}

export function projectRunEventsPage(
  rows: readonly TaskRunEventRow[],
  options: {
    readonly limit: number
    readonly totalCount: number
    readonly order: 'asc' | 'desc'
    readonly maxBytes: number
    readonly inlinePayloadMaxBytes?: number
    readonly includePayload?: boolean
  },
): { readonly events: RunEventViewItem[]; readonly eventsMeta: RunEventsMeta } {
  const hasMoreFromDb = rows.length > options.limit
  const candidateRows = rows.slice(0, options.limit)
  const events: RunEventViewItem[] = []
  let usedBytes = 0
  let truncatedByBytes = false
  let truncatedCount = 0

  for (const row of candidateRows) {
    const projected = projectRunEvent(row, {
      ...(options.includePayload !== undefined ? { includePayload: options.includePayload } : {}),
      ...(options.inlinePayloadMaxBytes !== undefined ? { inlinePayloadMaxBytes: options.inlinePayloadMaxBytes } : {}),
    })
    const itemBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8') + 2
    if (events.length > 0 && usedBytes + itemBytes > options.maxBytes) {
      truncatedByBytes = true
      break
    }
    events.push(projected)
    if (projected.payloadTruncated === true) truncatedCount += 1
    usedBytes += itemBytes
  }

  const hasMore = hasMoreFromDb || truncatedByBytes || events.length < candidateRows.length
  const last = events.length > 0 ? events[events.length - 1] : undefined
  const nextCursor = hasMore && last !== undefined
    ? encodeRunEventCursor({
        occurredAt: Number(last.occurred_at),
        seq: Number(last.seq),
        id: last.id,
      })
    : null

  return {
    events,
    eventsMeta: {
      totalCount: options.totalCount,
      returnedCount: events.length,
      truncatedCount,
      hasMore,
      nextCursor,
      order: options.order,
      truncatedByBytes,
    },
  }
}
