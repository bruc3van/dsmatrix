import {
  normalizeDecisionAnswers,
  parseQuestionTextReplyToAnswers,
  type SerializedUserQuestionRecord,
} from '../../protocol/src/user-questions.ts'

export interface UserQuestionLike {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>
  readonly multiSelect?: boolean
  readonly intent?: { readonly kind?: string; readonly approve?: string; readonly reject?: string; readonly [key: string]: unknown }
}

export interface UserQuestionAnswerLike {
  readonly answers: Array<{ readonly id: string; readonly selected: string[]; readonly custom?: string }>
}

const MAX_AGENT_ANCESTOR_DEPTH = 8
const MAX_SERIALIZED_QUESTIONS = 32
const MAX_SERIALIZED_OPTIONS = 32
const MAX_SERIALIZED_QUESTION_CHARS = 800
const MAX_SERIALIZED_HEADER_CHARS = 120
const MAX_SERIALIZED_DETAIL_CHARS = 2_500
const MAX_SERIALIZED_OPTION_LABEL_CHARS = 200
const MAX_SERIALIZED_OPTION_DESC_CHARS = 400

function pushCandidate(out: string[], seen: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (trimmed === '' || seen.has(trimmed)) return
  seen.add(trimmed)
  out.push(trimmed)
}

export function extractSessionIdsFromAgent(agent: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  let cursor: unknown = agent
  for (let depth = 0; depth < MAX_AGENT_ANCESTOR_DEPTH && cursor !== null && typeof cursor === 'object'; depth += 1) {
    const rec = cursor as {
      id?: unknown
      parentSessionId?: unknown
      parent?: unknown
      session?: {
        id?: unknown
        parentSessionId?: unknown
        header?: {
          id?: unknown
          parentSession?: unknown
          parentSessionId?: unknown
          parentId?: unknown
        }
      }
    }
    pushCandidate(out, seen, rec.session?.id)
    pushCandidate(out, seen, rec.session?.header?.id)
    pushCandidate(out, seen, rec.session?.header?.parentSession)
    pushCandidate(out, seen, rec.session?.parentSessionId)
    pushCandidate(out, seen, rec.session?.header?.parentSessionId)
    pushCandidate(out, seen, rec.session?.header?.parentId)
    pushCandidate(out, seen, rec.parentSessionId)
    pushCandidate(out, seen, rec.id)
    cursor = rec.parent
  }
  return out
}

export function resolveActiveRunId(
  configRunId: string | undefined,
  activeRunsBySession: ReadonlyMap<string, string> | undefined,
  agent: unknown,
): string | undefined {
  const explicit = configRunId?.trim() || process.env['DSMATRIX_RUN_ID']?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  if (activeRunsBySession === undefined || activeRunsBySession.size === 0) return undefined
  for (const sid of extractSessionIdsFromAgent(agent)) {
    const matched = activeRunsBySession.get(sid)
    if (matched !== undefined && matched !== '') return matched
  }
  return undefined
}

function sanitizeIntentForApproval(
  intent: UserQuestionLike['intent'],
): Record<string, unknown> | undefined {
  if (intent === undefined || intent === null || typeof intent !== 'object') return undefined
  if (intent.kind === 'approval') {
    const compact: Record<string, unknown> = { kind: 'approval' }
    if (typeof intent.approve === 'string' && intent.approve.trim() !== '') {
      compact['approve'] = intent.approve.trim().slice(0, MAX_SERIALIZED_OPTION_LABEL_CHARS)
    }
    if (typeof intent.reject === 'string' && intent.reject.trim() !== '') {
      compact['reject'] = intent.reject.trim().slice(0, MAX_SERIALIZED_OPTION_LABEL_CHARS)
    }
    const remember = intent['remember']
    if (remember !== null && typeof remember === 'object' && !Array.isArray(remember)) {
      const rRec = remember as Record<string, unknown>
      const compactRemember: Record<string, string> = {}
      if (typeof rRec['approve'] === 'string' && rRec['approve'].trim() !== '') {
        compactRemember['approve'] = rRec['approve'].trim().slice(0, MAX_SERIALIZED_OPTION_LABEL_CHARS)
      }
      if (typeof rRec['reject'] === 'string' && rRec['reject'].trim() !== '') {
        compactRemember['reject'] = rRec['reject'].trim().slice(0, MAX_SERIALIZED_OPTION_LABEL_CHARS)
      }
      if (Object.keys(compactRemember).length > 0) compact['remember'] = compactRemember
    }
    return compact
  }
  return typeof intent.kind === 'string' && intent.kind.trim() !== ''
    ? { kind: intent.kind.trim().slice(0, 64) }
    : undefined
}

