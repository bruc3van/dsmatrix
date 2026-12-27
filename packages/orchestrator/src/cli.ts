#!/usr/bin/env node
/**
 * Standalone entry point for `@dsmatrix/orchestrator`.
 * Mounts `/var/run/docker.sock` inside this isolated proxy only (never in `apps/server`).
 */

import { createDockerDriver } from './docker-driver.ts'
import { createOrchestratorServer } from './server.ts'
import type { ContainerRuntimeName, OrchestratorServerConfig } from './types.ts'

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
  const token = process.env['DSMATRIX_ORCHESTRATOR_TOKEN']?.trim() ?? ''
  if (Buffer.byteLength(token, 'utf8') < 32) {
    throw new Error('DSMATRIX_ORCHESTRATOR_TOKEN (>= 32 bytes) is required')
  }
  const runtimeRaw = (process.env['DSMATRIX_CONTAINER_RUNTIME']?.trim() || 'runc') as ContainerRuntimeName
  if (runtimeRaw !== 'runc' && runtimeRaw !== 'runsc') {
    throw new Error('DSMATRIX_CONTAINER_RUNTIME must be runc or runsc')
  }
  const allowedImages = (process.env['DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES'] ?? process.env['DSMATRIX_WEB_IMAGE'] ?? 'dsmatrix-web:latest')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const config: OrchestratorServerConfig = {
    host: process.env['DSMATRIX_ORCHESTRATOR_HOST']?.trim() || '0.0.0.0',
    port: envInt('DSMATRIX_ORCHESTRATOR_PORT', 8091, 1, 65535),
    token,
    allowedImages,
    containerRuntime: runtimeRaw,
    execNetwork: process.env['DSMATRIX_EXEC_NETWORK']?.trim() || 'dsmatrix-exec-net',
    bindHost: process.env['DSMATRIX_ORCHESTRATOR_BIND_HOST']?.trim() || '127.0.0.1',
    returnHost: process.env['DSMATRIX_ORCHESTRATOR_RETURN_HOST']?.trim() || 'host.docker.internal',
    maxActiveContainers: envInt('DSMATRIX_ORCHESTRATOR_MAX_ACTIVE', 50, 1, 1000),
    maxMemoryBytes: envInt('DSMATRIX_ORCHESTRATOR_MAX_MEMORY_MB', 8192, 256, 65536) * 1024 * 1024,
    maxCpus: envInt('DSMATRIX_ORCHESTRATOR_MAX_CPUS', 8, 1, 64),
    maxDiskQuotaBytes: envInt('DSMATRIX_ORCHESTRATOR_MAX_DISK_MB', 20480, 256, 512000) * 1024 * 1024,
    maxPidsLimit: envInt('DSMATRIX_ORCHESTRATOR_MAX_PIDS', 512, 64, 4096),
    readyTimeoutMs: envInt('DSMATRIX_ORCHESTRATOR_READY_TIMEOUT_MS', 30000, 1000, 120000),
  }

  const driver = createDockerDriver({
    socketPath: process.env['DOCKER_SOCKET_PATH']?.trim() || '/var/run/docker.sock',
    containerRuntime: config.containerRuntime,
    execNetwork: config.execNetwork,
    bindHost: config.bindHost,
    returnHost: config.returnHost,
    readyTimeoutMs: config.readyTimeoutMs,
  })
  const handle = createOrchestratorServer(config, driver)
  const addr = await handle.listen()
  console.log(`[orchestrator] listening on ${addr} (runtime=${config.containerRuntime}, network=${config.execNetwork}, images=${config.allowedImages.join(',')})`)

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
  console.error('[orchestrator]', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
