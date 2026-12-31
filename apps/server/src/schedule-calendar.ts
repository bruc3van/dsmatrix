/**
 * Strict calendar validation, DST-safe wall-clock resolution, RFC 5545 RRULE
 * stepping, and safe schedule timestamp formatting shared by the automation
 * store and HTTP routes.
 * @module @dsmatrix/server/schedule-calendar
 */

import type { ScheduleKind } from '@dsmatrix/protocol'
import { HttpError } from './http.ts'

export const MIN_SCHEDULE_EPOCH_MS = 0
export const MAX_SCHEDULE_EPOCH_MS = 253_402_300_799_999
export const MAX_EVERY_INTERVAL_MS = 365 * 86_400_000
export const ONE_SHOT_SCHEDULE_KINDS: ReadonlySet<ScheduleKind> = new Set(['at', 'after'])

export type ScheduleNoFutureRunReason =
  | 'past_at'
  | 'past_until'
  | 'no_matching_date'
  | 'beyond_max_date'

export type ScheduleResolution =
  | { readonly status: 'ok'; readonly nextRunAt: number }
  | { readonly status: 'ended'; readonly reason: 'past_at' | 'past_until' | 'no_matching_date' }
  | { readonly status: 'unreachable'; readonly reason: 'beyond_max_date' }

const INT_RE = /^\d+$/
const DURATION_RE = /^(\d+)\s*(ms|s|m|h|d)$/i
const DAILY_TIME_RE = /^(\d{1,2}):(\d{2})$/
const WEEKLY_EXPR_RE = /^([A-Za-z0-7,\s]+?)\s+(\d{1,2}):(\d{2})$/
const ISO_AT_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i
const RRULE_UNTIL_BASIC_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i
const MAX_PERIOD_STEPS = 20_000
const MAX_CRON_SEARCH_YEARS = 40

const DAY_NAME_MAP: Record<string, number> = {
  sun: 0, su: 0, '0': 0, '7': 0,
  mon: 1, mo: 1, '1': 1,
  tue: 2, tu: 2, '2': 2,
  wed: 3, we: 3, '3': 3,
  thu: 4, th: 4, '4': 4,
  fri: 5, fr: 5, '5': 5,
  sat: 6, sa: 6, '6': 6,
}

const MAX_DAYS_BY_MONTH: Record<number, number> = {
  1: 31, 2: 29, 3: 31, 4: 30, 5: 31, 6: 30,
  7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31,
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
}

const DATE_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>()

export function isSafeScheduleEpochMs(ms: unknown): ms is number {
  return typeof ms === 'number'
    && Number.isSafeInteger(ms)
    && ms >= MIN_SCHEDULE_EPOCH_MS
    && ms <= MAX_SCHEDULE_EPOCH_MS
}

export function toSafeIsoString(ms: unknown): string | null {
  if (ms === null || ms === undefined) return null
  const num = typeof ms === 'number' ? ms : Number(ms)
  if (!isSafeScheduleEpochMs(num)) return null
  return new Date(num).toISOString()
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return MAX_DAYS_BY_MONTH[month] ?? 31
}

export function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || year < 1970 || year > 9999) return false
  if (!Number.isInteger(month) || month < 1 || month > 12) return false
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)) return false
  return true
}

export function validateTimeZone(tz: string): string {
  const trimmed = tz.trim() || 'Asia/Shanghai'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
  } catch {
    throw new HttpError(400, 'invalid_time_zone', 'invalid IANA time zone: ' + trimmed)
  }
  return trimmed
}

function getDateFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = DATE_FORMATTER_CACHE.get(timeZone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    })
    DATE_FORMATTER_CACHE.set(timeZone, fmt)
  }
  return fmt
}

function localParts(ms: number, timeZone: string): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  weekday: number
} {
  const parts = getDateFormatter(timeZone).formatToParts(new Date(ms))
  const get = (type: string): string => parts.find(p => p.type === type)?.value ?? ''
  const rawHour = Number.parseInt(get('hour'), 10)
  return {
    year: Number.parseInt(get('year'), 10),
    month: Number.parseInt(get('month'), 10),
    day: Number.parseInt(get('day'), 10),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number.parseInt(get('minute'), 10),
    weekday: WEEKDAY_INDEX[get('weekday')] ?? 0,
  }
}

function resolveLocalWallTimeMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number | null {
  if (!isValidGregorianDate(year, month, day)) return null
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, second, 0)
  let guess = targetWallMs
  for (let i = 0; i < 4; i += 1) {
    const p = localParts(guess, timeZone)
    const wallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, second, 0)
    const diff = targetWallMs - wallMs
    if (diff === 0) break
    guess += diff
  }
  if (!isSafeScheduleEpochMs(guess)) return null
  const verified = localParts(guess, timeZone)
  if (
    verified.year !== year
    || verified.month !== month
    || verified.day !== day
    || verified.hour !== hour
    || verified.minute !== minute
  ) {
    return null
  }
  // During autumn DST fallback, select the first wall-clock occurrence consistently.
  for (const offsetMs of [3_600_000, 1_800_000]) {
    const earlier = guess - offsetMs
    if (isSafeScheduleEpochMs(earlier)) {
      const ep = localParts(earlier, timeZone)
      if (
        ep.year === year
        && ep.month === month
        && ep.day === day
        && ep.hour === hour
        && ep.minute === minute
      ) {
        return earlier
      }
    }
  }
  return guess
}

function parseStrictInt(raw: string): number {
  if (!INT_RE.test(raw)) throw new HttpError(400, 'invalid_schedule_expr', 'cron value must be integer')
  const val = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(val)) throw new HttpError(400, 'invalid_schedule_expr', 'integer value out of range')
  return val
}

function parseDurationMs(raw: string): number | null {
  const trimmed = raw.trim()
  if (INT_RE.test(trimmed)) {
    const n = Number(trimmed)
    return Number.isSafeInteger(n) ? n : null
  }
  const m = DURATION_RE.exec(trimmed)
  if (m === null) return null
  const amount = Number.parseInt(m[1] ?? '', 10)
  const unit = (m[2] ?? '').toLowerCase()
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
  const result = amount * factor
  return Number.isSafeInteger(result) ? result : null
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_notJson) {
    // Schedule expressions may be plain text rather than JSON.
    return undefined
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined
}

function parseOffsetMs(offsetRaw: string): number | null {
  if (offsetRaw === 'Z' || offsetRaw === 'z') return 0
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(offsetRaw)
  if (m === null) return null
  const sign = m[1] === '-' ? -1 : 1
  const hh = Number.parseInt(m[2] ?? '', 10)
  const mm = Number.parseInt(m[3] ?? '', 10)
  if (hh > 23 || mm > 59) return null
  return sign * (hh * 60 + mm) * 60_000
}

function parseStrictDateTimeMs(trimmed: string, timeZone: string, allowRawEpoch: boolean): number | null {
  if (allowRawEpoch && /^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed)
    return isSafeScheduleEpochMs(n) ? n : null
  }
  const m = ISO_AT_RE.exec(trimmed)
  if (m === null) return null
  const year = Number.parseInt(m[1] ?? '', 10)
  const month = Number.parseInt(m[2] ?? '', 10)
  const day = Number.parseInt(m[3] ?? '', 10)
  if (!isValidGregorianDate(year, month, day)) return null
  const hasTime = m[4] !== undefined && m[5] !== undefined
  const hour = hasTime ? Number.parseInt(m[4] ?? '0', 10) : 0
  const minute = hasTime ? Number.parseInt(m[5] ?? '0', 10) : 0
  const second = m[6] !== undefined ? Number.parseInt(m[6], 10) : 0
  const fracRaw = m[7] ?? ''
  const millis = fracRaw === '' ? 0 : Number.parseInt(fracRaw.padEnd(3, '0'), 10)
  if (hour > 23 || minute > 59 || second > 59) return null

  const tzToken = m[8]
  if (tzToken !== undefined) {
    const offsetMs = parseOffsetMs(tzToken)
    if (offsetMs === null) return null
    const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMs
    return isSafeScheduleEpochMs(utcMs) ? utcMs : null
  }
  if (!hasTime) {
    const utcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0)
    return isSafeScheduleEpochMs(utcMs) ? utcMs : null
  }
  const resolved = resolveLocalWallTimeMs(year, month, day, hour, minute, second, timeZone)
  if (resolved === null) return null
  const withMillis = resolved + millis
  return isSafeScheduleEpochMs(withMillis) ? withMillis : null
}

function parseAtExprMs(trimmed: string, timeZone: string): number | null {
  return parseStrictDateTimeMs(trimmed, timeZone, true)
}