export function serializeQuestionsForApproval(questions: readonly UserQuestionLike[]): Array<Record<string, unknown>> {
  return questions.slice(0, MAX_SERIALIZED_QUESTIONS).map((q) => {
    const header = typeof q.header === 'string' && q.header.trim() !== ''
      ? q.header.trim().slice(0, MAX_SERIALIZED_HEADER_CHARS)
      : undefined
    const detail = typeof q.detail === 'string' && q.detail.trim() !== ''
      ? q.detail.trim().slice(0, MAX_SERIALIZED_DETAIL_CHARS)
      : undefined
    const options = Array.isArray(q.options) && q.options.length > 0
      ? q.options.slice(0, MAX_SERIALIZED_OPTIONS).map((o) => ({
          label: o.label.trim().slice(0, MAX_SERIALIZED_OPTION_LABEL_CHARS),
          ...(typeof o.description === 'string' && o.description.trim() !== ''
            ? { description: o.description.trim().slice(0, MAX_SERIALIZED_OPTION_DESC_CHARS) }
            : {}),
        }))
      : undefined
    const intent = sanitizeIntentForApproval(q.intent)
    return {
      id: q.id.trim().slice(0, 128),
      question: q.question.trim().slice(0, MAX_SERIALIZED_QUESTION_CHARS),
      ...(header !== undefined ? { header } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(q.multiSelect === true ? { multiSelect: true } : {}),
      ...(intent !== undefined ? { intent } : {}),
    }
  })
}

export function isApprovalIntentQuestions(questions: readonly UserQuestionLike[]): boolean {
  return questions.some((q) => q.intent?.kind === 'approval')
}

function toSerializedRecords(questions: readonly UserQuestionLike[]): SerializedUserQuestionRecord[] {
  return questions.map((q) => ({
    id: q.id,
    question: q.question,
    ...(q.header !== undefined ? { header: q.header } : {}),
    ...(q.detail !== undefined ? { detail: q.detail } : {}),
    ...(q.options !== undefined ? { options: q.options } : {}),
    ...(q.multiSelect === true ? { multiSelect: true } : {}),
    ...(q.intent !== undefined ? { intent: q.intent } : {}),
  }))
}

export function parseQuestionTextNoteToAnswers(
  questions: readonly UserQuestionLike[],
  rawNote: string,
): UserQuestionAnswerLike {
  return { answers: parseQuestionTextReplyToAnswers(toSerializedRecords(questions), rawNote) }
}

export function mapRemoteDecisionToQuestionAnswer(
  questions: readonly UserQuestionLike[],
  status: string,
  decision: Record<string, unknown> | null,
): UserQuestionAnswerLike | undefined {
  const firstQ = questions[0]
  if (firstQ === undefined) return undefined

  // Fail-closed for CUA approval-intent questions: only explicit `approved` or `denied` decisions
  // may resolve the gate; `answered`, arbitrary `decision.answers`, and free-text notes are rejected.
  if (isApprovalIntentQuestions(questions)) {
    const approvalQ = questions.find((q) => q.intent?.kind === 'approval')
    const intent = approvalQ?.intent
    if (approvalQ === undefined || intent === undefined) return undefined
    if (status === 'approved' && typeof intent.approve === 'string' && intent.approve !== '') {
      return { answers: [{ id: approvalQ.id, selected: [intent.approve] }] }
    }
    if (status === 'denied' && typeof intent.reject === 'string' && intent.reject !== '') {
      return { answers: [{ id: approvalQ.id, selected: [intent.reject] }] }
    }
    return undefined
  }

  if (status === 'approved' || status === 'answered') {
    const rawAnswers = decision !== null ? decision['answers'] : undefined
    if (Array.isArray(rawAnswers) && rawAnswers.length > 0) {
      const normalized = normalizeDecisionAnswers(rawAnswers)
      if (normalized.ok && normalized.value.length > 0) {
        return { answers: normalized.value }
      }
    }
    const note = typeof decision?.['note'] === 'string' ? decision['note'].trim() : ''
    if (note !== '') {
      return parseQuestionTextNoteToAnswers(questions, note)
    }
    return {
      answers: questions.map((q) => {
        const firstLabel = q.options?.[0]?.label
        return {
          id: q.id,
          selected: firstLabel !== undefined ? [firstLabel] : [],
        }
      }),
    }
  }
  return undefined
}
