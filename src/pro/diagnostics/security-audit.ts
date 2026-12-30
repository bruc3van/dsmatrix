import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Redactor } from './redactor.ts'
import { readTailUtf8Safe } from './tail-read.ts'
import type { DiagnosticsSecurityAuditSummary } from './types.ts'

const SECURITY_AUDIT_DIRNAME = 'security-audit'
const MAX_SECURITY_AUDIT_FILES = 3
const MAX_SECURITY_AUDIT_TAIL_BYTES = 64 * 1024
const DAILY_AUDIT_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/u
const SAFE_ACTION_RE = /^security\.[a-z0-9._-]{1,40}$/u
const SAFE_EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/u
const SAFE_ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T[0-9:.+-Z]{1,32}$/u

export function formatSecurityAuditMarkdownLine(
  securityAudit: DiagnosticsSecurityAuditSummary | undefined,
  zh: (zhText: string, enText: string) => string,
): string | undefined {
  if (securityAudit === undefined || securityAudit.eventCount <= 0) return undefined
  const actionBreakdown = Object.entries(securityAudit.byAction)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(', ')
  const latestSuffix = securityAudit.latestEventId !== undefined
    ? ` latest=${securityAudit.latestEventId}`
    : ''
  return `- ${zh('本地安全护栏记录', 'Local security audit')}: ${String(securityAudit.eventCount)} (${actionBreakdown})${latestSuffix}`
}

export function collectSecurityAuditLogs(
  clientHome: string,
  redactor: Redactor,
): {
  readonly summary: DiagnosticsSecurityAuditSummary
  readonly logs: Array<{ readonly name: string; readonly content: string }>
} {
  const auditDir = join(clientHome, SECURITY_AUDIT_DIRNAME)
  if (!existsSync(auditDir)) {
    return {
      summary: { fileCount: 0, eventCount: 0, byAction: {} },
      logs: [],
    }
  }

  let files: string[] = []
  try {
    files = readdirSync(auditDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && DAILY_AUDIT_FILE_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a))
      .slice(0, MAX_SECURITY_AUDIT_FILES)
  } catch (_dirErr) {
    // Unreadable audit directory degrades to empty summary.
    return {
      summary: { fileCount: 0, eventCount: 0, byAction: {} },
      logs: [],
    }
  }

  const byActionMap = new Map<string, number>()
  let eventCount = 0
  let latestEventId: string | undefined
  let latestAt: string | undefined
  const logs: Array<{ readonly name: string; readonly content: string }> = []

  for (const name of files) {
    const raw = readTailUtf8Safe(join(auditDir, name), MAX_SECURITY_AUDIT_TAIL_BYTES)
    const outLines: string[] = []
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.trim()
      if (line === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (_badJson) {
        // Non-JSON line is preserved only in redacted form.
        parsed = undefined
      }
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        eventCount += 1
        const rawAction = typeof rec['action'] === 'string' ? rec['action'].trim() : ''
        const action = SAFE_ACTION_RE.test(rawAction) ? rawAction : 'unknown'
        byActionMap.set(action, (byActionMap.get(action) ?? 0) + 1)

        const rawAt = typeof rec['at'] === 'string' ? rec['at'].trim() : ''
        const at = SAFE_ISO_TIME_RE.test(rawAt) ? rawAt : undefined
        const rawEventId = typeof rec['eventId'] === 'string' ? rec['eventId'].trim() : ''
        const eventId = rawEventId === ''
          ? undefined
          : (SAFE_EVENT_ID_RE.test(rawEventId) ? rawEventId : redactor.redactString(rawEventId, 64))

        if (at !== undefined && (latestAt === undefined || at > latestAt)) {
          latestAt = at
          latestEventId = eventId
        } else if (latestAt === undefined && latestEventId === undefined && eventId !== undefined) {
          latestEventId = eventId
        }
        outLines.push(JSON.stringify(redactor.redactRecord(rec, 4)))
      } else {
        outLines.push(redactor.redactString(line, 1_500))
      }
    }
    if (outLines.length > 0) {
      logs.push({ name, content: `${outLines.join('\n')}\n` })
    }
  }

  return {
    summary: {
      fileCount: files.length,
      eventCount,
      byAction: Object.fromEntries(byActionMap),
      ...(latestEventId !== undefined ? { latestEventId } : {}),
      ...(latestAt !== undefined ? { latestAt } : {}),
    },
    logs,
  }
}
