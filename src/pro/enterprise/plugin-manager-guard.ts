/**
 * Enterprise plugin policy HMAC verifier and DSMatrix bundled-seat (`dsh-market-pro`) helper
 * loaded synchronously by upstream `packages/boot/plugin-manager` inside desktop-host.
 * Pure Node module: must never import `electron`.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { lstat, mkdir, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const DESKTOP_PLUGIN_POLICY_ENV = 'DSH_DESKTOP_PLUGIN_POLICY'
export const DESKTOP_PLUGIN_POLICY_KEY_ENV = 'DSH_DESKTOP_PLUGIN_POLICY_KEY'
export const BUNDLED_SEAT_MARKER = '.dsmatrix-seat.json'
export const BUNDLED_MARKET_SEAT_NAME = 'dsh-market-pro'

export interface DesktopPluginPolicy {
  readonly available: boolean
  readonly blocked: ReadonlySet<string>
  readonly required: ReadonlySet<string>
  readonly lockedIds: ReadonlySet<string>
}

export interface DesktopPluginPolicyCache {
  path?: string | undefined
  stamp?: string | undefined
  key?: string | undefined
  policy: DesktopPluginPolicy
}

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
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR' || code === 'EACCES')) {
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
  const seatPath = join(profileDir, 'node_modules', ...name.split('/'))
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
  await removeLinkOrDir(join(profileDir, 'node_modules', ...name.split('/')))
  const cacheDir = resolve(profileDir, '.dsmatrix-market')
  if (isBundledSeatDir(cacheDir)) await rm(cacheDir, { recursive: true, force: true })
}

export function readDesktopPluginPolicy(cache: DesktopPluginPolicyCache): DesktopPluginPolicy | undefined {
  const filePath = process.env[DESKTOP_PLUGIN_POLICY_ENV]?.trim()
  if (!filePath) {
    cache.path = undefined
    cache.stamp = undefined
    cache.key = undefined
    return undefined
  }
  const hmacKey = process.env[DESKTOP_PLUGIN_POLICY_KEY_ENV]?.trim() || ''
  try {
    const stat = statSync(filePath, { bigint: true })
    const stamp = `${String(stat.ino)}:${String(stat.mtimeNs)}:${String(stat.size)}`
    if (cache.path === filePath && cache.stamp === stamp && cache.key === hmacKey) return cache.policy
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      available?: unknown
      blocked?: unknown
      required?: unknown
      lockedIds?: unknown
      hmac?: unknown
    }
    const asList = (val: unknown): string[] => Array.isArray(val) ? val.filter((item): item is string => typeof item === 'string') : []
    const available = parsed.available === true
    const blockedList = asList(parsed.blocked)
    const requiredList = asList(parsed.required)
    const lockedIdsList = asList(parsed.lockedIds)
    if (!/^[0-9a-f]{64}$/iu.test(hmacKey)) {
      throw new Error('desktop plugin policy HMAC key is invalid or missing')
    }
    const provided = typeof parsed.hmac === 'string' && /^[0-9a-f]{64}$/iu.test(parsed.hmac) ? parsed.hmac.toLowerCase() : ''
    const canonical = JSON.stringify({ available, blocked: blockedList, required: requiredList, lockedIds: lockedIdsList })
    const expected = createHmac('sha256', Buffer.from(hmacKey, 'hex')).update(canonical).digest('hex')
    if (provided === '' || !timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'))) {
      throw new Error('desktop plugin policy HMAC mismatch')
    }
    cache.path = filePath
    cache.stamp = stamp
    cache.key = hmacKey
    cache.policy = {
      available,
      blocked: new Set(blockedList),
      required: new Set(requiredList),
      lockedIds: new Set(lockedIdsList),
    }
    return cache.policy
  } catch {
    cache.path = filePath
    cache.stamp = undefined
    cache.key = hmacKey
    cache.policy = { available: false, blocked: new Set(), required: new Set(), lockedIds: new Set() }
    return cache.policy
  }
}
