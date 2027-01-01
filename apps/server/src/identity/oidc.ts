/**
 * Any standard OpenID Connect provider (Entra ID, Okta, Keycloak, Authing…):
 * discovery, PKCE, an ID token verified against the provider's keys, optional
 * `userinfo_endpoint` fetch, and configurable claim mapping into user attributes.
 *
 * An e-mail identifies someone only when the provider marks it verified, or
 * when the deployment says the provider can be trusted with it.
 * @module @dsmatrix/server/identity/oidc
 */

import net from 'node:net'
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose'
import { isBlockedIpAddress } from '@dsmatrix/im-adapters'
import { ATTRIBUTE_KEY_RE, CONTROL_CHARS_RE, MAX_ATTRIBUTE_VALUE_LEN, MAX_USER_ATTRIBUTES } from '../attributes.ts'
import type { OidcConfig } from '../config.ts'
import { cancelResponseBody, readBoundedText } from '../http.ts'
import { isHostInPrivateAllowlist, safeOutboundFetch } from '../outbound-guard.ts'
import { callJson, IdentityError, type SignInConnector } from './types.ts'

const MAX_OIDC_RESPONSE_BYTES = 2 * 1024 * 1024

interface Metadata {
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  issuer: string
  userinfo_endpoint?: string
}

const RESERVED_OIDC_CLAIMS = new Set([
  'iss', 'sub', 'aud', 'exp', 'iat', 'nbf', 'auth_time', 'nonce', 'jti',
  'at_hash', 'c_hash', 's_hash', 'acr', 'amr', 'azp', 'sid',
  'email', 'email_verified', 'name', 'phone_number_verified', 'updated_at',
  '_claim_names', '_claim_sources', 'ver', 'tid', 'rh', 'uti', 'aio',
])

const BLOCKED_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

function readClaimPath(source: Record<string, unknown>, path: string): unknown {
  if (Object.hasOwn(source, path)) return source[path]
  let current: unknown = source
  for (const segment of path.split('.')) {
    if (segment === '' || BLOCKED_PATH_SEGMENTS.has(segment)) return undefined
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined
    const record = current as Record<string, unknown>
    if (!Object.hasOwn(record, segment)) return undefined
    current = record[segment]
  }
  return current
}

function scalarClaim(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '' || trimmed.length > MAX_ATTRIBUTE_VALUE_LEN || CONTROL_CHARS_RE.test(trimmed)) return undefined
    return trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return undefined
}

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  return net.isIP(host) !== 0 && isBlockedIpAddress(host)
}

function validateEndpointUrl(
  raw: unknown,
  key: string,
  allowPrivateEndpoints = false,
  allowedPrivateHosts?: readonly string[],
): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new IdentityError('idp_error', 'OIDC discovery returned invalid URL for ' + key, 502)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new IdentityError('idp_error', 'OIDC discovery returned invalid URL for ' + key, 502)
  }
  const cleanHost = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  const loopback = cleanHost === 'localhost' || cleanHost === '127.0.0.1' || cleanHost === '::1'
  const hostAllowlisted = isHostInPrivateAllowlist(parsed, allowedPrivateHosts)
  if (parsed.username !== '' || parsed.password !== '') {
    throw new IdentityError('idp_error', 'OIDC discovery endpoint must not embed credentials: ' + key, 502)
  }
  if (parsed.protocol !== 'https:' && !((allowPrivateEndpoints && loopback || hostAllowlisted) && parsed.protocol === 'http:')) {
    throw new IdentityError('idp_error', 'OIDC discovery endpoint must use HTTPS: ' + key, 502)
  }
  if (!allowPrivateEndpoints && !hostAllowlisted && isPrivateOrLoopbackHost(cleanHost)) {
    throw new IdentityError('idp_error', 'OIDC discovery endpoint must not point to a private or loopback address: ' + key, 502)
  }
  return raw
}

