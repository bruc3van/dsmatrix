const MAX_FAILURE_PATH_CHARS = 4096

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isOptionalPosition(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}

function isValidIssue(value: unknown): boolean {
  if (!isPlainRecord(value)) return false
  switch (value['kind']) {
    case 'syntax':
      return isOptionalPosition(value['line']) && isOptionalPosition(value['column'])
    case 'version':
    case 'content':
      return true
    case 'entry':
      return (value['section'] === 'refs' || value['section'] === 'records')
        && isOptionalPosition(value['line'])
        && isOptionalPosition(value['column'])
    default:
      return false
  }
}

function matchesCredentialsDocumentInvalid(value: Error): boolean {
  if (value.name !== 'CredentialsDocumentError') return false
  if (!('code' in value) || value.code !== 'CREDENTIALS_DOCUMENT_INVALID') return false
  const path = 'path' in value ? value.path : undefined
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_FAILURE_PATH_CHARS) return false
  const issue = 'issue' in value ? value.issue : undefined
  return isValidIssue(issue)
}

// Mirror upstream `credentialsDocumentFailureOf` without statically importing `@deepseek-ai/*`,
// so Pro can hand malformed credentials-document startup failures back to DesktopFatalRecovery.
export function isCredentialsDocumentInvalidError(error: unknown): boolean {
  const seen = new Set<unknown>()
  function visit(value: unknown): boolean {
    if (!(value instanceof Error) || seen.has(value)) return false
    seen.add(value)
    if (matchesCredentialsDocumentInvalid(value)) return true
    if (visit(value.cause)) return true
    if (value instanceof AggregateError) {
      for (const item of value.errors) {
        if (visit(item)) return true
      }
    }
    return false
  }
  return visit(error)
}
