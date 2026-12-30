#!/usr/bin/env node
/**
 * CLI entry point for `dsmatrix-runner`:
 *   dsmatrix-runner register --server <url> --token <dsmrt_...> --name <name> [--labels a,b] [--max-concurrency 1] [--state <path>]
 *   dsmatrix-runner run [--state <path>] [--run-root <dir>] [--cache-dir <dir>] [--once] [--poll-interval-ms 3000]
 */

import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import type { BuiltinPluginEntries } from '@dsmatrix/runtime-reconciler'
import { registerRunnerNode, runRunnerDaemon } from './daemon.ts'
import { resolveMasterKey } from './seal.ts'
import {
  deriveManagedMasterKey,
  loginWithDeviceCode,
  resolveUserMasterKey,
} from './user-session.ts'
import { resolveWebHostSession, runWebHost } from './web-cli.ts'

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
  if (command === '--help' || command === '-h' || command === 'help' || flags.has('help') || flags.has('h')) {
    console.log(
      [
        'DSMatrix Runner & Web CLI',
        'Usage: dsmatrix <register|run|login|web> [options]',
        '',
        'Commands:',
        '  register  Register a shared headless runner node',
        '  run       Start the headless task execution daemon',
        '  login     Authenticate via device code flow',
        '  web       Start a managed dsh web workspace host',
      ].join('\n'),
    )
    return
  }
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
    const bootstrapServer = getStringFlag(flags, 'server') ?? process.env['DSMATRIX_SERVER_URL']?.trim()
    const bootstrapToken = getStringFlag(flags, 'token') ?? process.env['DSMATRIX_RUNNER_TOKEN']?.trim()
    const bootstrapName = getStringFlag(flags, 'name') ?? process.env['DSMATRIX_RUNNER_NAME']?.trim()
    const bootstrapLabelsRaw = getStringFlag(flags, 'labels') ?? process.env['DSMATRIX_RUNNER_LABELS']?.trim()
    const bootstrapLabels = bootstrapLabelsRaw !== undefined && bootstrapLabelsRaw !== ''
      ? bootstrapLabelsRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    const concurrencyEnvRaw = getStringFlag(flags, 'max-concurrency') ?? process.env['DSMATRIX_RUNNER_CONCURRENCY']
    const maxConcurrency = concurrencyEnvRaw !== undefined && Number.isSafeInteger(Number(concurrencyEnvRaw)) && Number(concurrencyEnvRaw) >= 1
      ? Number(concurrencyEnvRaw)
      : undefined
    const masterKey = resolveMasterKey()
    delete process.env['DSMATRIX_RUNNER_MASTER_KEY']
    delete process.env['DSMATRIX_RUNNER_TOKEN']
    if (!existsSync(stateFile)) {
      if (bootstrapToken !== undefined && bootstrapToken !== '' && bootstrapServer !== undefined && bootstrapServer !== '') {
        const saved = await registerRunnerNode({
          serverUrl: bootstrapServer,
          token: bootstrapToken,
          name: bootstrapName !== undefined && bootstrapName !== '' ? bootstrapName : hostname(),
          labels: bootstrapLabels,
          maxConcurrency,
          stateFile,
          masterKey,
        })
        console.log(JSON.stringify({ ok: true, autoRegistered: true, runnerId: saved.runnerId, name: saved.name, stateFile }))
      } else {
        throw new Error(
          `Runner state not found (${stateFile}). Pass --token / DSMATRIX_RUNNER_TOKEN with --server / DSMATRIX_SERVER_URL to auto-register on first run, or run "dsmatrix-runner register" first.`,
        )
      }
    }
    const builtinPlugins = resolveBuiltinPluginsStrict()
    const runRoot = getStringFlag(flags, 'run-root') ?? join(defaultStateDir, 'runs')
    const cacheDir = getStringFlag(flags, 'cache-dir') ?? join(defaultStateDir, 'cache')
    const pollIntervalRaw = getStringFlag(flags, 'poll-interval-ms')
    const pollIntervalMs = pollIntervalRaw !== undefined ? Number(pollIntervalRaw) : undefined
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

  if (command === 'login') {
    const serverUrl = getStringFlag(flags, 'server') ?? process.env['DSMATRIX_SERVER_URL']
    if (serverUrl === undefined) {
      throw new Error('Usage: dsmatrix login --server <url> [--data-dir <dir>]')
    }
    const dataDir = getStringFlag(flags, 'data-dir') ?? defaultStateDir
    const userStateFile = getStringFlag(flags, 'state') ?? join(dataDir, 'user-state.enc.json')
    const masterKey = resolveUserMasterKey()
    delete process.env['DSMATRIX_RUNNER_MASTER_KEY']
    const ac = new AbortController()
    const onSig = (): void => ac.abort()
    process.once('SIGINT', onSig)
    process.once('SIGTERM', onSig)
    const saved = await loginWithDeviceCode({
      serverUrl,
      stateFile: userStateFile,
      masterKey,
      signal: ac.signal,
      onVerificationPrompt: (info) => {
        console.log(`Open ${info.verification_uri_complete}`)
        console.log(`Or visit ${info.verification_uri} and enter code: ${info.user_code}`)
      },
    })
    console.log(JSON.stringify({ ok: true, organization: saved.organization.name, user: saved.user.name, deviceId: saved.deviceId }))
    return
  }

  if (command === 'web') {
    const webManaged = flags.get('managed') === true
    const dataDir = resolve(
      getStringFlag(flags, 'data-dir')
        ?? process.env['DSMATRIX_WEB_DATA_DIR']?.trim()
        ?? defaultStateDir,
    )
    const userStateFile = getStringFlag(flags, 'state') ?? join(dataDir, 'user-state.enc.json')
    const workspaceId = getStringFlag(flags, 'workspace-id') ?? process.env['DSMATRIX_WORKSPACE_ID']?.trim()
    const ticketSecret = process.env['DSMATRIX_WEB_TICKET_SECRET']?.trim()
    delete process.env['DSMATRIX_WEB_TICKET_SECRET']
    const stateKey = process.env['DSMATRIX_WEB_STATE_KEY']?.trim()
    delete process.env['DSMATRIX_WEB_STATE_KEY']
    const bootstrapToken = process.env['DSMATRIX_WEB_BOOTSTRAP_TOKEN']?.trim()
    delete process.env['DSMATRIX_WEB_BOOTSTRAP_TOKEN']
    const hasExplicitMasterKey = Boolean(process.env['DSMATRIX_RUNNER_MASTER_KEY']?.trim() || process.env['DSMATRIX_RUNNER_MASTER_KEY_FILE']?.trim())
    const masterKey = webManaged
      ? (hasExplicitMasterKey
          ? resolveUserMasterKey()
          : (stateKey !== undefined && stateKey !== '' && workspaceId !== undefined && workspaceId !== ''
              ? deriveManagedMasterKey(stateKey, workspaceId)
              : (ticketSecret !== undefined && ticketSecret !== '' && workspaceId !== undefined && workspaceId !== ''
                  ? deriveManagedMasterKey(ticketSecret, workspaceId)
                  : resolveUserMasterKey())))
      : resolveUserMasterKey()
    const legacyMasterKey = webManaged && !hasExplicitMasterKey
      && stateKey !== undefined && stateKey !== ''
      && ticketSecret !== undefined && ticketSecret !== ''
      && workspaceId !== undefined && workspaceId !== ''
      && stateKey !== ticketSecret
      ? deriveManagedMasterKey(ticketSecret, workspaceId)
      : undefined
    delete process.env['DSMATRIX_RUNNER_MASTER_KEY']

    const session = await resolveWebHostSession({
      webManaged,
      userStateFile,
      masterKey,
      ...(legacyMasterKey !== undefined ? { legacyMasterKey } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(bootstrapToken !== undefined ? { bootstrapToken } : {}),
      serverUrl: process.env['DSMATRIX_SERVER_URL']?.trim(),
    })

    const builtinPlugins = resolveBuiltinPluginsStrict()
    const host = getStringFlag(flags, 'host') ?? process.env['DSMATRIX_WEB_HOST']
    const portRaw = getStringFlag(flags, 'port') ?? process.env['DSMATRIX_WEB_PORT']
    const port = portRaw !== undefined ? Number(portRaw) : 3080
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new Error(`--port must be an integer between 0 and 65535, got: ${String(portRaw)}`)
    }
    const publicUrl = getStringFlag(flags, 'public-url') ?? process.env['DSMATRIX_PUBLIC_URL']
    const trustedRaw = getStringFlag(flags, 'trusted-host') ?? process.env['DSMATRIX_TRUSTED_HOST']
    const trustedHosts = trustedRaw !== undefined ? trustedRaw.split(',').map((s) => s.trim()).filter(Boolean) : []
    const personalScheduleFlag = flags.get('personal-schedule')
    const personalScheduleEnv = process.env['DSMATRIX_PERSONAL_SCHEDULE_ENABLED']?.trim().toLowerCase()
    const personalScheduleEnabled = personalScheduleFlag === true
      ? true
      : personalScheduleFlag === 'false' || personalScheduleFlag === '0'
        ? false
        : personalScheduleEnv === '0' || personalScheduleEnv === 'false'
          ? false
          : personalScheduleEnv === '1' || personalScheduleEnv === 'true'
            ? true
            : undefined
    const ac = new AbortController()
    const onSig = (): void => ac.abort()
    process.once('SIGINT', onSig)
    process.once('SIGTERM', onSig)
    const virtualDesktop = flags.get('virtual-desktop') === true || process.env['DSMATRIX_VIRTUAL_DESKTOP'] === '1'
    const res = await runWebHost({
      session,
      dataDir,
      builtinPlugins,
      host,
      port,
      publicUrl,
      trustedHosts,
      webManaged,
      virtualDesktop,
      workspaceId,
      ticketSecret,
      ...(personalScheduleEnabled !== undefined ? { personalScheduleEnabled } : {}),
      dshBin: process.env['DSH_BIN'] ?? 'dsh',
      pluginManagerGuardPath: process.env['DSH_PRO_PLUGIN_MANAGER_GUARD'],
      signal: ac.signal,
      onEntryUrl: (entryUrl) => {
        console.log(`[dsmatrix] Authenticated entry URL: ${entryUrl}`)
      },
      onLog: (line) => {
        process.stdout.write(line)
      },
    })
    if (res.exitCode !== null && res.exitCode !== 0) {
      process.exit(res.exitCode)
    }
    return
  }

  throw new Error('Usage: dsmatrix <register|run|login|web> [options]')
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err)
  const cmd = process.argv[2]
  const prefix = cmd === 'login' || cmd === 'web' ? '[dsmatrix]' : '[dsmatrix-runner]'
  console.error(`${prefix} ${message}`)
  process.exit(1)
})