function validateMetadata(
  found: Metadata,
  configuredIssuer: string,
  allowPrivateEndpoints = false,
  allowedPrivateHosts?: readonly string[],
): Metadata {
  for (const key of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    if (typeof found[key] !== 'string' || found[key].trim() === '') {
      throw new IdentityError('idp_error', 'OIDC discovery missing required field: ' + key, 502)
    }
  }
  if (found.issuer.replace(/\/+$/, '') !== configuredIssuer.replace(/\/+$/, '')) {
    throw new IdentityError('idp_error', 'OIDC discovery issuer does not match configured issuer', 502)
  }
  validateEndpointUrl(found.authorization_endpoint, 'authorization_endpoint', allowPrivateEndpoints, allowedPrivateHosts)
  validateEndpointUrl(found.token_endpoint, 'token_endpoint', allowPrivateEndpoints, allowedPrivateHosts)
  validateEndpointUrl(found.jwks_uri, 'jwks_uri', allowPrivateEndpoints, allowedPrivateHosts)
  if (found.userinfo_endpoint !== undefined && found.userinfo_endpoint !== null && found.userinfo_endpoint !== '') {
    validateEndpointUrl(found.userinfo_endpoint, 'userinfo_endpoint', allowPrivateEndpoints, allowedPrivateHosts)
  }
  return found
}

