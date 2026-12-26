import { detectSecretFindings, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, MAX_SKILL_TOTAL_CHARS, SKILL_ID_RE, SKILL_PATH_RE } from '@dsmatrix/protocol'

export interface ValidatedSkillSubmission {
  readonly skillId: string
  readonly title: string
  readonly description?: string
  readonly files: Record<string, string>
  readonly note?: string
}

const MAX_SKILL_TOTAL_BYTES = MAX_SKILL_TOTAL_CHARS

function isSafeRelativeFilePath(name: string): boolean {
  if (!SKILL_PATH_RE.test(name)) return false
  if (name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/u.test(name)) return false
  if (name.includes('\0') || name.includes('\\')) return false
  const parts = name.split('/')
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

export function validateSkillSubmissionPayload(
  payload: unknown,
): { readonly ok: true; readonly value: ValidatedSkillSubmission } | { readonly ok: false; readonly error: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Invalid skill submission' }
  }
  const p = payload as {
    skillId?: unknown
    title?: unknown
    description?: unknown
    files?: unknown
    note?: unknown
  }
  if (typeof p.skillId !== 'string' || !SKILL_ID_RE.test(p.skillId.trim())) {
    return { ok: false, error: 'Invalid skillId' }
  }
  if (typeof p.title !== 'string' || p.title.trim() === '' || p.title.length > 160) {
    return { ok: false, error: 'Invalid skill title' }
  }
  if (p.description !== undefined && (typeof p.description !== 'string' || p.description.length > 2000)) {
    return { ok: false, error: 'Invalid skill description' }
  }
  if (p.note !== undefined && (typeof p.note !== 'string' || p.note.length > 2000)) {
    return { ok: false, error: 'Invalid skill note' }
  }
  if (!p.files || typeof p.files !== 'object' || Array.isArray(p.files)) {
    return { ok: false, error: 'Invalid skill files' }
  }
  const entries = Object.entries(p.files as Record<string, unknown>)
  if (entries.length === 0 || entries.length > MAX_SKILL_FILES) {
    return { ok: false, error: `Skill must contain between 1 and ${String(MAX_SKILL_FILES)} files` }
  }
  const files: Record<string, string> = {}
  let totalChars = 0
  for (const [key, val] of entries) {
    if (!isSafeRelativeFilePath(key) || typeof val !== 'string') {
      return { ok: false, error: `Invalid skill file entry: ${key}` }
    }
    if (val.includes('\0')) {
      return { ok: false, error: `Binary file is not allowed: ${key}` }
    }
    if (Buffer.byteLength(val, 'utf8') > MAX_SKILL_FILE_BYTES) {
      return { ok: false, error: `Skill file exceeds 512 KB limit: ${key}` }
    }
    totalChars += val.length
    if (totalChars > MAX_SKILL_TOTAL_BYTES) {
      return { ok: false, error: 'Skill submission exceeds 2 MB limit' }
    }
    files[key] = val
  }
  if (!Object.hasOwn(files, 'SKILL.md')) {
    return { ok: false, error: 'Skill submission must include SKILL.md' }
  }
  const secretFindings = detectSecretFindings(files)
  if (secretFindings.length > 0) {
    const summary = secretFindings.slice(0, 5).map(item => `${item.path} (${item.reason})`).join(', ')
    return { ok: false, error: `Sensitive file or credential detected: ${summary}` }
  }
  return {
    ok: true,
    value: {
      skillId: p.skillId.trim(),
      title: p.title.trim(),
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
      files,
      ...(typeof p.note === 'string' ? { note: p.note } : {}),
    },
  }
}

function normalizeModalRouteUrl(rawUrl: string): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    parsed.search = ''
    parsed.hash = ''
    if (parsed.protocol === 'file:') {
      if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') {
        return undefined
      }
      // Windows file URLs may differ in drive-letter casing (`file:///C:/...` vs `file:///c:/...`)
      // or percent-encoding between Node `pathToFileURL` and Chromium frame URLs.
      const decodedPath = decodeURIComponent(parsed.pathname).replace(/\\/gu, '/')
      if (/^\/[A-Za-z]:\//u.test(decodedPath)) {
        return `file://${decodedPath.toLowerCase()}`
      }
      return `file://${decodedPath}`
    }
    return parsed.href
  } catch {
    return undefined
  }
}

export function isAllowedModalNavigationUrl(targetUrl: string, allowedUrlPrefix: string): boolean {
  const normalizedTarget = normalizeModalRouteUrl(targetUrl)
  const normalizedAllowed = normalizeModalRouteUrl(allowedUrlPrefix)
  return normalizedTarget !== undefined && normalizedTarget === normalizedAllowed
}

export function isAllowedModalSender(options: {
  readonly sender: unknown
  readonly senderFrame: { readonly url?: string } | null | undefined
  readonly expectedWebContents: unknown
  readonly expectedMainFrame: unknown
  readonly allowedUrlPrefix: string
}): boolean {
  if (options.sender !== options.expectedWebContents) return false
  if (options.senderFrame !== options.expectedMainFrame) return false
  return isAllowedModalNavigationUrl(options.senderFrame?.url ?? '', options.allowedUrlPrefix)
}
