export const MAX_QUESTION_REPLY_CHARS = 4_000
export const MAX_DECISION_ANSWERS = 64
export const MAX_DECISION_JSON_BYTES = 32 * 1024
export const MAX_ANSWER_ID_CHARS = 128
export const MAX_ANSWER_SELECTED_ITEMS = 32
export const MAX_ANSWER_SELECTED_CHARS = 512
export const MAX_ANSWER_CUSTOM_CHARS = 2_000

export interface UserQuestionOptionRecord {
  readonly label: string
  readonly description?: string
}

export interface UserQuestionIntentRecord {
  readonly kind?: string
  readonly approve?: string
  readonly reject?: string
  readonly [key: string]: unknown
}

export interface SerializedUserQuestionRecord {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly UserQuestionOptionRecord[]
  readonly multiSelect?: boolean
  readonly intent?: UserQuestionIntentRecord
}

export interface NormalizedQuestionAnswer {
  readonly id: string
  readonly selected: string[]
  readonly custom?: string
}

const SKIP_SINGLE_RE = /^(?:跳过|略过|略|skip|none|无|-)$/iu
const SKIP_ALL_RE = /^(?:全部跳过|都跳过|跳过全部|skip\s*all)$/iu
const EXPLICIT_LINE_MARKER_RE = /^(?:第[ \t]*(\d+)[ \t]*题|(?:问题|题|Q)[ \t]*(\d+)|\((\d+)\)|（(\d+)）)[ \t]*[.、)）:：]?[ \t]*(.*)$/iu
const BARE_LINE_MARKER_RE = /^(\d+)[ \t]*([.、)）:：])(.*)$/u
const INLINE_EXPLICIT_MARKER_RE = /(?:^|[ \t;；]+)(?:第[ \t]*(\d+)[ \t]*题|(?:问题|题|Q)[ \t]*(\d+)|\((\d+)\)|（(\d+)）)[ \t]*[.、)）:：]?[ \t]*/giu
const INLINE_BARE_MARKER_RE = /(?:^|[ \t;；]+)(\d+)[ \t]*([.、)）:：])[ \t]*/gu
const SINGLE_INDEX_TOKEN_RE = /^(?:\((\d+)\)|（(\d+)）|(\d+)[.)）]?)$/u
const NUMERIC_LIST_ONLY_RE = /^[0-9\s,，、/;；()（）.]+$/u

