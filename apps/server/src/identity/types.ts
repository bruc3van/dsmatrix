/**
 * Identity sources (ADR-0008): every way people sign in, and the one upstream
 * directory people come from, behind two small interfaces. The rest of the
 * server only sees the normalised shapes below.
 * @module @dsmatrix/server/identity/types
 */

import { cancelResponseBody, readBoundedText } from '../http.ts'

/** Who the provider says signed in. */
export interface SignedInIdentity {
  /** The provider's name, also the `external_identities.provider` key. */
  provider: string
  /** The provider's immutable ID for the person; for a directory source, the same ID the directory uses. */
  subject: string
  name: string
  email?: string
  /** Whether the provider vouches that the person controls the e-mail. */
  emailVerified: boolean
  /**
   * People of a directory source come only from its directory: their sign-in
   * is matched by subject alone — never by e-mail, never provisioned.
   */
  directoryBound: boolean
  /** Extended attributes extracted at sign-in (e.g. `employee_id`). */
  attributes?: Record<string, string>
  /** Attribute keys exclusively managed by the sign-in claim mapping (cleared when absent). */
  managedAttributeKeys?: string[]
  /** Attribute key to match an unlinked existing member on first sign-in. */
  matchAttribute?: string
}

export interface AuthorizeInput {
  /** Echoed back by the provider; the server's sign-in flow ID. */
  state: string
  nonce: string
  /** PKCE S256 challenge; providers without PKCE ignore it. */
  challenge: string
  redirectUri: string
}

export interface CompleteInput {
  nonce: string
  verifier: string
  redirectUri: string
}

/** One way to sign in through an external provider. */
export interface SignInConnector {
  /** URL segment and provider key: `oidc`, `feishu`, `dingtalk`, `wecom`. */
  readonly id: string
  readonly label: { zh: string; en: string }
  /** Fingerprint of the exact provider configuration this connector uses. */
  readonly configFingerprint?: string
  authorizeUrl(input: AuthorizeInput): Promise<string>
  /** The provider's redirect came back with these query parameters. */
  complete(params: URLSearchParams, input: CompleteInput): Promise<SignedInIdentity>
  /** Non-destructive connectivity and credential probe. */
  test(): Promise<{ summary: string; summaries: { zh: string; en: string } }>
  /** Clear any in-memory discovery / JWKS / token caches on configuration reload. */
  clearCache?(): void
}

/** A department as the directory has it; IDs are the directory's own. */
export interface DirectoryDepartment {
  externalId: string
  name: string
  /** `null` for a top-level department. */
  parentExternalId: string | null
}

/** A person as the directory has it. Shaped like a SCIM User: externalId, active. */
export interface DirectoryUser {
  externalId: string
  name: string
  /** For display and notices; never used to identify the person. */
  email: string | null
  /** Still a member: not resigned, not frozen or disabled. */
  active: boolean
  /** Primary department; `null` when none or outside the app's visible range. */
  departmentExternalId: string | null
}

export interface DirectorySnapshot {
  departments: DirectoryDepartment[]
  users: DirectoryUser[]
}

/** Reads the whole directory the app can see. Read-only; the sync engine decides what changes. */
export interface DirectoryConnector {
  readonly source: string
  fetch(): Promise<DirectorySnapshot>
}

/** A provider answered with an error the person or IT can act on. */
export class IdentityError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

function errorSummary(body: unknown, text: string): string {
  if (typeof body !== 'object' || body === null) return text.slice(0, 300)
  const record = body as Record<string, unknown>
  const nested = typeof record.error === 'object' && record.error !== null ? record.error as Record<string, unknown> : undefined
  const field = (source: Record<string, unknown> | undefined, keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = source?.[key]
      if (typeof value === 'string' && value !== '') return value
      if (typeof value === 'number') return String(value)
    }
    return undefined
  }
  const code = field(record, ['code', 'errcode'])
  const message = field(record, ['error_description', 'msg', 'errmsg', 'message', 'error']) ?? field(nested, ['message', 'msg'])
  const logId = field(record, ['log_id', 'logId', 'request_id', 'requestid']) ?? field(nested, ['log_id', 'logId', 'request_id', 'requestid'])
  const summary = [code, message, logId !== undefined ? 'log_id: ' + logId : undefined].filter(Boolean).join(' ')
  return (summary === '' ? text : summary).slice(0, 300)
}

const DEFAULT_JSON_MAX_BYTES = 16 * 1024 * 1024
export const MAX_DIRECTORY_DEPARTMENTS = 50_000
export const MAX_DIRECTORY_USERS = 200_000

/** Run async work across items with a bounded worker pool, preserving input order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return []
  const out = new Array<R>(items.length)
  let cursor = 0
  const workers = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      out[idx] = await work(items[idx] as T, idx)
    }
  }))
  return out
}

/** A JSON call to a provider API, failing with the provider's own error text. */
export async function callJson<T>(fetchImpl: typeof fetch, url: string, init: RequestInit & { what: string; maxBytes?: number }): Promise<T> {
  const { maxBytes = DEFAULT_JSON_MAX_BYTES, what, ...requestInit } = init
  let response: Response
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetchImpl(url, { ...requestInit, redirect: requestInit.redirect ?? 'error', signal: AbortSignal.timeout(20_000) })
    } catch (error) {
      throw new IdentityError('idp_unreachable', what + ' is unreachable: ' + (error instanceof Error ? error.message : String(error)), 502)
    }
    if (response.status === 429 && attempt < 2) {
      await cancelResponseBody(response)
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)))
      continue
    }
    break
  }
  let text: string
  try {
    text = await readBoundedText(response, maxBytes, what)
  } catch (error) {
    throw new IdentityError('idp_error', what + ' response error: ' + (error instanceof Error ? error.message : String(error)), 502)
  }
  let body: unknown
  try { body = JSON.parse(text) } catch { throw new IdentityError('idp_error', what + ' answered HTTP ' + String(response.status) + ' with no JSON', 502) }
  if (!response.ok) throw new IdentityError('idp_error', what + ' answered HTTP ' + String(response.status) + ': ' + errorSummary(body, text), 502)
  return body as T
}

/** An application access token kept until shortly before it expires. */
export function cachedToken(issue: () => Promise<{ token: string; expiresInSeconds: number }>): () => Promise<string> {
  let current: { token: string; until: number } | undefined
  let pending: Promise<string> | undefined
  return async () => {
    if (current !== undefined && current.until > Date.now()) return current.token
    pending ??= issue().then(({ token, expiresInSeconds }) => {
      current = { token, until: Date.now() + Math.max(60, expiresInSeconds - 120) * 1000 }
      return token
    }).finally(() => { pending = undefined })
    return pending
  }
}
