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

export interface ResolvedImSender {
  readonly person: User
  readonly matchedSubject: string
  readonly matchedSource: 'account_owner' | 'idp_union_id' | 'user_link' | 'idp_fallback'
}

export function createImIdentityResolver(store: Store, imStore: ImStore) {
  async function lookupByExternalIdentities(provider: ImProvider, subject: string): Promise<User | undefined> {
    if (subject.trim() === '') return undefined
    const person = await store.userByIdentity(provider, subject.trim())
    return isEligibleImMember(person) ? person : undefined
  }

  async function resolveSenderDetailed(
    event: CanonicalInboundEvent,
    account: ImChannelAccountRow | undefined,
  ): Promise<ResolvedImSender | undefined> {
    const provider = event.provider as ImProvider
    if (account !== undefined && account.scope === 'user') {
      if (account.owner_user_id === null) return undefined
      let boundExternalUserId = ''
      if (account.config_sealed.trim() !== '') {
        try {
          const cfg = imStore.unsealAccountConfig(account)
          boundExternalUserId = (
            cfg.credentials['boundExternalUserId']
            ?? cfg.credentials['ilinkUserId']
            ?? ''
          ).trim()
        } catch (_unreadableConfig) {
          // Fail closed when sealed credentials on a personal account cannot be verified.
          return undefined
        }
      }
      if (boundExternalUserId === '') {
        // Fail closed when a personal IM account lacks a bound external sender identity.
        return undefined
      }
      const senderExternalId = event.sender.externalUserId.trim()
      if (senderExternalId === '' || senderExternalId !== boundExternalUserId) {
        return undefined
      }
      const owner = await store.user(account.owner_user_id)
      return isEligibleImMember(owner)
        ? { person: owner, matchedSubject: boundExternalUserId, matchedSource: 'account_owner' }
        : undefined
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
        return { person: matched, matchedSubject: unionId, matchedSource: 'idp_union_id' }
      }
    }

    // 2. Explicit self-service `/bind` links (excluding cached staff_map when unionId is present).
    for (const candidate of candidates) {
      const link = await imStore.findUserLinkEntry(provider, candidate)
      if (link === undefined) continue
      if (link.source === 'staff_map' && unionId !== '') continue
      const user = await store.user(link.userId)
      if (isEligibleImMember(user)) {
        return { person: user, matchedSubject: candidate, matchedSource: 'user_link' }
      }
    }

    // 3. Fallback lookup against IdP external_identities for non-unionId providers or missing unionId.
    for (const candidate of candidates) {
      const matched = await lookupByExternalIdentities(provider, candidate)
      if (matched !== undefined) {
        return { person: matched, matchedSubject: candidate, matchedSource: 'idp_fallback' }
      }
    }
    return undefined
  }

  async function resolveSender(
    event: CanonicalInboundEvent,
    account: ImChannelAccountRow | undefined,
  ): Promise<User | undefined> {
    const resolved = await resolveSenderDetailed(event, account)
    return resolved?.person
  }

  async function verifyTenantSenderSubject(
    provider: ImProvider,
    subject: string,
    expectedUserId: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'identity_rebound' | 'identity_unlinked' }> {
    const trimmed = subject.trim()
    if (trimmed === '') return { ok: false, reason: 'identity_unlinked' }

    // Keep priority identical to resolveSenderDetailed: authoritative IdP wins first for Feishu/DingTalk.
    if (provider === 'feishu' || provider === 'dingtalk') {
      const idpMatch = await store.userByIdentity(provider, trimmed)
      if (idpMatch !== undefined) {
        return idpMatch.id === expectedUserId
          ? { ok: true }
          : { ok: false, reason: 'identity_rebound' }
      }
    }

    const link = await imStore.findUserLinkEntry(provider, trimmed)
    if (link !== undefined) {
      return link.userId === expectedUserId
        ? { ok: true }
        : { ok: false, reason: 'identity_rebound' }
    }

    if (provider !== 'feishu' && provider !== 'dingtalk') {
      const idpMatch = await store.userByIdentity(provider, trimmed)
      if (idpMatch !== undefined) {
        return idpMatch.id === expectedUserId
          ? { ok: true }
          : { ok: false, reason: 'identity_rebound' }
      }
    }

    return { ok: false, reason: 'identity_unlinked' }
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
    resolveSenderDetailed,
    verifyTenantSenderSubject,
    hasIdentityMatch,
    isEligibleImMember,
  }
}

export type ImIdentityResolver = ReturnType<typeof createImIdentityResolver>