function parseCronField(field: string, min: number, max: number, allowSevenAsZero = false): Set<number> {
  const values = new Set<number>()
  const effectiveMax = allowSevenAsZero ? 7 : max
  for (const rawPart of field.split(',')) {
    const part = rawPart.trim()
    if (part === '') throw new HttpError(400, 'invalid_schedule_expr', 'empty cron field segment')
    const stepSplit = part.split('/')
    if (stepSplit.length > 2) throw new HttpError(400, 'invalid_schedule_expr', 'invalid cron step')
    const rangeExpr = stepSplit[0] ?? ''
    const step = stepSplit[1] === undefined ? 1 : parseStrictInt(stepSplit[1].trim())
    if (!Number.isSafeInteger(step) || step < 1 || step > effectiveMax - min + 1) {
      throw new HttpError(400, 'invalid_schedule_expr', 'invalid cron step value')
    }
    let start: number
    let end: number
    if (rangeExpr === '*') {
      start = min
      end = max
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-')
      if (bounds.length !== 2) throw new HttpError(400, 'invalid_schedule_expr', 'invalid cron range')
      start = parseStrictInt((bounds[0] ?? '').trim())
      end = parseStrictInt((bounds[1] ?? '').trim())
    } else {
      start = parseStrictInt(rangeExpr.trim())
      end = start
    }
    if (start < min || end > effectiveMax || start > end) {
      throw new HttpError(400, 'invalid_schedule_expr', 'cron value out of range')
    }
    for (let v = start; v <= end; v += step) {
      values.add(allowSevenAsZero && v === 7 ? 0 : v)
    }
  }
  if (values.size === 0) throw new HttpError(400, 'invalid_schedule_expr', 'cron field matched no values')
  return values
}

interface ParsedCron {
  minutes: number[]
  hours: number[]
  daysOfMonth: Set<number>
  months: number[]
  daysOfWeek: Set<number>
  domAny: boolean
  dowAny: boolean
}

function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/u)
  if (parts.length !== 5) {
    throw new HttpError(400, 'invalid_schedule_expr', 'cron expression must have 5 fields')
  }
  const [m, h, dom, mon, dow] = parts as [string, string, string, string, string]
  const minutes = [...parseCronField(m, 0, 59)].sort((a, b) => a - b)
  const hours = [...parseCronField(h, 0, 23)].sort((a, b) => a - b)
  const daysOfMonth = parseCronField(dom, 1, 31)
  const months = [...parseCronField(mon, 1, 12)].sort((a, b) => a - b)
  const daysOfWeek = parseCronField(dow, 0, 6, true)
  const domAny = dom.trim() === '*'
  const dowAny = dow.trim() === '*'
  if (!domAny && dowAny) {
    let hasValidCalendarDay = false
    for (const month of months) {
      const maxDay = MAX_DAYS_BY_MONTH[month] ?? 31
      for (const day of daysOfMonth) {
        if (day <= maxDay) {
          hasValidCalendarDay = true
          break
        }
      }
      if (hasValidCalendarDay) break
    }
    if (!hasValidCalendarDay) {
      throw new HttpError(400, 'invalid_schedule_expr', 'cron month/day combination never occurs on calendar')
    }
  }
  return { minutes, hours, daysOfMonth, months, daysOfWeek, domAny, dowAny }
}

function parseDailyExpr(trimmed: string): { hour: number; minute: number } {
  const obj = parseJsonObjectSafe(trimmed)
  if (obj !== undefined) {
    if (typeof obj['hour'] !== 'number' || typeof obj['minute'] !== 'number' || !Number.isInteger(obj['hour']) || !Number.isInteger(obj['minute'])) {
      throw new HttpError(400, 'invalid_schedule_expr', 'daily JSON requires integer hour and minute')
    }
    if (obj['hour'] < 0 || obj['hour'] > 23 || obj['minute'] < 0 || obj['minute'] > 59) {
      throw new HttpError(400, 'invalid_schedule_expr', 'daily hour/minute out of range')
    }
    return { hour: obj['hour'], minute: obj['minute'] }
  }
  const m = DAILY_TIME_RE.exec(trimmed)
  if (m === null) {
    throw new HttpError(400, 'invalid_schedule_expr', 'daily schedule must be HH:mm or {"hour":H,"minute":M}')
  }
  const hour = Number.parseInt(m[1] ?? '', 10)
  const minute = Number.parseInt(m[2] ?? '', 10)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new HttpError(400, 'invalid_schedule_expr', 'daily hour/minute out of range')
  }
  return { hour, minute }
}

