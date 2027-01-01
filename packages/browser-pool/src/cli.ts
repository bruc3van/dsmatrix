#!/usr/bin/env node
import { createBrowserPoolManager } from './pool.ts'
import { createBrowserPoolServer } from './server.ts'

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim()
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}`)
  }
  return n
}

async function main(): Promise<void> {
  const token = process.env['DSMATRIX_BROWSER_POOL_TOKEN']?.trim() ?? ''
  delete process.env['DSMATRIX_BROWSER_POOL_TOKEN']
  if (Buffer.byteLength(token, 'utf8') < 32) {
    throw new Error('DSMATRIX_BROWSER_POOL_TOKEN (>= 32 bytes) is required')
  }
  const host = process.env['DSMATRIX_BROWSER_POOL_HOST']?.trim() || '0.0.0.0'
  const port = envInt('DSMATRIX_BROWSER_POOL_PORT', 8092, 1, 65535)
  const maxSessions = envInt('DSMATRIX_BROWSER_POOL_MAX_SESSIONS', 10, 1, 500)
  const sessionTtlMs = envInt('DSMATRIX_BROWSER_POOL_SESSION_TTL_MS', 600_000, 10_000, 1_800_000)
  const idleTimeoutMs = envInt('DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS', 180_000, 5_000, 600_000)
  const executablePath = process.env['DSMATRIX_BROWSER_POOL_CHROMIUM_PATH']?.trim() || undefined

  const manager = await createBrowserPoolManager({
    maxSessions,
    sessionTtlMs,
    idleTimeoutMs,
    ...(executablePath !== undefined ? { executablePath } : {}),
  })
  const handle = createBrowserPoolServer({ host, port, token }, manager)
  const addr = await handle.listen()
  console.log(`[browser-pool] listening on ${addr} (maxSessions=${String(maxSessions)}, ttlMs=${String(sessionTtlMs)}, idleMs=${String(idleTimeoutMs)})`)

  let closing = false
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (closing) return
      closing = true
      void handle.close().finally(() => process.exit(0))
    })
  }
}

main().catch((err: unknown) => {
  console.error('[browser-pool]', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