function normalizeFullWidthDigits(text: string): string {
  return text.replace(/[０-９]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

export function parsePayloadQuestions(payload: unknown): SerializedUserQuestionRecord[] {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return []
  const raw = (payload as Record<string, unknown>)['questions']
  if (!Array.isArray(raw)) return []
  const out: SerializedUserQuestionRecord[] = []
  for (let idx = 0; idx < raw.length && idx < MAX_DECISION_ANSWERS; idx += 1) {
    const item = raw[idx]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec['id'] === 'string' && rec['id'].trim() !== '' ? rec['id'].trim() : `q${String(idx + 1)}`
    const question = typeof rec['question'] === 'string' ? rec['question'].trim() : ''
    if (question === '') continue
    const header = typeof rec['header'] === 'string' && rec['header'].trim() !== '' ? rec['header'].trim() : undefined
    const detail = typeof rec['detail'] === 'string' && rec['detail'].trim() !== '' ? rec['detail'].trim() : undefined
    const multiSelect = rec['multiSelect'] === true
    const rawOpts = Array.isArray(rec['options']) ? rec['options'] : []
    const options: UserQuestionOptionRecord[] = []
    for (const opt of rawOpts) {
      if (opt === null || typeof opt !== 'object' || Array.isArray(opt)) continue
      const oRec = opt as Record<string, unknown>
      const label = typeof oRec['label'] === 'string' ? oRec['label'].trim() : ''
      if (label === '') continue
      const description = typeof oRec['description'] === 'string' && oRec['description'].trim() !== ''
        ? oRec['description'].trim()
        : undefined
      options.push(description !== undefined ? { label, description } : { label })
    }
    const intent = rec['intent'] !== null && typeof rec['intent'] === 'object' && !Array.isArray(rec['intent'])
      ? rec['intent'] as UserQuestionIntentRecord
      : undefined
    out.push({
      id,
      question,
      ...(header !== undefined ? { header } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(options.length > 0 ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(intent !== undefined ? { intent } : {}),
    })
  }
  return out
}

export function isApprovalIntentPayload(payload: unknown): boolean {
  return parsePayloadQuestions(payload).some((q) => q.intent?.kind === 'approval')
}

export function isInteractiveUserQuestionPayload(payload: unknown): boolean {
  const questions = parsePayloadQuestions(payload)
  return questions.length > 0 && !questions.some((q) => q.intent?.kind === 'approval')
}

export function normalizeDecisionAnswers(
  rawAnswers: unknown,
): { readonly ok: true; readonly value: NormalizedQuestionAnswer[] } | { readonly ok: false; readonly error: string } {
  if (!Array.isArray(rawAnswers) || rawAnswers.length > MAX_DECISION_ANSWERS) {
    return { ok: false, error: 'invalid_answers' }
  }
  const out: NormalizedQuestionAnswer[] = []
  for (const item of rawAnswers) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'invalid_answers' }
    }
    const rec = item as Record<string, unknown>
    if (typeof rec['id'] !== 'string') return { ok: false, error: 'invalid_answers' }
    const id = rec['id'].trim()
    if (id === '' || id.length > MAX_ANSWER_ID_CHARS) {
      return { ok: false, error: 'invalid_answers' }
    }
    const rawSelected = rec['selected']
    if (rawSelected !== undefined && !Array.isArray(rawSelected)) {
      return { ok: false, error: 'invalid_answers' }
    }
    const selected: string[] = []
    const seen = new Set<string>()
    if (Array.isArray(rawSelected)) {
      if (rawSelected.length > MAX_ANSWER_SELECTED_ITEMS) {
        return { ok: false, error: 'invalid_answers' }
      }
      for (const s of rawSelected) {
        if (typeof s !== 'string') return { ok: false, error: 'invalid_answers' }
        const cleaned = s.trim()
        if (cleaned === '') continue
        const bounded = cleaned.slice(0, MAX_ANSWER_SELECTED_CHARS)
        if (!seen.has(bounded)) {
          seen.add(bounded)
          selected.push(bounded)
        }
      }
    }
    let custom: string | undefined
    if (rec['custom'] !== undefined) {
      if (typeof rec['custom'] !== 'string') return { ok: false, error: 'invalid_answers' }
      const trimmedCustom = rec['custom'].trim()
      if (trimmedCustom !== '') custom = trimmedCustom.slice(0, MAX_ANSWER_CUSTOM_CHARS)
    }
    out.push({ id, selected, ...(custom !== undefined ? { custom } : {}) })
  }
  return { ok: true, value: out }
}

function matchExactOptionLabel(options: readonly UserQuestionOptionRecord[], text: string): string | undefined {
  const lower = text.trim().toLowerCase()
  if (lower === '') return undefined
  for (const opt of options) {
    if (opt.label.trim().toLowerCase() === lower) return opt.label
  }
  return undefined
}

function matchOptionIndexToken(options: readonly UserQuestionOptionRecord[], token: string): string | undefined {
  const m = SINGLE_INDEX_TOKEN_RE.exec(token.trim())
  if (m === null) return undefined
  const numStr = m[1] ?? m[2] ?? m[3]
  if (numStr === undefined) return undefined
  const idx = Number.parseInt(numStr, 10)
  if (!Number.isInteger(idx) || idx < 1 || idx > options.length) return undefined
  return options[idx - 1]?.label
}

function parseSingleQuestionSegment(q: SerializedUserQuestionRecord, rawSegment: string): NormalizedQuestionAnswer {
  const segment = rawSegment.trim().slice(0, MAX_ANSWER_CUSTOM_CHARS)
  if (segment === '') return { id: q.id, selected: [] }

  const options = q.options ?? []
  if (options.length > 0) {
    // Check exact option label before skip words so options literally named "无" or "None" remain selectable.
    const exact = matchExactOptionLabel(options, segment)
    if (exact !== undefined) return { id: q.id, selected: [exact] }
  }

  if (SKIP_SINGLE_RE.test(segment)) {
    return { id: q.id, selected: [] }
  }

  if (options.length > 0) {
    const singleIndexed = matchOptionIndexToken(options, segment)
    if (singleIndexed !== undefined) {
      return { id: q.id, selected: [singleIndexed] }
    }
    if (q.multiSelect === true) {
      const primaryTokens = segment.split(/[,，、;；]+/u).map((tok) => tok.trim()).filter((tok) => tok !== '')
      const tryMatchTokens = (tokens: readonly string[]): string[] | undefined => {
        if (tokens.length === 0) return undefined
        const picked: string[] = []
        const seen = new Set<string>()
        for (const tok of tokens) {
          const hit = matchOptionIndexToken(options, tok) ?? matchExactOptionLabel(options, tok)
          if (hit === undefined) return undefined
          if (!seen.has(hit)) {
            seen.add(hit)
            picked.push(hit)
          }
        }
        return picked.length > 0 ? picked : undefined
      }
      const primaryHit = tryMatchTokens(primaryTokens)
      if (primaryHit !== undefined) return { id: q.id, selected: primaryHit }
      if (NUMERIC_LIST_ONLY_RE.test(segment)) {
        const numericTokens = segment.split(/[\s,，、/;；]+/u).map((tok) => tok.trim()).filter((tok) => tok !== '')
        const numericHit = tryMatchTokens(numericTokens)
        if (numericHit !== undefined) return { id: q.id, selected: numericHit }
      }
    }
  }

  return { id: q.id, selected: [], custom: segment }
}

function parseLineAnchoredMarker(
  line: string,
  questionCount: number,
): { readonly num: number; readonly rest: string; readonly explicit: boolean } | undefined {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  const explicit = EXPLICIT_LINE_MARKER_RE.exec(trimmed)
  if (explicit !== null) {
    const numStr = explicit[1] ?? explicit[2] ?? explicit[3] ?? explicit[4]
    const num = numStr !== undefined ? Number.parseInt(numStr, 10) : 0
    if (Number.isInteger(num) && num >= 1 && num <= questionCount) {
      return { num, rest: (explicit[5] ?? '').trim(), explicit: true }
    }
  }
  const bare = BARE_LINE_MARKER_RE.exec(trimmed)
  if (bare !== null) {
    const sep = bare[2] ?? ''
    const afterSep = bare[3] ?? ''
    // Reject decimals (e.g. "2.5") and clock times (e.g. "3:30") where '.' or ':' directly precedes a digit.
    if ((sep === '.' || sep === ':') && /^\d/u.test(afterSep)) return undefined
    const num = Number.parseInt(bare[1] ?? '0', 10)
    if (Number.isInteger(num) && num >= 1 && num <= questionCount) {
      return { num, rest: afterSep.trim(), explicit: false }
    }
  }
  return undefined
}

function tryParseLineAnchoredMultiQuestion(
  questions: readonly SerializedUserQuestionRecord[],
  text: string,
): NormalizedQuestionAnswer[] | undefined {
  const lines = text.split(/\r?\n/u)
  const byNumber = new Map<number, string[]>()
  let activeNum: number | undefined
  let nonEmptyLines = 0
  let hasExplicitMarker = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed === '') continue
    nonEmptyLines += 1
    const marker = parseLineAnchoredMarker(trimmed, questions.length)
    if (nonEmptyLines === 1 && marker === undefined) return undefined
    if (marker !== undefined && !byNumber.has(marker.num)) {
      if (marker.explicit) hasExplicitMarker = true
      activeNum = marker.num
      byNumber.set(marker.num, marker.rest !== '' ? [marker.rest] : [])
    } else if (activeNum !== undefined) {
      const existing = byNumber.get(activeNum)
      if (existing !== undefined) existing.push(trimmed)
    }
  }

  if (byNumber.size === 0) return undefined
  // A single bare line like "1. foo; bar" should fall through to semicolon or combined-reply handling
  // rather than silently dropping questions 2..N; explicit markers (e.g. "Q2: foo", "第2题 foo") remain allowed.
  if (byNumber.size === 1 && nonEmptyLines === 1 && !hasExplicitMarker) return undefined
  return questions.map((q, idx) => {
    const parts = byNumber.get(idx + 1)
    if (parts === undefined || parts.length === 0) return { id: q.id, selected: [] }
    return parseSingleQuestionSegment(q, parts.join('\n'))
  })
}

