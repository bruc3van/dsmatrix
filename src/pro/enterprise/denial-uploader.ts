import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { AuditEventInput } from '@dsmatrix/protocol'
import { DENIAL_LOG_FILE } from '@dsmatrix/runtime-reconciler'
import { writeAtomicFile } from '../atomic-file.ts'
import { tryParseJsonObject, type ControllerBaseDeps } from './controller-types.ts'
import { SessionError } from './server-session.ts'

export interface DenialUploaderDeps extends Pick<
  ControllerBaseDeps,
  | 'options'
  | 'state'
  | 'errorDetail'
  | 'dshHome'
  | 'serverSession'
  | 'triggerTerminalSessionError'
> {}

export function createDenialUploader(deps: DenialUploaderDeps) {
  const { options, state: ctrl, errorDetail, dshHome, serverSession, triggerTerminalSessionError } = deps
  let denialUploadInFlight: Promise<void> | undefined
  let denialUploadPending = false

  function readTailUtf8(filePath: string, maxBytes = 512 * 1024): string {
    let fd: number | undefined
    try {
      fd = openSync(filePath, 'r')
      const size = fstatSync(fd).size
      if (size <= 0) return ''
      const length = Math.min(size, maxBytes)
      const offset = size - length
      const buf = Buffer.allocUnsafe(length)
      const read = readSync(fd, buf, 0, length, offset)
      const slice = buf.subarray(0, read)
      if (offset > 0) {
        const nl = slice.indexOf(0x0a)
        if (nl >= 0 && nl + 1 < slice.length) return slice.subarray(nl + 1).toString('utf8')
        return ''
      }
      return slice.toString('utf8')
    } catch {
      return ''
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch (_closeFailed) { /* Best-effort fd cleanup. */ }
      }
    }
  }

  function listDenialSendingFiles(file: string): string[] {
    const dir = dirname(file)
    const base = basename(file)
    const legacyName = `${base}.sending`
    const prefix = `${base}.`
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (_readDirErr) {
      // Missing or unreadable directory yields no orphan sending batches.
      return []
    }
    const found: Array<{ path: string; mtimeMs: number; name: string }> = []
    for (const name of names) {
      if (name !== legacyName && !(name.startsWith(prefix) && name.endsWith('.sending'))) continue
      const fullPath = join(dir, name)
      let info: ReturnType<typeof statSync> | undefined
      try {
        info = statSync(fullPath)
      } catch (_statErr) {
        // Skip entries removed concurrently before stat completed.
      }
      if (info?.isFile()) found.push({ path: fullPath, mtimeMs: Number(info.mtimeMs), name })
    }
    found.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
    return found.map(item => item.path)
  }

  async function uploadDenialsOnce(): Promise<boolean> {
    if (ctrl.stopped) return false
    const file = join(dshHome(), DENIAL_LOG_FILE)
    const existingSendingFiles = listDenialSendingFiles(file)
    const hasFile = existsSync(file)
    if (!hasFile && existingSendingFiles.length === 0) return false
    const current = serverSession()
    if (current === undefined) {
      if (!hasFile) return false
      try {
        const lines = readTailUtf8(file).split('\n').filter(Boolean)
        if (lines.length > 500) {
          writeAtomicFile(file, lines.slice(-200).join('\n') + '\n')
        }
      } catch (trimError) {
        options.log('[enterprise] failed to trim denial log: ' + errorDetail(trimError))
      }
      return false
    }
    if (!current.isSignedIn()) return false
    const sendingFiles: string[] = [...existingSendingFiles]
    const orphanLines: string[] = []
    for (const sendingFile of existingSendingFiles) {
      try {
        orphanLines.push(...readTailUtf8(sendingFile).split('\n').filter(Boolean))
      } catch (_readSendingErr) {
        // Skip orphan batch file that vanished or could not be read.
      }
    }
    let batchLines: string[] = []
    if (hasFile) {
      const candidate = `${file}.${String(process.pid)}.${randomBytes(6).toString('hex')}.sending`
      const lockPath = `${file}.lock`
      let lockAcquired = false
      const lockDeadline = Date.now() + 2_000
      while (Date.now() < lockDeadline) {
        try {
          writeFileSync(lockPath, String(process.pid), { flag: 'wx', mode: 0o600 })
          lockAcquired = true
          break
        } catch (lockErr) {
          if ((lockErr as NodeJS.ErrnoException).code !== 'EEXIST') break
          try {
            if (Date.now() - statSync(lockPath).mtimeMs > 10_000) rmSync(lockPath, { force: true })
          } catch (_staleLockErr) {
            // Lock vanished between EEXIST and stat; retry immediately.
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 15))
        }
      }
      let renamed = false
      try {
        if (lockAcquired) {
          try {
            renameSync(file, candidate)
            renamed = true
          } catch (renameErr) {
            if ((renameErr as NodeJS.ErrnoException).code !== 'ENOENT') {
              options.log('[enterprise] denial batch rename skipped: ' + errorDetail(renameErr))
            }
          }
        }
      } finally {
        if (lockAcquired) rmSync(lockPath, { force: true })
      }
      if (renamed) {
        sendingFiles.push(candidate)
        batchLines = readTailUtf8(candidate).split('\n').filter(Boolean)
      }
    }
    const removeSendingFiles = (): void => {
      for (const sendingFile of sendingFiles) {
        rmSync(sendingFile, { force: true })
      }
    }
    const lines = [...orphanLines, ...batchLines]
    if (lines.length === 0) {
      removeSendingFiles()
      return false
    }
    const events: AuditEventInput[] = []
    const allowedSecurityActions = new Set(['security.blocked', 'security.redacted', 'security.detected', 'security.prompted', 'security.queue_dropped'])
    for (const line of lines.slice(-500)) {
      const record = tryParseJsonObject(line)
      if (record === undefined) continue
      const at = typeof record.at === 'string' ? record.at : new Date().toISOString()
      if (typeof record.action === 'string' && allowedSecurityActions.has(record.action)) {
        const cleanDetail: Record<string, string | number | boolean> = {}
        if (record.detail !== null && typeof record.detail === 'object' && !Array.isArray(record.detail)) {
          let count = 0
          for (const [k, v] of Object.entries(record.detail as Record<string, unknown>)) {
            if (count >= 16) break
            if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
              cleanDetail[k] = typeof v === 'string' ? v.slice(0, 200) : v
              count += 1
            }
          }
        }
        events.push({
          at,
          action: record.action,
          target: typeof record.target === 'string' && record.target !== '' ? record.target.slice(0, 120) : 'security-guardrail',
          ...(Object.keys(cleanDetail).length > 0 ? { detail: cleanDetail } : {}),
        })
      } else if (typeof record.tool === 'string') {
        events.push({ at, action: 'tool.denied', target: record.tool.slice(0, 120), detail: { tool: record.tool.slice(0, 120) } })
      }
    }
    try {
      for (let index = 0; index < events.length; index += 100) await current.sendAudit(events.slice(index, index + 100))
      removeSendingFiles()
      return true
    } catch (error) {
      const revoked = error instanceof SessionError && error.kind === 'device-revoked'
      if (error instanceof SessionError && (revoked || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
      }
      options.log('[enterprise] denial upload failed: ' + (error instanceof Error ? error.message : String(error)))
      if (ctrl.stopped || revoked) {
        removeSendingFiles()
        return false
      }
      try {
        const freshLines = existsSync(file) ? readTailUtf8(file).split('\n').filter(Boolean) : []
        const combined = [...lines, ...freshLines]
        let merged = combined
        if (combined.length > 500) {
          const droppedCount = combined.length - 499
          const dropped = combined.slice(0, droppedCount)
          let firstAt = new Date().toISOString()
          let lastAt = firstAt
          const firstObj = tryParseJsonObject(dropped[0] ?? '{}')
          if (typeof firstObj?.at === 'string') firstAt = firstObj.at
          const lastObj = tryParseJsonObject(dropped[dropped.length - 1] ?? '{}')
          if (typeof lastObj?.at === 'string') lastAt = lastObj.at
          const summary = JSON.stringify({
            at: new Date().toISOString(),
            action: 'security.queue_dropped',
            target: 'client-security-queue',
            detail: { droppedCount, firstDroppedAt: firstAt, lastDroppedAt: lastAt },
          })
          merged = [summary, ...combined.slice(-499)]
        }
        writeAtomicFile(file, merged.length > 0 ? merged.join('\n') + '\n' : '')
        removeSendingFiles()
      } catch (restoreError) {
        options.log('[enterprise] failed to restore pending denial log batch: ' + errorDetail(restoreError))
      }
      return false
    }
  }

  async function uploadDenials(): Promise<void> {
    if (denialUploadInFlight !== undefined) {
      denialUploadPending = true
      await denialUploadInFlight
      return
    }
    const run = async (): Promise<void> => {
      let uploaded = false
      do {
        denialUploadPending = false
        uploaded = await uploadDenialsOnce()
      } while (denialUploadPending && uploaded && !ctrl.stopped)
    }
    denialUploadInFlight = run().finally(() => {
      denialUploadInFlight = undefined
    })
    await denialUploadInFlight
  }

  return {
    uploadDenials,
    getInFlight: () => denialUploadInFlight,
  }
}
