/**
 * Pure Node atomic file writer shared by desktop-host overlay helpers and Electron shell modules.
 * Must never import `electron`.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function writeAtomicFile(filePath: string, content: string | Uint8Array): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temporary, content, { mode: 0o600 })
  try {
    renameSync(temporary, filePath)
  } catch {
    try {
      rmSync(filePath, { force: true })
      renameSync(temporary, filePath)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
  }
}
