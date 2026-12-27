/**
 * User extended attributes (OIDC claims, CSV/admin metadata) and MCP proxy
 * identity header mapping & rendering helpers.
 * @module @dsmatrix/server/attributes
 */

import { HttpError } from './http.ts'

export const ATTRIBUTE_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
export const CLAIM_PATH_RE = /^[A-Za-z0-9_.:/@-]{1,120}$/
export const MCP_IDENTITY_HEADER_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/
export const MAX_USER_ATTRIBUTES = 32
export const MAX_ATTRIBUTE_VALUE_LEN = 256
export const MAX_IDENTITY_HEADERS = 20

// Control characters (0x00-0x1F, 0x7F) are forbidden in attributes and HTTP headers.
// eslint-disable-next-line no-control-regex
export const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/
// Non-ASCII characters cannot be placed directly into HTTP Headers in Node/Fetch.
const NON_ASCII_RE = /[^\x20-\x7E]/

export const FORBIDDEN_IDENTITY_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
  'cookie',
])

export interface McpIdentityHeader {
  header: string
  value: string
  required?: boolean
}

export interface IdentityHeaderContext {
  user: {
    id: string
    name: string
    email: string | null
    department_id: string | null
    attributes: Record<string, string>
    account_kind?: 'human' | 'service'
    owner_user_id?: string | null
  }
  departmentPath: string | null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Validate and normalize user attributes from API input. */
export function normalizeUserAttributes(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) {
    throw new HttpError(400, 'invalid_attributes', 'attributes must be a key-value object')
  }
  const out: Record<string, string> = {}
  let count = 0
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = rawKey.trim()
    if (!ATTRIBUTE_KEY_RE.test(key)) {
      throw new HttpError(400, 'invalid_attributes', 'Invalid attribute key: ' + key)
    }
    if (typeof rawVal !== 'string' && typeof rawVal !== 'number' && typeof rawVal !== 'boolean') {
      throw new HttpError(400, 'invalid_attributes', 'Attribute "' + key + '" must be a scalar value')
    }
    const val = String(rawVal).trim()
    if (val === '') continue
    if (val.length > MAX_ATTRIBUTE_VALUE_LEN || CONTROL_CHARS_RE.test(val)) {
      throw new HttpError(400, 'invalid_attributes', 'Invalid value for attribute "' + key + '"')
    }
    count += 1
    if (count > MAX_USER_ATTRIBUTES) {
      throw new HttpError(400, 'invalid_attributes', 'Too many user attributes (max ' + String(MAX_USER_ATTRIBUTES) + ')')
    }
    out[key] = val
  }
  return out
}

/** Safely parse stored JSON attributes from the database. */
export function parseStoredAttributes(raw: string | null | undefined): Record<string, string> {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return {}
  }
  if (!isPlainRecord(parsed)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (ATTRIBUTE_KEY_RE.test(key) && typeof value === 'string' && value !== '' && value.length <= MAX_ATTRIBUTE_VALUE_LEN && !CONTROL_CHARS_RE.test(value)) {
      out[key] = value
    }
  }
  return out
}

/** Parse OIDC claim mappings from either an object or `attr=claim` text lines. */
export function parseClaimMappings(raw: unknown): Record<string, string> {
  const entries: Array<[string, string]> = []
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return {}
    if (trimmed.startsWith('{')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed) as unknown
      } catch {
        throw new HttpError(400, 'invalid_oidc_claims', 'Invalid JSON in OIDC claim mappings')
      }
      return parseClaimMappings(parsed)
    }
    for (const part of trimmed.split(/[\r\n,]+/)) {
      const line = part.trim()
      if (line === '' || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq >= 0) {
        entries.push([line.slice(0, eq).trim(), line.slice(eq + 1).trim()])
      } else {
        entries.push([line, line])
      }
    }
  } else if (isPlainRecord(raw)) {
    for (const [key, val] of Object.entries(raw)) {
      if (typeof val !== 'string') {
        throw new HttpError(400, 'invalid_oidc_claims', 'Claim mapping for "' + key + '" must be a string')
      }
      entries.push([key.trim(), val.trim()])
    }
  } else {
    throw new HttpError(400, 'invalid_oidc_claims', 'claimMappings must be an object or mapping lines')
  }

  const out: Record<string, string> = {}
  for (const [key, claimPath] of entries) {
    if (!ATTRIBUTE_KEY_RE.test(key)) {
      throw new HttpError(400, 'invalid_oidc_claims', 'Invalid attribute name in mapping: ' + key)
    }
    if (!CLAIM_PATH_RE.test(claimPath)) {
      throw new HttpError(400, 'invalid_oidc_claims', 'Invalid OIDC claim path for "' + key + '": ' + claimPath)
    }
    out[key] = claimPath
    if (Object.keys(out).length > MAX_USER_ATTRIBUTES) {
      throw new HttpError(400, 'invalid_oidc_claims', 'Too many claim mappings (max ' + String(MAX_USER_ATTRIBUTES) + ')')
    }
  }
  return out
}

