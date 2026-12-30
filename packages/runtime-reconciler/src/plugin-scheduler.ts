/**
 * Managed plugin policy fingerprinting and exponential-backoff retry budget
 * scheduler shared by Desktop `EnterpriseController` and Web host plugin ops.
 * Pure Node module: must never import `electron`.
 */

import type { DesiredState } from '@dsmatrix/protocol'
import { pluginRegistries, type planPluginSync, type PluginSyncFailure } from './plugin-sync.ts'

export const DEFAULT_MAX_AUTO_PLUGIN_RETRIES = 3
export const DEFAULT_PLUGIN_RETRY_BASE_MS = 5 * 60_000
export const MAX_PLUGIN_RETRY_BACKOFF_MS = 30 * 60_000

export interface PluginRetryEntry {
  readonly key: string
  readonly spec: string
  readonly operation: 'install' | 'remove'
  readonly attempts: number
  readonly exhausted: boolean
  readonly nextRetryAt: number
  readonly failure: PluginSyncFailure
}

export function pluginPolicyFingerprint(state: DesiredState): string {
  return JSON.stringify({
    revision: state.revision,
    required: state.plugins?.required ?? [],
    blocked: state.plugins?.blocked ?? [],
    registries: pluginRegistries(state),
  })
}

export function pluginRetryKey(operation: 'install' | 'remove', name: string, stableKey?: string): string {
  return name !== '' ? operation + ':' + name : (stableKey ?? operation + ':')
}

export interface PluginRetryScheduler {
  reset(): void
  clearEntry(operation: 'install' | 'remove', name: string): void
  allFailures(): PluginSyncFailure[]
  pruneStale(plan: ReturnType<typeof planPluginSync>, includeGlobal?: boolean): void
  isBlocked(operation: 'install' | 'remove', name: string, spec: string, now: number): boolean
  hasDue(now: number): boolean
  recordOutcome(
    attempted: { readonly install: ReadonlyArray<{ readonly name: string; readonly spec: string }>; readonly remove: readonly string[] },
    failures: readonly PluginSyncFailure[],
    now: number,
  ): PluginSyncFailure[]
}

export function createPluginRetryScheduler(options: {
  readonly maxAutoPluginRetries?: number | undefined
  readonly pluginRetryBaseMs?: number | undefined
} = {}): PluginRetryScheduler {
  const states = new Map<string, PluginRetryEntry>()

  return {
    reset() {
      states.clear()
    },
    clearEntry(operation, name) {
      states.delete(pluginRetryKey(operation, name))
    },
    allFailures() {
      return [...states.values()].map(entry => entry.failure)
    },
    pruneStale(plan, includeGlobal = false) {
      const installSpecs = new Map(plan.install.map(item => [item.name, item.spec]))
      const removeSet = new Set(plan.remove)
      for (const [key, entry] of states) {
        if (entry.failure.name === '') {
          if (includeGlobal) states.delete(key)
          continue
        }
        if (entry.operation === 'install') {
          if (installSpecs.get(entry.failure.name) !== entry.spec) states.delete(key)
        } else if (!removeSet.has(entry.failure.name)) {
          states.delete(key)
        }
      }
    },
    isBlocked(operation, name, spec, now) {
      const entry = states.get(pluginRetryKey(operation, name))
      if (entry === undefined || entry.spec !== spec) return false
      return entry.exhausted || now < entry.nextRetryAt
    },
    hasDue(now) {
      for (const entry of states.values()) {
        if (!entry.exhausted && now >= entry.nextRetryAt) return true
      }
      return false
    },
    recordOutcome(attempted, failures, now) {
      const maxRetries = options.maxAutoPluginRetries ?? DEFAULT_MAX_AUTO_PLUGIN_RETRIES
      const base = options.pluginRetryBaseMs ?? DEFAULT_PLUGIN_RETRY_BASE_MS
      const failedKeys = new Set<string>()
      for (const failure of failures) {
        const key = pluginRetryKey(failure.operation, failure.name, failure.stableKey)
        failedKeys.add(key)
        const prev = states.get(key)
        const attempts = prev !== undefined && prev.spec === failure.spec ? prev.attempts + 1 : 1
        const exhausted = !failure.retryable || attempts >= maxRetries
        const nextRetryAt = exhausted
          ? Number.POSITIVE_INFINITY
          : now + Math.min(MAX_PLUGIN_RETRY_BACKOFF_MS, base * 2 ** (attempts - 1))
        states.set(key, {
          key,
          spec: failure.spec,
          operation: failure.operation,
          attempts,
          exhausted,
          nextRetryAt,
          failure,
        })
      }
      for (const item of attempted.install) {
        const key = pluginRetryKey('install', item.name)
        if (!failedKeys.has(key)) states.delete(key)
      }
      for (const name of attempted.remove) {
        const key = pluginRetryKey('remove', name)
        if (!failedKeys.has(key)) states.delete(key)
      }
      const merged: PluginSyncFailure[] = []
      for (const entry of states.values()) merged.push(entry.failure)
      return merged
    },
  }
}
