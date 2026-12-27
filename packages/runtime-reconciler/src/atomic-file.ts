import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs'
import { dirname } from 'node:path'

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80] as const
const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, ms)
}

function tryCleanupFile(filePath: string): void {
  try {
    rmSync(filePath, { force: true })
  } catch (_cleanupError) {
    // Best-effort cleanup of staging or backup file.
  }
}

function createExclusiveTempFile(filePath: string, content: string, mode: number, enforceMode: boolean): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const temporary = `${filePath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.managed.tmp`
    try {
      writeFileSync(temporary, content, { flag: 'wx', mode })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 7) continue
      throw error
    }
    if (enforceMode && process.platform !== 'win32') {
      try {
        chmodSync(temporary, mode)
      } catch (chmodError) {
        tryCleanupFile(temporary)
        throw chmodError
      }
    }
    return temporary
  }
  throw new Error(`Failed to create unique temporary file for ${filePath}`)
}

function renameWithRetry(source: string, destination: string): void {
  let lastError: unknown
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      renameSync(source, destination)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || code === undefined || !TRANSIENT_RENAME_CODES.has(code)) {
        throw error
      }
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) break
      sleepSync(delay)
    }
  }
  throw lastError
}

function tryReadExistingFile(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch (_readFailed) {
    // Missing or unreadable target file falls through to atomic creation/replacement.
    return undefined
  }
}

function tryLstatFile(file: string): Stats | undefined {
  try {
    return lstatSync(file, { throwIfNoEntry: false })
  } catch (_lstatFailed) {
    // Treat unstatable path as non-reusable and let atomic write surface any real error.
    return undefined
  }
}

/** Same-directory temporary file and rename so DSH never observes a torn write. */
export function writeAtomic(
  file: string,
  content: string,
  options: { mode?: number; enforceMode?: boolean } = {},
): boolean {
  const mode = options.mode ?? 0o600
  const enforceMode = options.enforceMode === true
  const existingStat = tryLstatFile(file)
  if (existingStat !== undefined && existingStat.isFile() && !existingStat.isSymbolicLink()) {
    const previous = tryReadExistingFile(file)
    if (previous === content) {
      if (enforceMode && process.platform !== 'win32') {
        const current = existingStat.mode & 0o777
        if (current === mode) return false
        chmodSync(file, mode)
        return true
      }
      return false
    }
  }

  mkdirSync(dirname(file), { recursive: true })
  const temporary = createExclusiveTempFile(file, content, mode, enforceMode)
  try {
    renameWithRetry(temporary, file)
    return true
  } catch (renameError) {
    const code = (renameError as NodeJS.ErrnoException).code
    const canFallback = process.platform === 'win32' && code !== undefined && TRANSIENT_RENAME_CODES.has(code)
    const targetStat = canFallback ? tryLstatFile(file) : undefined
    if (!canFallback || targetStat === undefined || targetStat.isDirectory()) {
      tryCleanupFile(temporary)
      throw renameError
    }
    const backup = `${file}.${String(process.pid)}.${randomBytes(6).toString('hex')}.managed.bak`
    let backedUp = false
    try {
      renameWithRetry(file, backup)
      backedUp = true
      renameWithRetry(temporary, file)
    } catch (fallbackError) {
      if (backedUp && tryLstatFile(file) === undefined) {
        try {
          renameWithRetry(backup, file)
        } catch (_rollbackRestoreError) {
          // Best-effort restore of previous file after failed Windows fallback swap.
        }
      }
      tryCleanupFile(temporary)
      throw fallbackError
    }
    tryCleanupFile(backup)
    return true
  }
}