const TEMPLATE_TOKEN_RE = /\{\{\s*([^{}\s]+)\s*\}\}/g

export function isValidIdentityTemplateExpr(expr: string): boolean {
  if (
    expr === 'user.id'
    || expr === 'user.name'
    || expr === 'user.email'
    || expr === 'user.departmentId'
    || expr === 'user.department'
    || expr === 'user.account_kind'
    || expr === 'user.owner_id'
  ) {
    return true
  }
  if (expr.startsWith('user.attr.')) {
    return ATTRIBUTE_KEY_RE.test(expr.slice('user.attr.'.length))
  }
  return false
}

export function hasRequiredEmailIdentityHeader(headers: readonly McpIdentityHeader[] | undefined): boolean {
  if (headers === undefined || headers.length === 0) return false
  return headers.some(rule => rule.required === true && /\{\{\s*user\.email\s*\}\}/.test(rule.value))
}

/** Validate MCP proxy identity header forwarding rules. */
export function validateIdentityHeaders(raw: unknown): McpIdentityHeader[] {
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'invalid_identity_headers', 'identityHeaders must be an array')
  }
  if (raw.length > MAX_IDENTITY_HEADERS) {
    throw new HttpError(400, 'invalid_identity_headers', 'Too many identity headers (max ' + String(MAX_IDENTITY_HEADERS) + ')')
  }
  const seen = new Set<string>()
  const out: McpIdentityHeader[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      throw new HttpError(400, 'invalid_identity_headers', 'Each identity header rule must be an object')
    }
    const header = typeof item['header'] === 'string' ? item['header'].trim() : ''
    if (!MCP_IDENTITY_HEADER_RE.test(header)) {
      throw new HttpError(400, 'invalid_identity_headers', 'Invalid HTTP header name: ' + header)
    }
    const lower = header.toLowerCase()
    if (FORBIDDEN_IDENTITY_HEADERS.has(lower)) {
      throw new HttpError(400, 'invalid_identity_headers', 'Header "' + header + '" cannot be overridden')
    }
    if (seen.has(lower)) {
      throw new HttpError(400, 'invalid_identity_headers', 'Duplicate identity header: ' + header)
    }
    seen.add(lower)
    const value = typeof item['value'] === 'string' ? item['value'].trim() : ''
    if (value === '' || value.length > MAX_ATTRIBUTE_VALUE_LEN || CONTROL_CHARS_RE.test(value)) {
      throw new HttpError(400, 'invalid_identity_headers', 'Invalid value template for header "' + header + '"')
    }
    let hasBadBrace = false
    const stripped = value.replace(TEMPLATE_TOKEN_RE, (_match, expr: string) => {
      if (!isValidIdentityTemplateExpr(expr)) hasBadBrace = true
      return ''
    })
    if (hasBadBrace || stripped.includes('{{') || stripped.includes('}}')) {
      throw new HttpError(400, 'invalid_identity_headers', 'Invalid template expression in header "' + header + '"')
    }
    if (item['required'] !== undefined && typeof item['required'] !== 'boolean') {
      throw new HttpError(400, 'invalid_identity_headers', 'required must be a boolean for header "' + header + '"')
    }
    out.push({
      header,
      value,
      ...item['required'] === true && { required: true },
    })
  }
  return out
}

export function parseStoredIdentityHeaders(raw: string | null | undefined): McpIdentityHeader[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  try {
    return validateIdentityHeaders(JSON.parse(raw) as unknown)
  } catch {
    return []
  }
}

function resolveTemplateExpr(expr: string, context: IdentityHeaderContext): string | undefined {
  if (expr === 'user.id') return context.user.id || undefined
  if (expr === 'user.name') return context.user.name || undefined
  if (expr === 'user.email') return context.user.email ?? undefined
  if (expr === 'user.departmentId') return context.user.department_id ?? undefined
  if (expr === 'user.department') return context.departmentPath ?? undefined
  if (expr === 'user.account_kind') return context.user.account_kind ?? 'human'
  if (expr === 'user.owner_id') return context.user.owner_user_id ?? undefined
  if (expr.startsWith('user.attr.')) {
    const key = expr.slice('user.attr.'.length)
    const val = context.user.attributes[key]
    return val !== undefined && val !== '' ? val : undefined
  }
  return undefined
}

/** Render one header value template against the authenticated caller. */
export function renderIdentityHeaderValue(
  template: string,
  context: IdentityHeaderContext,
): { value?: string; missingKeys: string[] } {
  const missingKeys: string[] = []
  const rendered = template.replace(TEMPLATE_TOKEN_RE, (_match, expr: string) => {
    const resolved = resolveTemplateExpr(expr, context)
    if (resolved === undefined || resolved === '') {
      missingKeys.push(expr)
      return ''
    }
    return resolved
  })
  if (missingKeys.length > 0) return { missingKeys }
  if (CONTROL_CHARS_RE.test(rendered)) return { missingKeys: ['control_character'] }
  const safeValue = NON_ASCII_RE.test(rendered) ? encodeURIComponent(rendered) : rendered
  return { value: safeValue, missingKeys: [] }
}
