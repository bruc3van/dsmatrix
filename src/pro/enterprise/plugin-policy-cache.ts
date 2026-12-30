import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { validateDesiredState, verifyDocument, type DesiredState, type PublicKeyRecord } from '@dsmatrix/protocol'
import { writeAtomicFile } from '../atomic-file.ts'
import { PLUGIN_MARKET_BUNDLE } from '../bundled-market/index.ts'
import { isCuaEffectivelyDisabled, LOCKED_PATCH_IDS } from './reconcile.ts'

export const DESKTOP_PLUGIN_POLICY_ENV = 'DSH_DESKTOP_PLUGIN_POLICY'
export const DESKTOP_PLUGIN_POLICY_KEY_ENV = 'DSH_DESKTOP_PLUGIN_POLICY_KEY'
const HMAC_KEY_HEX_RE = /^[0-9a-f]{64}$/iu

export interface PluginPolicySnapshot {
  available: boolean
  blocked: ReadonlySet<string>
  required: ReadonlySet<string>
  hasManagedMcps: boolean
}

export interface SerializedDesktopPluginPolicy {
  readonly available: boolean
  readonly blocked: readonly string[]
  readonly required: readonly string[]
  readonly lockedIds: readonly string[]
  readonly hmac?: string
}

export function createDesktopPluginPolicyKey(): string {
  return randomBytes(32).toString('hex')
}

export function computeDesktopPluginPolicyHmac(
  policy: Omit<SerializedDesktopPluginPolicy, 'hmac'>,
  keyHex: string,
): string {
  if (typeof keyHex !== 'string' || !HMAC_KEY_HEX_RE.test(keyHex)) {
    throw new Error('desktop plugin policy HMAC key must be a 64-character hex string')
  }
  const canonical = JSON.stringify({
    available: policy.available === true,
    blocked: [...policy.blocked],
    required: [...policy.required],
    lockedIds: [...policy.lockedIds],
  })
  return createHmac('sha256', Buffer.from(keyHex, 'hex')).update(canonical).digest('hex')
}

export function verifyDesktopPluginPolicyHmac(
  policy: SerializedDesktopPluginPolicy,
  keyHex: string,
): boolean {
  if (typeof keyHex !== 'string' || !HMAC_KEY_HEX_RE.test(keyHex)) return false
  if (typeof policy.hmac !== 'string' || !HMAC_KEY_HEX_RE.test(policy.hmac)) return false
  const expected = computeDesktopPluginPolicyHmac(policy, keyHex)
  const actualBuf = Buffer.from(policy.hmac.toLowerCase(), 'hex')
  const expectedBuf = Buffer.from(expected, 'hex')
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)
}

export function serializeDesktopPluginPolicy(
  state: DesiredState | undefined,
  options?: { readonly enterpriseHostAvailable?: boolean; readonly forceCuaApprovalRequired?: boolean },
): SerializedDesktopPluginPolicy {
  if (state === undefined) {
    return {
      available: false,
      blocked: [],
      required: [],
      lockedIds: [...LOCKED_PATCH_IDS],
    }
  }
  const cuaDisabled = isCuaEffectivelyDisabled(state, options)
  const lockedIds = cuaDisabled
    ? [...LOCKED_PATCH_IDS]
    : [...LOCKED_PATCH_IDS].filter(id => id !== 'ui-cua')
  if ((state.mcp?.length ?? 0) > 0 && !lockedIds.includes('mcp-manager')) {
    lockedIds.push('mcp-manager')
  }
  const required = (state.plugins?.required ?? [])
    .filter(plugin => plugin.policy === undefined || plugin.policy === 'exact' || plugin.policy === 'min')
    .map(plugin => plugin.name)
  if ((state.plugins?.indexes?.length ?? 0) > 0 && !required.includes(PLUGIN_MARKET_BUNDLE)) {
    required.push(PLUGIN_MARKET_BUNDLE)
  }
  return {
    available: true,
    blocked: [...(state.plugins?.blocked ?? [])],
    required,
    lockedIds,
  }
}

export function writeDesktopPluginPolicyFile(
  policyFilePath: string,
  policy: SerializedDesktopPluginPolicy,
  hmacKeyHex?: string,
): string {
  const payload: SerializedDesktopPluginPolicy = hmacKeyHex
    ? { ...policy, hmac: computeDesktopPluginPolicyHmac(policy, hmacKeyHex) }
    : policy
  writeAtomicFile(policyFilePath, `${JSON.stringify(payload, null, 2)}\n`)
  return policyFilePath
}

export function createPluginPolicyReader(
  statePath: string,
  options?: { readonly keys?: readonly PublicKeyRecord[]; readonly organizationId?: string },
): () => PluginPolicySnapshot {
  let fingerprint: string | undefined
  let snapshot: PluginPolicySnapshot = { available: false, blocked: new Set(), required: new Set(), hasManagedMcps: false }
  const readNextSnapshot = (): PluginPolicySnapshot | undefined => {
    const { ino, mtimeNs, size } = statSync(statePath, { bigint: true })
    const current = [ino, mtimeNs, size].join(':')
    if (fingerprint === current) return snapshot
    const cached = JSON.parse(readFileSync(statePath, 'utf8')) as { source?: unknown; state?: unknown; envelope?: unknown } | null
    let rawState: unknown = cached?.state
    if (options?.keys !== undefined) {
      if (cached?.source !== 'server') return undefined
      const verified = verifyDocument(cached.envelope, options.keys)
      if (!verified.ok) return undefined
      rawState = verified.value
    }
    const state = validateDesiredState(rawState)
    if (!state.ok || (options?.keys !== undefined && options?.organizationId !== undefined && state.value.organization.id !== options.organizationId)) {
      return undefined
    }
    const required = new Set(
      (state.value.plugins?.required ?? [])
        .filter(plugin => plugin.policy === undefined || plugin.policy === 'exact' || plugin.policy === 'min')
        .map(plugin => plugin.name),
    )
    if ((state.value.plugins?.indexes?.length ?? 0) > 0) {
      required.add(PLUGIN_MARKET_BUNDLE)
    }
    snapshot = {
      available: true,
      blocked: new Set(state.value.plugins?.blocked),
      required,
      hasManagedMcps: (state.value.mcp?.length ?? 0) > 0,
    }
    fingerprint = current
    return snapshot
  }
  return () => {
    let next: PluginPolicySnapshot | undefined
    try {
      next = readNextSnapshot()
    } catch (_policyReadFailed) {
      // Keep last known snapshot while sync recovers.
    }
    if (next !== undefined) return next
    fingerprint = undefined
    snapshot = { ...snapshot, available: false }
    return snapshot
  }
}
