#!/usr/bin/env node
/**
 * CLI entry point for `dsmatrix-runner`:
 *   dsmatrix-runner register --server <url> --token <dsmrt_...> --name <name> [--labels a,b] [--max-concurrency 1] [--state <path>]
 *   dsmatrix-runner run [--state <path>] [--run-root <dir>] [--cache-dir <dir>] [--once] [--poll-interval-ms 3000]
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { BuiltinPluginEntries } from '@dsmatrix/runtime-reconciler'
import { registerRunnerNode, runRunnerDaemon } from './daemon.ts'
import { resolveMasterKey } from './seal.ts'

function parseArgs(argv: readonly string[]): { command: string; flags: Map<string, string | true> } {
  const command = argv[0] ?? ''
  const flags = new Map<string, string | true>()
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    if (!arg.startsWith('--')) continue
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0) {
      flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1))
      continue
    }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(arg.slice(2), next)
      i += 1
    } else {
      flags.set(arg.slice(2), true)
    }
  }
  return { command, flags }
}

function getStringFlag(flags: Map<string, string | true>, key: string): string | undefined {
  const val = flags.get(key)
  return typeof val === 'string' && val.trim() !== '' ? val.trim() : undefined
}

function resolveBuiltinPluginsStrict(): BuiltinPluginEntries {
  const repoBuildDir = resolve(import.meta.dirname, '..', '..', '..', '.build')
  const workbench = process.env['DSMATRIX_WORKBENCH_PLUGIN']?.trim()
    || join(repoBuildDir, 'workbench-plugin', 'lib', 'index.js')
  const knowledge = process.env['DSMATRIX_KNOWLEDGE_PLUGIN']?.trim()
    || join(repoBuildDir, 'knowledge-plugin', 'lib', 'index.js')
  const enterpriseHost = process.env['DSMATRIX_ENTERPRISE_HOST_PLUGIN']?.trim()
    || join(repoBuildDir, 'enterprise-host-plugin', 'lib', 'index.js')
  const missing: string[] = []
  if (!existsSync(workbench)) missing.push(`workbench=${workbench}`)
  if (!existsSync(knowledge)) missing.push(`knowledge=${knowledge}`)
  if (!existsSync(enterpriseHost)) missing.push(`enterpriseHost=${enterpriseHost}`)
  if (missing.length > 0) {
    throw new Error(`Missing required DSMatrix builtin plugin bundle(s): ${missing.join(', ')}`)
  }
  return { workbench, knowledge, enterpriseHost }
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2))
  const defaultStateDir = process.env['DSMATRIX_RUNNER_DATA_DIR'] ?? join(process.cwd(), '.dsmatrix-runner')
  const stateFile = getStringFlag(flags, 'state') ?? join(defaultStateDir, 'runner-state.enc.json')

  if (command === 'register') {
    const serverUrl = getStringFlag(flags, 'server') ?? process.env['DSMATRIX_SERVER_URL']
    const token = getStringFlag(flags, 'token') ?? process.env['DSMATRIX_RUNNER_TOKEN']
    const name = getStringFlag(flags, 'name')
    if (serverUrl === undefined || token === undefined || name === undefined) {
      throw new Error('Usage: dsmatrix-runner register --server <url> --token <token> --name <name>')
    }
    const rawLabels = getStringFlag(flags, 'labels')
    const labels = rawLabels !== undefined
      ? rawLabels.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    const maxConcurrencyRaw = getStringFlag(flags, 'max-concurrency') ?? process.env['DSMATRIX_RUNNER_CONCURRENCY']
    const maxConcurrency = maxConcurrencyRaw !== undefined ? Number(maxConcurrencyRaw) : undefined
    const masterKey = resolveMasterKey()
    delete process.env['DSMATRIX_RUNNER_MASTER_KEY']
    delete process.env['DSMATRIX_RUNNER_TOKEN']
    const saved = await registerRunnerNode({
      serverUrl,
      token,
      name,
      labels,
      maxConcurrency,
      stateFile,
      masterKey,
    })
    console.log(JSON.stringify({ ok: true, runnerId: saved.runnerId, name: saved.name, stateFile }))
    return
  }

  if (command === 'run') {
    const masterKey = resolveMasterKey()
    delete process.env['DSMATRIX_RUNNER_MASTER_KEY']
    delete process.env['DSMATRIX_RUNNER_TOKEN']
    const builtinPlugins = resolveBuiltinPluginsStrict()
    const runRoot = getStringFlag(flags, 'run-root') ?? join(defaultStateDir, 'runs')
    const cacheDir = getStringFlag(flags, 'cache-dir') ?? join(defaultStateDir, 'cache')
    const pollIntervalRaw = getStringFlag(flags, 'poll-interval-ms')
    const pollIntervalMs = pollIntervalRaw !== undefined ? Number(pollIntervalRaw) : undefined
    const concurrencyEnvRaw = getStringFlag(flags, 'max-concurrency') ?? process.env['DSMATRIX_RUNNER_CONCURRENCY']
    const maxConcurrency = concurrencyEnvRaw !== undefined && Number.isSafeInteger(Number(concurrencyEnvRaw)) && Number(concurrencyEnvRaw) >= 1
      ? Number(concurrencyEnvRaw)
      : undefined
    const once = flags.get('once') === true
    const ac = new AbortController()
    const onSig = (): void => ac.abort()
    process.once('SIGINT', onSig)
    process.once('SIGTERM', onSig)
    const results = await runRunnerDaemon({
      stateFile,
      masterKey,
      runRoot,
      cacheDir,
      builtinPlugins,
      ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      once,
      pollIntervalMs,
      signal: ac.signal,
      pluginManagerGuardPath: process.env['DSH_PRO_PLUGIN_MANAGER_GUARD'],
      dshBin: process.env['DSH_BIN'] ?? 'dsh',
      onRunComplete: (r) => {
        console.log(JSON.stringify({
          runId: r.runId,
          status: r.completion?.status,
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          cancelled: r.cancelled,
        }))
      },
    })
    if (once) {
      console.log(JSON.stringify({ ok: true, runsExecuted: results.length }))
    }
    return
  }

  throw new Error('Usage: dsmatrix-runner <register|run> [options]')
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err)
  console.error(`[dsmatrix-runner] ${message}`)
  process.exit(1)
})
