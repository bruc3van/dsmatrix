#!/usr/bin/env node
/**
 * Standalone entry point for the isolated DSMatrix IM gateway sidecar.
 */

import { createImGatewayServer } from './server.ts'

const host = process.env['DSMATRIX_IM_GATEWAY_HOST']?.trim() || '0.0.0.0'
const port = Number(process.env['DSMATRIX_IM_GATEWAY_PORT'] ?? '8093')
const token = process.env['DSMATRIX_IM_GATEWAY_TOKEN']?.trim() ?? ''
delete process.env['DSMATRIX_IM_GATEWAY_TOKEN']
const instanceId = process.env['DSMATRIX_IM_GATEWAY_INSTANCE_ID']?.trim() || undefined
const poolTag = process.env['DSMATRIX_IM_GATEWAY_POOL_TAG']?.trim() || 'default'
const maxAccounts = Math.max(1, Number(process.env['DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS'] ?? '100') || 100)
const serverCallbackUrl = process.env['DSMATRIX_IM_SERVER_CALLBACK_URL']?.trim()
  || process.env['DSMATRIX_SERVER_INTERNAL_URL']?.trim()
  || 'http://server:8080'

if (token === '' || Buffer.byteLength(token, 'utf8') < 32) {
  console.error('[im-gateway] DSMATRIX_IM_GATEWAY_TOKEN is required and must be at least 32 bytes')
  process.exit(1)
}

const handle = await createImGatewayServer({
  host,
  port: Number.isFinite(port) && port > 0 ? port : 8093,
  token,
  ...(instanceId !== undefined ? { instanceId } : {}),
  poolTag,
  maxAccounts,
  serverCallbackUrl,
})

console.log(`[im-gateway] listening on ${handle.url} (instanceId=${handle.instanceId}, poolTag=${poolTag})`)

const shutdown = async (): Promise<void> => {
  await handle.close()
  process.exit(0)
}
process.once('SIGTERM', () => { void shutdown() })
process.once('SIGINT', () => { void shutdown() })
