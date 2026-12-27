/**
 * Model gateway adapters: issue each device of a person its own virtual key,
 * and revoke it when the device is revoked or the person leaves. The real provider keys never leave the gateway; the
 * gateway enforces budgets, model allow-lists and content rules — the hard
 * limits the desktop client cannot provide.
 *
 * LiteLLM is supported first (`/key/generate`, `/key/delete`). An adapter
 * only needs `issue` and `revoke`, so others (new-api, Higress, a built-in
 * gateway) slot in later.
 * @module @dsmatrix/server/gateway
 */

import type { GatewayConfig } from './config.ts'
import { randomToken, sha256 } from './crypto.ts'
import type { Db } from './db.ts'
import { cancelResponseBody, readBoundedText } from './http.ts'

const MAX_LITELLM_RESPONSE_BYTES = 1024 * 1024

export interface IssuedKey { key: string; expiresAt?: number }

export interface IssueKeyTarget {
  deviceId?: string | null
  runId?: string | null
  allowedModels?: readonly string[] | null
  allowedMcpIds?: readonly string[] | null
}

export interface GatewayAdapter {
  readonly kind: string
  issue(person: { id: string; email?: string | null; name: string }, models: string[], target: string | IssueKeyTarget): Promise<IssuedKey>
  revoke(key: string): Promise<void>
}

function normalizeTarget(target: string | IssueKeyTarget): IssueKeyTarget {
  return typeof target === 'string' ? { deviceId: target } : target
}

function litellm(config: GatewayConfig, fetchImpl: typeof fetch): GatewayAdapter {
  const headers = { authorization: 'Bearer ' + (config.masterKey ?? ''), 'content-type': 'application/json' }
  return {
    kind: 'litellm',
    async issue(person, models, rawTarget) {
      const target = normalizeTarget(rawTarget)
      const aliasSuffix = target.runId !== undefined && target.runId !== null
        ? 'run-' + target.runId + '-' + randomToken(4)
        : String(Date.now()) + '-' + randomToken(4)
      const response = await fetchImpl(config.url + '/key/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          user_id: person.id,
          key_alias: 'dsmatrix-' + person.id + '-' + aliasSuffix,
          duration: config.duration,
          ...models.length > 0 && { models },
          ...config.maxBudget !== undefined && { max_budget: config.maxBudget },
          metadata: {
            issued_by: 'dsmatrix-server',
            email: person.email ?? undefined,
            name: person.name,
            ...(target.deviceId !== undefined && target.deviceId !== null ? { device: target.deviceId } : {}),
            ...(target.runId !== undefined && target.runId !== null ? { run_id: target.runId } : {}),
          },
        }),
        signal: AbortSignal.timeout(20_000),
      })
      if (!response.ok) {
        await cancelResponseBody(response)
        throw new Error('LiteLLM /key/generate answered HTTP ' + String(response.status))
      }
      const raw = await readBoundedText(response, MAX_LITELLM_RESPONSE_BYTES, 'LiteLLM /key/generate')
      const body = JSON.parse(raw) as { key?: unknown; expires?: unknown }
      if (typeof body.key !== 'string') throw new Error('LiteLLM returned no key')
      const expiresAt = typeof body.expires === 'string' ? Date.parse(body.expires) : Number.NaN
      return { key: body.key, ...Number.isFinite(expiresAt) && { expiresAt } }
    },
    async revoke(key) {
      const response = await fetchImpl(config.url + '/key/delete', {
        method: 'POST', headers, body: JSON.stringify({ keys: [key] }), signal: AbortSignal.timeout(20_000),
      })
      await cancelResponseBody(response)
      if (!response.ok && response.status !== 404) throw new Error('LiteLLM /key/delete answered HTTP ' + String(response.status))
    },
  }
}

/** The built-in gateway: keys live here (as hashes); `proxy.ts` serves the traffic. */
function direct(db: Db, tenantId: string): GatewayAdapter {
  return {
    kind: 'direct',
    async issue(person, _models, rawTarget) {
      const target = normalizeTarget(rawTarget)
      const key = 'sk-dsmatrix-' + randomToken(32)
      const allowedModelsJson = target.allowedModels !== undefined && target.allowedModels !== null
        ? JSON.stringify(target.allowedModels)
        : null
      const allowedMcpIdsJson = target.allowedMcpIds !== undefined && target.allowedMcpIds !== null
        ? JSON.stringify(target.allowedMcpIds)
        : null
      await db.run(
        'INSERT INTO proxy_keys (key_hash, tenant_id, user_id, device_id, run_id, allowed_models_json, allowed_mcp_ids_json, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [
          sha256(key),
          tenantId,
          person.id,
          target.deviceId ?? null,
          target.runId ?? null,
          allowedModelsJson,
          allowedMcpIdsJson,
          Date.now(),
        ],
      )
      return { key }
    },
    async revoke(key) {
      await db.run('DELETE FROM proxy_keys WHERE key_hash = $1 AND tenant_id = $2', [sha256(key), tenantId])
    },
  }
}

export function createGateway(config: GatewayConfig, fetchImpl: typeof fetch = fetch, db?: Db, tenantId?: string): GatewayAdapter | undefined {
  if (config.kind === 'litellm') return litellm(config, fetchImpl)
  if (config.kind === 'direct' && db !== undefined && tenantId !== undefined) return direct(db, tenantId)
  return undefined
}
