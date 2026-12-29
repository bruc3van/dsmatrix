/**
 * Dual-scope IM sender resolution and three-admin role guard.
 * Strictly isolates IM self-service bindings (`im_user_links`) from the
 * authoritative IdP table (`external_identities`).
 * @module @dsmatrix/server/im/identity
 */

import type { ImProvider } from '@dsmatrix/protocol'
import type { CanonicalInboundEvent } from '@dsmatrix/im-adapters'
import type { Store, User } from '../store.ts'
import type { ImChannelAccountRow, ImStore } from './store.ts'

export function isEligibleImMember(person: User | undefined): person is User {
  return person !== undefined
    && person.account_kind === 'human'
    && person.status === 'active'
    && person.role !== 'secadmin'
    && person.role !== 'auditor'
}

export function createImIdentityResolver(store: Store, imStore: ImStore) {
  async function lookupByExternalIdentities(provider: ImProvider, subject: string): Promise<User | undefined> {
    if (subject.trim() === '') return undefined
    const person = await store.userByIdentity(provider, subject.trim())
    return isEligibleImMember(person) ? person : undefined
  }

  async function resolveSender(
    event: CanonicalInboundEvent,
    account: ImChannelAccountRow | undefined,
  ): Promise<User | undefined> {
    const provider = event.provider as ImProvider
    if (account !== undefined && account.scope === 'user') {
      if (account.owner_user_id === null) return undefined
      const owner = await store.user(account.owner_user_id)
      return isEligibleImMember(owner) ? owner : undefined
    }

    const unionId = event.sender.unionId?.trim() ?? ''
    const staffId = event.sender.staffId?.trim() ?? ''
    const candidates = [
      unionId,
      event.sender.externalUserId,
      staffId,
    ].filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      .map((v) => v.trim())

    // 1. Authoritative unionId lookup against IdP external_identities first (prevents stale staffId reuse hijacking).
    if ((provider === 'feishu' || provider === 'dingtalk') && unionId !== '') {
      const matched = await lookupByExternalIdentities(provider, unionId)
      if (matched !== undefined) {
        if (provider === 'dingtalk' && staffId !== '') {
          await imStore.upsertUserLink('dingtalk', staffId, matched.id, 'staff_map')
        }
        return matched
      }
    }

    // 2. Explicit self-service `/bind` links (excluding cached staff_map when unionId is present).
    for (const candidate of candidates) {
      const link = await imStore.findUserLinkEntry(provider, candidate)
      if (link === undefined) continue
      if (link.source === 'staff_map' && unionId !== '') continue
      const user = await store.user(link.userId)
      if (isEligibleImMember(user)) return user
    }

    // 3. Fallback lookup against IdP external_identities for non-unionId providers or missing unionId.
    for (const candidate of candidates) {
      const matched = await lookupByExternalIdentities(provider, candidate)
      if (matched !== undefined) return matched
    }
    return undefined
  }

  async function hasIdentityMatch(userId: string, provider: ImProvider): Promise<boolean> {
    const linked = await store.db.get<{ user_id: string }>(
      'SELECT user_id FROM im_user_links WHERE tenant_id = $1 AND user_id = $2 AND provider = $3 LIMIT 1',
      [store.tenantId, userId, provider],
    )
    if (linked !== undefined) return true
    return store.hasIdentity(userId, provider)
  }

  return {
    resolveSender,
    hasIdentityMatch,
    isEligibleImMember,
  }
}

export type ImIdentityResolver = ReturnType<typeof createImIdentityResolver>
