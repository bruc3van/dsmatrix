/**
 * Registry of built-in stateless IM channel drivers.
 * Adding a new IM platform requires registering one driver here without
 * changing control-plane dispatch, outbox, queue, or database schemas.
 * @module @dsmatrix/im-adapters/registry
 */

import { wecomAibotDriver } from './drivers/wecom-aibot.ts'
import { weixinIlinkDriver } from './drivers/weixin-ilink.ts'
import type { ImChannelCapabilities, ImChannelDriver } from './types.ts'

const DRIVERS = new Map<string, ImChannelDriver>([
  [weixinIlinkDriver.id, weixinIlinkDriver],
  [wecomAibotDriver.id, wecomAibotDriver],
])

export function getImChannelDriver(provider: string): ImChannelDriver | undefined {
  return DRIVERS.get(provider)
}

export function listImChannelDrivers(): ImChannelDriver[] {
  return [...DRIVERS.values()]
}

export function listImChannelCapabilities(): Record<string, ImChannelCapabilities> {
  const out: Record<string, ImChannelCapabilities> = {}
  for (const [id, driver] of DRIVERS.entries()) {
    out[id] = driver.capabilities
  }
  return out
}
