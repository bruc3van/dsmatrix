/**
 * Enterprise plugin policy HMAC verifier and DSMatrix bundled-seat (`dsh-market-pro`) helper
 * loaded synchronously by upstream `packages/boot/plugin-manager` inside desktop-host.
 * Pure Node module: must never import `electron`.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'

export {
  BUNDLED_MARKET_SEAT_NAME,
  BUNDLED_SEAT_MARKER,
  detachBundledSeat,
  discardBundledSeat,
  hasBundledSeat,
  isBundledSeatDir,
  removeBundledSeat,
  restoreBundledSeat,
  type BundledSeatBackup,
} from '@dsmatrix/runtime-reconciler'

export const DESKTOP_PLUGIN_POLICY_ENV = 'DSH_DESKTOP_PLUGIN_POLICY'
export const DESKTOP_PLUGIN_POLICY_KEY_ENV = 'DSH_DESKTOP_PLUGIN_POLICY_KEY'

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