function buildInlineMarkerAnswers(
  questions: readonly SerializedUserQuestionRecord[],
  text: string,
  markers: ReadonlyArray<{ readonly num: number; readonly matchStart: number; readonly valueStart: number }>,
): NormalizedQuestionAnswer[] | undefined {
  if (markers.length < 2) return undefined
  const firstMarker = markers[0]
  if (firstMarker === undefined || firstMarker.matchStart !== 0) return undefined
  // Require strictly increasing question numbers so incidental tokens never split natural prose.
  for (let i = 1; i < markers.length; i += 1) {
    const prev = markers[i - 1]
    const cur = markers[i]
    if (prev === undefined || cur === undefined || cur.num <= prev.num) return undefined
  }
  const byNumber = new Map<number, string>()
  for (let i = 0; i < markers.length; i += 1) {
    const cur = markers[i]
    if (cur === undefined) continue
    const next = markers[i + 1]
    const sliceEnd = next !== undefined ? next.matchStart : text.length
    byNumber.set(cur.num, text.slice(cur.valueStart, sliceEnd).trim())
  }
  return questions.map((q, idx) => {
    const seg = byNumber.get(idx + 1)
    if (seg === undefined || seg === '') return { id: q.id, selected: [] }
    return parseSingleQuestionSegment(q, seg)
  })
}