function parseWeeklyExpr(trimmed: string): { hour: number; minute: number; daysOfWeek: number[] } {
  const obj = parseJsonObjectSafe(trimmed)
  if (obj !== undefined) {
    if (typeof obj['hour'] !== 'number' || typeof obj['minute'] !== 'number' || !Number.isInteger(obj['hour']) || !Number.isInteger(obj['minute'])) {
      throw new HttpError(400, 'invalid_schedule_expr', 'weekly JSON requires integer hour and minute')
    }
    if (obj['hour'] < 0 || obj['hour'] > 23 || obj['minute'] < 0 || obj['minute'] > 59) {
      throw new HttpError(400, 'invalid_schedule_expr', 'weekly hour/minute out of range')
    }
    if (!Array.isArray(obj['daysOfWeek']) || obj['daysOfWeek'].length === 0) {
      throw new HttpError(400, 'invalid_schedule_expr', 'weekly JSON requires non-empty daysOfWeek array')
    }
    const days = new Set<number>()
    for (const d of obj['daysOfWeek']) {
      if (typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 7) {
        days.add(d === 7 ? 0 : d)
      } else if (typeof d === 'string') {
        const mapped = DAY_NAME_MAP[d.trim().toLowerCase()]
        if (mapped === undefined) throw new HttpError(400, 'invalid_schedule_expr', 'invalid weekday: ' + d)
        days.add(mapped)
      } else {
        throw new HttpError(400, 'invalid_schedule_expr', 'invalid weekday in daysOfWeek')
      }
    }
    return { hour: obj['hour'], minute: obj['minute'], daysOfWeek: [...days].sort((a, b) => a - b) }
  }
  const m = WEEKLY_EXPR_RE.exec(trimmed)
  if (m === null) {
    throw new HttpError(400, 'invalid_schedule_expr', 'weekly schedule must be "MON,WED 09:00" or JSON')
  }
  const dayTokens = (m[1] ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (dayTokens.length === 0) throw new HttpError(400, 'invalid_schedule_expr', 'weekly schedule requires at least one weekday')
  const days = new Set<number>()
  for (const tok of dayTokens) {
    const mapped = DAY_NAME_MAP[tok.toLowerCase()]
    if (mapped === undefined) throw new HttpError(400, 'invalid_schedule_expr', 'invalid weekday: ' + tok)
    days.add(mapped)
  }
  const hour = Number.parseInt(m[2] ?? '', 10)
  const minute = Number.parseInt(m[3] ?? '', 10)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new HttpError(400, 'invalid_schedule_expr', 'weekly hour/minute out of range')
  }
  return { hour, minute, daysOfWeek: [...days].sort((a, b) => a - b) }
}

interface ParsedRRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY'
  interval: number
  byHour: number[]
  byMinute: number[]
  byDay: Set<number> | null
  byMonthDay: Set<number> | null
  untilMs: number | null
}

function parseRRuleUntil(raw: string, timeZone: string): number {
  const trimmed = raw.trim()
  const basic = RRULE_UNTIL_BASIC_RE.exec(trimmed)
  if (basic !== null) {
    const year = Number.parseInt(basic[1] ?? '', 10)
    const month = Number.parseInt(basic[2] ?? '', 10)
    const day = Number.parseInt(basic[3] ?? '', 10)
    const hour = Number.parseInt(basic[4] ?? '', 10)
    const minute = Number.parseInt(basic[5] ?? '', 10)
    const second = Number.parseInt(basic[6] ?? '', 10)
    if (!isValidGregorianDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      throw new HttpError(400, 'invalid_schedule_expr', 'invalid RRULE UNTIL calendar date')
    }
    const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0)
    if (!isSafeScheduleEpochMs(utcMs)) {
      throw new HttpError(400, 'invalid_schedule_expr', 'RRULE UNTIL timestamp out of range')
    }
    return utcMs
  }
  const parsed = parseStrictDateTimeMs(trimmed, timeZone, false)
  if (parsed === null) {
    throw new HttpError(400, 'invalid_schedule_expr', 'invalid RRULE UNTIL timestamp')
  }
  return parsed
}

