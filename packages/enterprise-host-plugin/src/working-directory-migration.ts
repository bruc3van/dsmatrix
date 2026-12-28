import { statSync } from 'node:fs'
import { remapLegacyManagedHomePath, resolveFencedManagedHomeDir } from '@dsmatrix/security-policy'
import type {
  EnterpriseHostWorkingDirectoryMigrationConfig,
  HostContextLike,
  SessionLike,
  WorkingDirectoryServiceLike,
} from './types.ts'

export { remapLegacyManagedHomePath }

interface WorkingDirectoryAccessRequestLike {
  readonly agent?: { readonly session?: SessionLike }
  readonly path?: string | null
  readonly signal?: AbortSignal
  readonly host?: { readonly id: string; readonly cwd: string } | null
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function safeGetWorkingDirectory(ctx: HostContextLike): WorkingDirectoryServiceLike | undefined {
  if (typeof ctx.get === 'function') {
    const svc = ctx.get('workingDirectory')
    if (svc !== undefined) return svc as WorkingDirectoryServiceLike
  }
  return Reflect.get(ctx, 'workingDirectory') as WorkingDirectoryServiceLike | undefined
}

// Recover legacy sessions whose immutable JSONL/zstd header.cwd still points under
// the pre-migration ephemeral container home (e.g. /home/dsmatrix) by appending a
// durable workspace-root/change before WorkingDirectoryService.ensure() validates disk state.
export function attachWorkingDirectoryMigrationModule(
  ctx: HostContextLike,
  config: EnterpriseHostWorkingDirectoryMigrationConfig,
): { cleanup(): void } {
  const legacyHomeDir = config.legacyHomeDir.trim()
  const userHomeDir = config.userHomeDir.trim()
  if (legacyHomeDir === '' || userHomeDir === '' || legacyHomeDir === userHomeDir || typeof ctx.on !== 'function') {
    return { cleanup: () => {} }
  }

  const listener = (...args: unknown[]): unknown => {
    const request = args[0] as WorkingDirectoryAccessRequestLike | undefined
    const next = args[1] as (() => Promise<string>) | undefined
    const proceed = (): Promise<string> => (typeof next === 'function' ? next() : Promise.resolve(''))

    if (
      request === undefined
      || request.path !== null
      || request.host !== undefined
      || request.signal?.aborted === true
    ) {
      return proceed()
    }
    const session = request.agent?.session
    if (session === undefined) return proceed()

    const wd = safeGetWorkingDirectory(ctx)
    const current = wd?.get(session)
    if (typeof current === 'string' && isExistingDirectory(current)) return proceed()

    const original = session.header?.cwd
    // Only auto-create when the session's active directory itself sits under legacyHomeDir
    // (or current is unavailable). When a session already moved to a non-legacy directory that
    // was later deleted, fall back to the remapped original only if it already exists on disk.
    let remapped: string | undefined
    if (typeof current === 'string') {
      remapped = resolveFencedManagedHomeDir(current, legacyHomeDir, userHomeDir, { create: true })
        ?? (typeof original === 'string'
          ? resolveFencedManagedHomeDir(original, legacyHomeDir, userHomeDir, { create: false })
          : undefined)
    } else if (typeof original === 'string') {
      remapped = resolveFencedManagedHomeDir(original, legacyHomeDir, userHomeDir, { create: true })
    }

    if (remapped !== undefined) {
      const recordedHost = wd?.host?.(session)
      session.append?.(
        'workspace-root/change',
        recordedHost !== undefined
          ? { cwd: remapped, host: { id: recordedHost.id, cwd: recordedHost.cwd } }
          : { cwd: remapped },
      )
    }
    return proceed()
  }

  const dispose = ctx.on('working-directory/access', listener, { global: true })
  return {
    cleanup() {
      if (typeof dispose === 'function') dispose()
    },
  }
}