function tryParseInlineExplicitMultiQuestion(
  questions: readonly SerializedUserQuestionRecord[],
  text: string,
): NormalizedQuestionAnswer[] | undefined {
  if (/[\r\n]/u.test(text)) return undefined
  INLINE_EXPLICIT_MARKER_RE.lastIndex = 0
  const markers: Array<{ readonly num: number; readonly matchStart: number; readonly valueStart: number }> = []
  let match: RegExpExecArray | null
  while ((match = INLINE_EXPLICIT_MARKER_RE.exec(text)) !== null) {
    const numStr = match[1] ?? match[2] ?? match[3] ?? match[4]
    const num = numStr !== undefined ? Number.parseInt(numStr, 10) : 0
    if (Number.isInteger(num) && num >= 1 && num <= questions.length) {
      markers.push({ num, matchStart: match.index, valueStart: match.index + match[0].length })
    }
  }
  return buildInlineMarkerAnswers(questions, text, markers)
}

function tryParseInlineBareMultiQuestion(
  questions: readonly SerializedUserQuestionRecord[],
  text: string,
): NormalizedQuestionAnswer[] | undefined {
  if (/[\r\n]/u.test(text)) return undefined
  INLINE_BARE_MARKER_RE.lastIndex = 0
  const markers: Array<{ readonly num: number; readonly matchStart: number; readonly valueStart: number }> = []
  let match: RegExpExecArray | null
  while ((match = INLINE_BARE_MARKER_RE.exec(text)) !== null) {
    const sep = match[2] ?? ''
    const afterFull = text.slice(match.index + match[0].length)
    // Reject decimals (e.g. "2.5") and clock times (e.g. "3:30") where '.' or ':' directly precedes a digit.
    const sepEndIdx = match[0].lastIndexOf(sep) + sep.length
    const hasWhitespaceAfterSep = sepEndIdx < match[0].length
    if ((sep === '.' || sep === ':') && !hasWhitespaceAfterSep && /^\d/u.test(afterFull)) continue
    const num = Number.parseInt(match[1] ?? '0', 10)
    if (Number.isInteger(num) && num >= 1 && num <= questions.length) {
      markers.push({ num, matchStart: match.index, valueStart: match.index + match[0].length })
    }
  }
  return buildInlineMarkerAnswers(questions, text, markers)
}

export function parseQuestionTextReplyToAnswers(
  questions: readonly SerializedUserQuestionRecord[],
  rawText: string,
): NormalizedQuestionAnswer[] {
  if (questions.length === 0) return []
  const normalized = normalizeFullWidthDigits(rawText.trim().slice(0, MAX_QUESTION_REPLY_CHARS))
  if (normalized === '') {
    return questions.map((q) => ({ id: q.id, selected: [] }))
  }
  if (questions.length === 1) {
    const first = questions[0]
    return first !== undefined ? [parseSingleQuestionSegment(first, normalized)] : []
  }
  if (SKIP_ALL_RE.test(normalized)) {
    return questions.map((q) => ({ id: q.id, selected: [] }))
  }

  const inlineExplicit = tryParseInlineExplicitMultiQuestion(questions, normalized)
  if (inlineExplicit !== undefined) return inlineExplicit

  const inlineBare = tryParseInlineBareMultiQuestion(questions, normalized)
  if (inlineBare !== undefined) return inlineBare

  const lineAnchored = tryParseLineAnchoredMultiQuestion(questions, normalized)
  if (lineAnchored !== undefined) return lineAnchored

  const nonEmptyLines = normalized.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l !== '')
  if (nonEmptyLines.length === questions.length) {
    return questions.map((q, idx) => parseSingleQuestionSegment(q, nonEmptyLines[idx] ?? ''))
  }

  const semiParts = normalized.split(/[;；]/u).map((s) => s.trim()).filter((s) => s !== '')
  if (semiParts.length === questions.length) {
    return questions.map((q, idx) => parseSingleQuestionSegment(q, semiParts[idx] ?? ''))
  }

  return questions.map((q, idx) => ({
    id: q.id,
    selected: [],
    custom: idx === 0 ? normalized.slice(0, MAX_ANSWER_CUSTOM_CHARS) : '（见第1题综合回复）',
  }))
}