function parseRRule(trimmed: string, timeZone = 'UTC'): ParsedRRule {
  const body = trimmed.replace(/^RRULE:/i, '').trim()
  if (body === '') throw new HttpError(400, 'invalid_schedule_expr', 'empty RRULE expression')
  const kv = new Map<string, string>()
  for (const seg of body.split(';')) {
    const s = seg.trim()
    if (s === '') continue
    const eq = s.indexOf('=')
    if (eq <= 0) throw new HttpError(400, 'invalid_schedule_expr', 'invalid RRULE segment: ' + s)
    const k = s.slice(0, eq).trim().toUpperCase()
    const v = s.slice(eq + 1).trim()
    if (v === '') throw new HttpError(400, 'invalid_schedule_expr', 'empty RRULE value for ' + k)
    kv.set(k, v)
  }
  const freqRaw = (kv.get('FREQ') ?? '').toUpperCase()
  if (freqRaw !== 'DAILY' && freqRaw !== 'WEEKLY' && freqRaw !== 'MONTHLY') {
    throw new HttpError(400, 'invalid_schedule_expr', 'RRULE FREQ must be DAILY, WEEKLY, or MONTHLY')
  }
  const allowedKeys = new Set(['FREQ', 'INTERVAL', 'BYHOUR', 'BYMINUTE', 'BYDAY', 'BYMONTHDAY', 'UNTIL'])
  for (const k of kv.keys()) {
    if (!allowedKeys.has(k)) throw new HttpError(400, 'invalid_schedule_expr', 'unsupported RRULE parameter: ' + k)
  }
  const intervalRaw = kv.get('INTERVAL')
  const interval = intervalRaw === undefined ? 1 : parseStrictInt(intervalRaw)
  if (interval < 1 || interval > 366) throw new HttpError(400, 'invalid_schedule_expr', 'RRULE INTERVAL out of range')
  const byHour = kv.has('BYHOUR') ? [...parseCronField(kv.get('BYHOUR') as string, 0, 23)].sort((a, b) => a - b) : [0]
  const byMinute = kv.has('BYMINUTE') ? [...parseCronField(kv.get('BYMINUTE') as string, 0, 59)].sort((a, b) => a - b) : [0]
  let byDay: Set<number> | null = null
  if (kv.has('BYDAY')) {
    byDay = new Set<number>()
    for (const tok of (kv.get('BYDAY') as string).split(',')) {
      const mapped = DAY_NAME_MAP[tok.trim().toLowerCase()]
      if (mapped === undefined) throw new HttpError(400, 'invalid_schedule_expr', 'invalid RRULE BYDAY: ' + tok)
      byDay.add(mapped)
    }
    if (byDay.size === 0) throw new HttpError(400, 'invalid_schedule_expr', 'empty RRULE BYDAY')
  }
  let byMonthDay: Set<number> | null = null
  if (kv.has('BYMONTHDAY')) {
    byMonthDay = parseCronField(kv.get('BYMONTHDAY') as string, 1, 31)
  }
  const untilMs = kv.has('UNTIL') ? parseRRuleUntil(kv.get('UNTIL') as string, timeZone) : null
  return { freq: freqRaw, interval, byHour, byMinute, byDay, byMonthDay, untilMs }
}

function utcOffsetAtMs(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0) - Math.floor(ms / 60_000) * 60_000
}