export function createOidc(
  config: OidcConfig,
  fetchImpl: typeof fetch = fetch,
  options?: { allowPrivateEndpoints?: boolean; allowedPrivateHosts?: readonly string[] },
): SignInConnector {
  let metadata: Promise<Metadata> | undefined
  let cachedJwks: { at: number; set: ReturnType<typeof createLocalJWKSet> } | undefined
  const allowPrivate = options?.allowPrivateEndpoints === true
  const allowedPrivateHosts = options?.allowedPrivateHosts
  const JWKS_CACHE_TTL_MS = 5 * 60_000
  const JWKS_MIN_REFETCH_MS = 30_000

  const guardedFetch: typeof fetch = (input, init) => {
    const rawUrl = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
    let allowHttp = allowPrivate
    if (!allowHttp && allowedPrivateHosts !== undefined && allowedPrivateHosts.length > 0) {
      try {
        allowHttp = isHostInPrivateAllowlist(new URL(rawUrl), allowedPrivateHosts)
      } catch (_badUrl) {
        // Defer invalid URL handling to safeOutboundFetch.
      }
    }
    return safeOutboundFetch(
      rawUrl,
      { ...init, redirect: 'error' },
      {
        allowedProtocols: allowHttp ? ['https:', 'http:'] : ['https:'],
        allowPrivateEndpoints: allowPrivate,
        ...(allowedPrivateHosts !== undefined ? { allowedPrivateHosts } : {}),
      },
      fetchImpl,
    )
  }

  async function loadJwks(jwksUri: string, forceRefresh = false): Promise<ReturnType<typeof createLocalJWKSet>> {
    const now = Date.now()
    if (!forceRefresh && cachedJwks !== undefined && now - cachedJwks.at < JWKS_CACHE_TTL_MS) {
      return cachedJwks.set
    }
    if (forceRefresh && cachedJwks !== undefined && now - cachedJwks.at < JWKS_MIN_REFETCH_MS) {
      return cachedJwks.set
    }
    const jwksBody = await callJson<JSONWebKeySet>(guardedFetch, jwksUri, { what: 'OIDC JWKS', redirect: 'error' })
    if (!Array.isArray(jwksBody.keys)) {
      throw new IdentityError('idp_error', 'OIDC JWKS did not return a keys array', 502)
    }
    const local = createLocalJWKSet(jwksBody)
    cachedJwks = { at: now, set: local }
    return local
  }

  function discover(): Promise<Metadata> {
    if (metadata === undefined) {
      metadata = (async () => {
        validateEndpointUrl(config.issuer, 'issuer', allowPrivate)
        const found = await callJson<Metadata>(guardedFetch, config.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration', { what: 'OIDC discovery', redirect: 'error' })
        return validateMetadata(found, config.issuer, allowPrivate, allowedPrivateHosts)
      })().catch((error: unknown) => { metadata = undefined; throw error })
    }
    return metadata
  }

  return {
    id: 'oidc',
    label: { zh: config.label, en: config.label },
    clearCache() {
      metadata = undefined
      cachedJwks = undefined
    },
    async authorizeUrl(input) {
      const url = new URL((await discover()).authorization_endpoint)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', config.clientId)
      url.searchParams.set('redirect_uri', input.redirectUri)
      url.searchParams.set('scope', config.scopes)
      url.searchParams.set('state', input.state)
      url.searchParams.set('nonce', input.nonce)
      url.searchParams.set('code_challenge', input.challenge)
      url.searchParams.set('code_challenge_method', 'S256')
      return url.href
    },
    async complete(params, input) {
      if (params.get('error') !== null) throw new IdentityError('idp_refused', 'The identity provider refused the sign-in: ' + (params.get('error_description') ?? params.get('error') ?? ''))
      const found = await discover()
      const body = new URLSearchParams({
        grant_type: 'authorization_code', code: params.get('code') ?? '', redirect_uri: input.redirectUri,
        client_id: config.clientId, code_verifier: input.verifier,
        ...config.clientSecret !== undefined && { client_secret: config.clientSecret },
      })
      let response: Response
      try {
        response = await guardedFetch(found.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, redirect: 'error', signal: AbortSignal.timeout(15_000) })
      } catch (error) {
        throw new IdentityError('idp_unreachable', 'The identity provider is unreachable: ' + (error instanceof Error ? error.message : String(error)), 502)
      }
      if (!response.ok) {
        await cancelResponseBody(response)
        throw new IdentityError('idp_token', 'The identity provider did not issue a token (HTTP ' + String(response.status) + ')', 502)
      }
      let tokenText: string
      try {
        tokenText = await readBoundedText(response, MAX_OIDC_RESPONSE_BYTES, 'OIDC token')
      } catch (error) {
        throw new IdentityError('idp_token', 'The identity provider returned an unreadable token response: ' + (error instanceof Error ? error.message : String(error)), 502)
      }
      let tokens: { id_token?: string; access_token?: string }
      try {
        const parsed: unknown = JSON.parse(tokenText)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('token payload is not an object')
        }
        tokens = parsed as { id_token?: string; access_token?: string }
      } catch (error) {
        throw new IdentityError('idp_token', 'The identity provider returned invalid JSON in the token response: ' + (error instanceof Error ? error.message : String(error)), 502)
      }
      if (typeof tokens.id_token !== 'string') throw new IdentityError('idp_token', 'The identity provider returned no ID token', 502)
      let payload: Record<string, unknown>
      try {
        const jwksSet = await loadJwks(found.jwks_uri)
        try {
          const verified = await jwtVerify(tokens.id_token, jwksSet, { issuer: found.issuer, audience: config.clientId })
          payload = verified.payload as Record<string, unknown>
        } catch (verifyErr) {
          const refreshed = await loadJwks(found.jwks_uri, true)
          if (refreshed === jwksSet) throw verifyErr
          const verified = await jwtVerify(tokens.id_token, refreshed, { issuer: found.issuer, audience: config.clientId })
          payload = verified.payload as Record<string, unknown>
        }
      } catch (error) {
        throw new IdentityError('idp_token', 'The identity provider returned an invalid ID token: ' + (error instanceof Error ? error.message : String(error)), 502)
      }
      if (payload['nonce'] !== input.nonce) throw new IdentityError('idp_nonce', 'The sign-in answer does not belong to this sign-in')
      const subject = typeof payload['sub'] === 'string' ? payload['sub'].trim() : ''
      if (subject === '') throw new IdentityError('idp_token', 'The identity provider returned no subject', 502)

      let userInfoClaims: Record<string, unknown> = {}
      if (config.fetchUserInfo !== false && typeof found.userinfo_endpoint === 'string' && typeof tokens.access_token === 'string' && tokens.access_token !== '') {
        try {
          const uiRes = await guardedFetch(found.userinfo_endpoint, {
            headers: { authorization: 'Bearer ' + tokens.access_token, accept: 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          })
          if (uiRes.ok) {
            const parsed = JSON.parse(await readBoundedText(uiRes, MAX_OIDC_RESPONSE_BYTES, 'OIDC userinfo')) as unknown
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const candidate = parsed as Record<string, unknown>
              // OIDC Core §5.3.4: sub returned by UserInfo MUST match the ID Token's sub.
              if (typeof candidate['sub'] === 'string' && candidate['sub'] === subject) {
                userInfoClaims = candidate
              } else {
                console.warn('[oidc] ignoring userinfo response whose sub does not match id_token sub')
              }
            }
          } else {
            await cancelResponseBody(uiRes)
          }
        } catch (error) {
          console.warn('[oidc] userinfo fetch failed, continuing with id_token claims:', error instanceof Error ? error.message : String(error))
        }
      }

      // ID token claims remain authoritative when both tokens carry the same key.
      const claims: Record<string, unknown> = { ...userInfoClaims, ...payload }
      const emailClaim = config.emailClaim?.trim() || 'email'
      const readEmail = (raw: unknown): string | undefined => {
        const val = scalarClaim(raw)
        return val !== undefined && val.includes('@') ? val : undefined
      }
      let email: string | undefined
      let emailVerified: boolean
      if (emailClaim === 'email') {
        const idEmail = readEmail(payload['email'])
        const uiEmail = readEmail(userInfoClaims['email'])
        const idVerified = payload['email_verified'] === true || payload['email_verified'] === 'true'
        const uiVerified = userInfoClaims['email_verified'] === true || userInfoClaims['email_verified'] === 'true'
        if (idEmail !== undefined) {
          email = idEmail
          emailVerified = idVerified || (uiEmail !== undefined && uiEmail.toLowerCase() === idEmail.toLowerCase() && uiVerified) || config.trustEmail
        } else if (uiEmail !== undefined) {
          email = uiEmail
          emailVerified = uiVerified || config.trustEmail
        } else {
          email = undefined
          emailVerified = config.trustEmail
        }
      } else {
        email = readEmail(readClaimPath(claims, emailClaim))
        emailVerified = config.trustEmail
      }
      const nameClaim = config.nameClaim?.trim() || 'name'
      const name = scalarClaim(readClaimPath(claims, nameClaim))
        ?? scalarClaim(claims['name'])
        ?? scalarClaim(claims['preferred_username'])
        ?? email
        ?? subject

      const attributes: Record<string, string> = {}
      const mappings = config.claimMappings ?? {}
      const managedAttributeKeys = Object.keys(mappings)
      for (const [attrKey, claimPath] of Object.entries(mappings)) {
        if (Object.keys(attributes).length >= MAX_USER_ATTRIBUTES) break
        const scalar = scalarClaim(readClaimPath(claims, claimPath))
        if (scalar !== undefined) attributes[attrKey] = scalar
      }
      if (config.matchAttribute !== undefined && !Object.hasOwn(attributes, config.matchAttribute) && Object.keys(attributes).length < MAX_USER_ATTRIBUTES) {
        const matchScalar = scalarClaim(readClaimPath(claims, config.matchAttribute))
        if (matchScalar !== undefined) attributes[config.matchAttribute] = matchScalar
      }
      if (config.captureExtraClaims === true) {
        for (const [key, value] of Object.entries(claims)) {
          if (Object.keys(attributes).length >= MAX_USER_ATTRIBUTES) break
          if (Object.hasOwn(attributes, key) || RESERVED_OIDC_CLAIMS.has(key) || !ATTRIBUTE_KEY_RE.test(key)) continue
          const scalar = scalarClaim(value)
          if (scalar !== undefined) attributes[key] = scalar
        }
      }

      return {
        provider: 'oidc',
        subject,
        name,
        ...email !== undefined && { email },
        emailVerified,
        directoryBound: false,
        ...Object.keys(attributes).length > 0 && { attributes },
        ...managedAttributeKeys.length > 0 && { managedAttributeKeys },
        ...config.matchAttribute !== undefined && { matchAttribute: config.matchAttribute },
      }
    },
    async test() {
      metadata = undefined
      cachedJwks = undefined
      const found = await discover()
      const jwksBody = await callJson<{ keys?: unknown }>(guardedFetch, found.jwks_uri, { what: 'OIDC JWKS', redirect: 'error' })
      if (!Array.isArray(jwksBody.keys)) {
        throw new IdentityError('idp_error', 'OIDC JWKS did not return a keys array', 502)
      }
      const keyCount = String(jwksBody.keys.length)
      const summaries = {
        zh: 'OIDC Discovery 与 JWKS 连通性验证通过（' + keyCount + ' 个密钥）；尚未验证 Client Secret、Redirect URI 或完整登录流程',
        en: 'OIDC Discovery and JWKS connectivity verified (' + keyCount + ' keys); client secret, redirect URI, and full sign-in flow have not been verified yet',
      }
      return { summary: summaries.zh, summaries }
    },
  }
}
