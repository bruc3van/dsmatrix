import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { lstat, mkdir, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const BUNDLED_SEAT_MARKER = '.dsmatrix-seat.json'
export const BUNDLED_MARKET_SEAT_NAME = 'dsh-market-pro'

export type BundledSeatBackup =
  | { readonly kind: 'symlink'; readonly seatPath: string; readonly linkTarget: string }
  | { readonly kind: 'dir'; readonly seatPath: string; readonly dirBackup: string }

export function isBundledSeatDir(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory()
      && (JSON.parse(readFileSync(join(dir, BUNDLED_SEAT_MARKER), 'utf8')) as { owner?: unknown } | null)?.owner === 'dsmatrix'
  } catch {
    return false
  }
}

export function hasBundledSeat(profileDir: string, name: string): boolean {
  if (name !== BUNDLED_MARKET_SEAT_NAME) return false
  const seatDir = join(profileDir, 'node_modules', name)
  try {
    if (lstatSync(seatDir).isSymbolicLink()) {
      const target = resolve(dirname(seatDir), readlinkSync(seatDir))
      const expected = resolve(profileDir, '.dsmatrix-market')
      const sameTarget = process.platform === 'win32'
        ? target.toLowerCase() === expected.toLowerCase()
        : target === expected
      return sameTarget && isBundledSeatDir(target)
    }
    return isBundledSeatDir(seatDir)
  } catch {
    return false
  }
}

async function removeLinkOrDir(targetPath: string): Promise<void> {
  const info = await lstat(targetPath).catch(() => undefined)
  if (info === undefined) return
  if (info.isSymbolicLink()) {
    try {
      await unlink(targetPath)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR' || code === 'EACCES' || code === 'ERR_FS_EISDIR')) {
        await rmdir(targetPath)
        return
      }
      throw error
    }
    return
  }
  await rm(targetPath, { recursive: true, force: true })
}

export async function detachBundledSeat(profileDir: string, name: string): Promise<BundledSeatBackup> {
  if (name !== BUNDLED_MARKET_SEAT_NAME) {
    throw new Error('detachBundledSeat only supports the bundled market seat')
  }
  const seatPath = join(profileDir, 'node_modules', name)
  if (lstatSync(seatPath).isSymbolicLink()) {
    const linkTarget = readlinkSync(seatPath)
    await removeLinkOrDir(seatPath)
    return { kind: 'symlink', seatPath, linkTarget }
  }
  const dirBackup = `${seatPath}.dsmatrix-backup-${randomUUID().slice(0, 8)}`
  await rename(seatPath, dirBackup)
  return { kind: 'dir', seatPath, dirBackup }
}

export async function restoreBundledSeat(backup: BundledSeatBackup): Promise<void> {
  await removeLinkOrDir(backup.seatPath)
  await mkdir(dirname(backup.seatPath), { recursive: true })
  if (backup.kind === 'symlink') {
    await symlink(backup.linkTarget, backup.seatPath, process.platform === 'win32' ? 'junction' : 'dir')
    return
  }
  await rename(backup.dirBackup, backup.seatPath)
}

export async function discardBundledSeat(profileDir: string, backup: BundledSeatBackup): Promise<void> {
  if (backup.kind === 'dir') await rm(backup.dirBackup, { recursive: true, force: true })
  const cacheDir = resolve(profileDir, '.dsmatrix-market')
  if (isBundledSeatDir(cacheDir)) await rm(cacheDir, { recursive: true, force: true })
}

export async function removeBundledSeat(profileDir: string, name: string): Promise<void> {
  if (name !== BUNDLED_MARKET_SEAT_NAME) {
    throw new Error('removeBundledSeat only supports the bundled market seat')
  }
  await removeLinkOrDir(join(profileDir, 'node_modules', name))
  const cacheDir = resolve(profileDir, '.dsmatrix-market')
  if (isBundledSeatDir(cacheDir)) await rm(cacheDir, { recursive: true, force: true })
}