function lowerBound(arr: readonly number[], target: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((arr[mid] as number) < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function constantDayUtcOffset(year: number, month: number, day: number, timeZone: string): number | null {
  if (!isValidGregorianDate(year, month, day)) return null
  const startWall = Date.UTC(year, month - 1, day, 0, 0, 0, 0)
  const endWall = Date.UTC(year, month - 1, day, 23, 59, 0, 0)
  if (!isSafeScheduleEpochMs(startWall) || !isSafeScheduleEpochMs(endWall)) return null
  const startOffset = utcOffsetAtMs(startWall, timeZone)
  const startEpoch = startWall - startOffset
  const endEpoch = endWall - startOffset
  if (!isSafeScheduleEpochMs(startEpoch) || !isSafeScheduleEpochMs(endEpoch)) return null
  // Probe boundaries and ±2h margins to guarantee no DST transition touches this calendar day.
  const probes = [
    startEpoch - 7_200_000,
    startEpoch,
    startEpoch + 43_200_000,
    endEpoch,
    endEpoch + 7_200_000,
  ]
  for (const probe of probes) {
    if (!isSafeScheduleEpochMs(probe)) return null
    if (utcOffsetAtMs(probe, timeZone) !== startOffset) return null
  }
  return startOffset
}

function findEarliestTimeOnDate(
  year: number,
  month: number,
  day: number,
  hours: readonly number[],
  minutes: readonly number[],
  timeZone: string,
  afterMs: number,
  maxMs: number,
  anchor?: { year: number; month: number; day: number; hour: number; minute: number },
): number | null {
  if (hours.length === 0 || minutes.length === 0) return null
  const isAnchorDay = anchor !== undefined && anchor.year === year && anchor.month === month && anchor.day === day
  const fixedOffset = constantDayUtcOffset(year, month, day, timeZone)
  if (fixedOffset !== null) {
    const startHour = isAnchorDay ? anchor.hour : 0
    const hStart = lowerBound(hours, startHour)
    for (let hi = hStart; hi < hours.length; hi += 1) {
      const hour = hours[hi] as number
      const minMinute = isAnchorDay && hour === anchor.hour ? anchor.minute : 0
      const mStart = lowerBound(minutes, minMinute)
      for (let mi = mStart; mi < minutes.length; mi += 1) {
        const minute = minutes[mi] as number
        const ms = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - fixedOffset
        if (ms > maxMs) return null
        if (ms > afterMs && isSafeScheduleEpochMs(ms)) {
          const check = localParts(ms, timeZone)
          if (check.year === year && check.month === month && check.day === day && check.hour === hour && check.minute === minute) {
            return ms
          }
          const exact = resolveLocalWallTimeMs(year, month, day, hour, minute, 0, timeZone)
          if (exact !== null && exact > afterMs && exact <= maxMs) return exact
        }
      }
    }
    return null
  }
  const minHour = isAnchorDay ? Math.max(0, anchor.hour - 2) : 0
  const hStart = lowerBound(hours, minHour)
  for (let hi = hStart; hi < hours.length; hi += 1) {
    const hour = hours[hi] as number
    for (const minute of minutes) {
      const ms = resolveLocalWallTimeMs(year, month, day, hour, minute, 0, timeZone)
      if (ms !== null && ms > afterMs && ms <= maxMs) {
        return ms
      }
    }
  }
  return null
}

function resolveNextCron(cronExpr: string, timeZone: string, afterMs: number): ScheduleResolution {
  const cron = parseCron(cronExpr)
  const anchor = localParts(afterMs, timeZone)
  const maxYear = Math.min(9999, anchor.year + MAX_CRON_SEARCH_YEARS)
  for (let year = anchor.year; year <= maxYear; year += 1) {
    for (const month of cron.months) {
      if (year === anchor.year && month < anchor.month) continue
      const dim = daysInMonth(year, month)
      const startDay = year === anchor.year && month === anchor.month ? anchor.day : 1
      for (let day = startDay; day <= dim; day += 1) {
        const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
        const domMatch = cron.daysOfMonth.has(day)
        const dowMatch = cron.daysOfWeek.has(weekday)
        const dayOk = (cron.domAny && cron.dowAny)
          || (cron.domAny && dowMatch)
          || (cron.dowAny && domMatch)
          || (!cron.domAny && !cron.dowAny && (domMatch || dowMatch))
        if (!dayOk) continue
        const found = findEarliestTimeOnDate(
          year,
          month,
          day,
          cron.hours,
          cron.minutes,
          timeZone,
          afterMs,
          MAX_SCHEDULE_EPOCH_MS,
          anchor,
        )
        if (found !== null) {
          return { status: 'ok', nextRunAt: found }
        }
      }
    }
  }
  return maxYear >= 9999
    ? { status: 'unreachable', reason: 'beyond_max_date' }
    : { status: 'ended', reason: 'no_matching_date' }
}

function resolveNextRRule(rruleExpr: string, timeZone: string, afterMs: number): ScheduleResolution {
  const rule = parseRRule(rruleExpr, timeZone)
  if (rule.untilMs !== null && afterMs >= rule.untilMs) {
    return { status: 'ended', reason: 'past_until' }
  }
  const maxMs = rule.untilMs !== null ? Math.min(rule.untilMs, MAX_SCHEDULE_EPOCH_MS) : MAX_SCHEDULE_EPOCH_MS
  const anchor = localParts(afterMs, timeZone)
  const anchorDayOrdinal = Math.floor(Date.UTC(anchor.year, anchor.month - 1, anchor.day) / 86_400_000)

  if (rule.freq === 'DAILY') {
    for (let step = 0; step < MAX_PERIOD_STEPS; step += 1) {
      const dayOrd = anchorDayOrdinal + step * rule.interval
      const approxMs = dayOrd * 86_400_000
      if (approxMs - 86_400_000 > maxMs) break
      const dObj = new Date(approxMs)
      const year = dObj.getUTCFullYear()
      if (year > 9999) return { status: 'unreachable', reason: 'beyond_max_date' }
      const month = dObj.getUTCMonth() + 1
      const day = dObj.getUTCDate()
      const weekday = dObj.getUTCDay()
      if (rule.byDay !== null && !rule.byDay.has(weekday)) continue
      if (rule.byMonthDay !== null && !rule.byMonthDay.has(day)) continue
      const found = findEarliestTimeOnDate(year, month, day, rule.byHour, rule.byMinute, timeZone, afterMs, maxMs, anchor)
      if (found !== null) return { status: 'ok', nextRunAt: found }
    }
  } else if (rule.freq === 'WEEKLY') {
    const weekStartOrdinal = anchorDayOrdinal - anchor.weekday
    const allowedWeekdays = rule.byDay !== null ? [...rule.byDay].sort((a, b) => a - b) : [anchor.weekday]
    for (let step = 0; step < MAX_PERIOD_STEPS; step += 1) {
      const baseDay = weekStartOrdinal + step * rule.interval * 7
      if ((baseDay - 1) * 86_400_000 > maxMs) break
      for (const wd of allowedWeekdays) {
        const dayOrd = baseDay + wd
        if (dayOrd < anchorDayOrdinal) continue
        const approxMs = dayOrd * 86_400_000
        if (approxMs - 86_400_000 > maxMs) break
        const dObj = new Date(approxMs)
        const year = dObj.getUTCFullYear()
        if (year > 9999) return { status: 'unreachable', reason: 'beyond_max_date' }
        const month = dObj.getUTCMonth() + 1
        const day = dObj.getUTCDate()
        if (rule.byMonthDay !== null && !rule.byMonthDay.has(day)) continue
        const found = findEarliestTimeOnDate(year, month, day, rule.byHour, rule.byMinute, timeZone, afterMs, maxMs, anchor)
        if (found !== null) return { status: 'ok', nextRunAt: found }
      }
    }
  } else {
    // RFC 5545 §3.3.10: BYDAY without BYMONTHDAY in MONTHLY matches every matching weekday in the month;
    // only fall back to anchor.day when neither BYDAY nor BYMONTHDAY is present.
    const anchorMonthOrdinal = anchor.year * 12 + (anchor.month - 1)
    for (let step = 0; step < MAX_PERIOD_STEPS; step += 1) {
      const monthOrd = anchorMonthOrdinal + step * rule.interval
      const year = Math.floor(monthOrd / 12)
      const month = (monthOrd % 12) + 1
      if (year > 9999) return { status: 'unreachable', reason: 'beyond_max_date' }
      if (Date.UTC(year, month - 1, 1) - 86_400_000 > maxMs) break
      const dim = daysInMonth(year, month)
      const candidateDays: number[] = []
      if (rule.byMonthDay !== null && rule.byDay !== null) {
        for (let day = 1; day <= dim; day += 1) {
          if (!rule.byMonthDay.has(day)) continue
          const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
          if (rule.byDay.has(wd)) candidateDays.push(day)
        }
      } else if (rule.byDay !== null) {
        for (let day = 1; day <= dim; day += 1) {
          const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
          if (rule.byDay.has(wd)) candidateDays.push(day)
        }
      } else if (rule.byMonthDay !== null) {
        for (let day = 1; day <= dim; day += 1) {
          if (rule.byMonthDay.has(day)) candidateDays.push(day)
        }
      } else if (anchor.day <= dim) {
        candidateDays.push(anchor.day)
      }
      for (const day of candidateDays) {
        if (step === 0 && day < anchor.day) continue
        const found = findEarliestTimeOnDate(year, month, day, rule.byHour, rule.byMinute, timeZone, afterMs, maxMs, anchor)
        if (found !== null) return { status: 'ok', nextRunAt: found }
      }
    }
  }

  return rule.untilMs !== null
    ? { status: 'ended', reason: 'past_until' }
    : { status: 'ended', reason: 'no_matching_date' }
}

export function validateScheduleExpr(kind: ScheduleKind, expr: string, timeZone: string): void {
  const trimmed = expr.trim()
  if (trimmed === '' || trimmed.length > 512) {
    throw new HttpError(400, 'invalid_schedule_expr', 'schedule expression is required')
  }
  const validTz = validateTimeZone(timeZone)
  if (kind === 'cron') {
    parseCron(trimmed)
    return
  }
  if (kind === 'at') {
    const parsedMs = parseAtExprMs(trimmed, validTz)
    if (parsedMs === null || !isSafeScheduleEpochMs(parsedMs)) {
      throw new HttpError(400, 'invalid_schedule_expr', 'invalid or out-of-range calendar timestamp for at schedule')
    }
    return
  }
  if (kind === 'every') {
    const obj = parseJsonObjectSafe(trimmed)
    const intervalMs = obj !== undefined && typeof obj['intervalMs'] === 'number'
      ? obj['intervalMs']
      : parseDurationMs(trimmed)
    if (intervalMs === null || !Number.isFinite(intervalMs) || intervalMs < 60_000 || intervalMs > MAX_EVERY_INTERVAL_MS) {
      throw new HttpError(400, 'invalid_schedule_expr', 'every schedule interval must be between 60 seconds and 365 days')
    }
    return
  }
  if (kind === 'after') {
    const obj = parseJsonObjectSafe(trimmed)
    const delayMs = obj !== undefined && typeof obj['delayMs'] === 'number'
      ? obj['delayMs']
      : parseDurationMs(trimmed)
    if (delayMs === null || !Number.isFinite(delayMs) || delayMs < 1_000 || delayMs > MAX_EVERY_INTERVAL_MS) {
      throw new HttpError(400, 'invalid_schedule_expr', 'after schedule delay must be 1s to 365d')
    }
    return
  }
  if (kind === 'daily') {
    parseDailyExpr(trimmed)
    return
  }
  if (kind === 'weekly') {
    parseWeeklyExpr(trimmed)
    return
  }
  if (kind === 'rrule') {
    parseRRule(trimmed, validTz)
  }
}

export function resolveNextRunAt(
  kind: ScheduleKind,
  expr: string,
  timeZone: string,
  afterMs = Date.now(),
): ScheduleResolution {
  const validTz = validateTimeZone(timeZone)
  const trimmed = expr.trim()
  if (kind === 'cron') return resolveNextCron(trimmed, validTz, afterMs)
  if (kind === 'every') {
    const obj = parseJsonObjectSafe(trimmed)
    const intervalMs = obj !== undefined && typeof obj['intervalMs'] === 'number'
      ? obj['intervalMs']
      : parseDurationMs(trimmed)
    if (intervalMs === null || !Number.isFinite(intervalMs) || intervalMs < 60_000 || intervalMs > MAX_EVERY_INTERVAL_MS) {
      return { status: 'ended', reason: 'no_matching_date' }
    }
    const nextMs = afterMs + Math.floor(intervalMs)
    return isSafeScheduleEpochMs(nextMs)
      ? { status: 'ok', nextRunAt: nextMs }
      : { status: 'unreachable', reason: 'beyond_max_date' }
  }
  if (kind === 'at') {
    const ms = parseAtExprMs(trimmed, validTz)
    if (ms === null || !isSafeScheduleEpochMs(ms)) return { status: 'ended', reason: 'no_matching_date' }
    return ms > afterMs ? { status: 'ok', nextRunAt: ms } : { status: 'ended', reason: 'past_at' }
  }
  if (kind === 'after') {
    const obj = parseJsonObjectSafe(trimmed)
    const delayMs = obj !== undefined && typeof obj['delayMs'] === 'number'
      ? obj['delayMs']
      : parseDurationMs(trimmed)
    if (delayMs === null || !Number.isFinite(delayMs) || delayMs < 1_000 || delayMs > MAX_EVERY_INTERVAL_MS) {
      return { status: 'ended', reason: 'no_matching_date' }
    }
    const nextMs = afterMs + Math.floor(delayMs)
    return isSafeScheduleEpochMs(nextMs)
      ? { status: 'ok', nextRunAt: nextMs }
      : { status: 'unreachable', reason: 'beyond_max_date' }
  }
  if (kind === 'daily') {
    const parsed = parseDailyExpr(trimmed)
    return resolveNextCron(`${String(parsed.minute)} ${String(parsed.hour)} * * *`, validTz, afterMs)
  }
  if (kind === 'weekly') {
    const parsed = parseWeeklyExpr(trimmed)
    return resolveNextCron(`${String(parsed.minute)} ${String(parsed.hour)} * * ${parsed.daysOfWeek.join(',')}`, validTz, afterMs)
  }
  if (kind === 'rrule') {
    return resolveNextRRule(trimmed, validTz, afterMs)
  }
  return { status: 'ended', reason: 'no_matching_date' }
}

export function computeNextRunAt(
  kind: ScheduleKind,
  expr: string,
  timeZone: string,
  afterMs = Date.now(),
): number | null {
  const res = resolveNextRunAt(kind, expr, timeZone, afterMs)
  return res.status === 'ok' ? res.nextRunAt : null
}

export function computeNextRunAfterFire(
  kind: ScheduleKind,
  expr: string,
  timeZone: string,
  firedAtMs = Date.now(),
): number | null {
  if (ONE_SHOT_SCHEDULE_KINDS.has(kind)) return null
  return computeNextRunAt(kind, expr, timeZone, firedAtMs)
}

export function previewScheduleRunsDetailed(
  kind: ScheduleKind,
  expr: string,
  timeZone: string,
  count = 3,
  now = Date.now(),
): { readonly runs: number[]; readonly noFutureRunReason?: ScheduleNoFutureRunReason } {
  const validTz = validateTimeZone(timeZone)
  validateScheduleExpr(kind, expr, validTz)
  const limit = ONE_SHOT_SCHEDULE_KINDS.has(kind) ? 1 : Math.max(1, Math.min(10, Math.floor(count)))
  const runs: number[] = []
  let cursor = now
  let noFutureRunReason: ScheduleNoFutureRunReason | undefined
  for (let i = 0; i < limit; i += 1) {
    const resolved = resolveNextRunAt(kind, expr, validTz, cursor)
    if (resolved.status !== 'ok') {
      if (runs.length === 0) noFutureRunReason = resolved.reason
      break
    }
    if (!isSafeScheduleEpochMs(resolved.nextRunAt) || resolved.nextRunAt <= cursor) break
    runs.push(resolved.nextRunAt)
    cursor = resolved.nextRunAt
  }
  return { runs, ...(noFutureRunReason !== undefined ? { noFutureRunReason } : {}) }
}

export function previewScheduleRuns(
  kind: ScheduleKind,
  expr: string,
  timeZone: string,
  count = 3,
  now = Date.now(),
): number[] {
  return previewScheduleRunsDetailed(kind, expr, timeZone, count, now).runs
}
