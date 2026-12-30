/**
 * Persistent storage for the unified IM dispatch control plane (`apps/server/src/im/`).
 * @module @dsmatrix/server/im/store
 */

import type { Db } from '../db.ts'
import { createImAccountsOps } from './store-accounts.ts'
import { createImDeliveryBindingsOps } from './store-delivery-bindings.ts'
import { createImSessionsOps } from './store-sessions.ts'
import {
  ACTIVE_IM_RUN_STATUSES,
  classifyUnrecoverableSessionResumeError,
  hashBindCode,
  parseJsonStringArray,
  parseReplyHandle,
  PENDING_CLAIM_TTL_MS,
  PENDING_SESSION_CLAIM_PREFIX,
  type ImBindCodeRow,
  type ImBindingInput,
  type ImChannelAccountRow,
  type ImChannelBindingRow,
  type ImChatSessionRow,
  type ImOutboundDeliveryRow,
  type ImSessionQueueRow,
  type OutboundDeliveryStatus,
  type SealedAccountConfig,
  type SealerLike,
  type UnrecoverableSessionResumeFailure,
} from './store-types.ts'

export {
  ACTIVE_IM_RUN_STATUSES,
  classifyUnrecoverableSessionResumeError,
  hashBindCode,
  parseReplyHandle,
  PENDING_CLAIM_TTL_MS,
  PENDING_SESSION_CLAIM_PREFIX,
  type ImBindCodeRow,
  type ImBindingInput,
  type ImChannelAccountRow,
  type ImChannelBindingRow,
  type ImChatSessionRow,
  type ImOutboundDeliveryRow,
  type ImSessionQueueRow,
  type OutboundDeliveryStatus,
  type SealedAccountConfig,
  type SealerLike,
  type UnrecoverableSessionResumeFailure,
}

export function createImStore(db: Db, tenantId: string, sealer: SealerLike) {
  const sessionOps = createImSessionsOps(db, tenantId)
  const accountOps = createImAccountsOps(db, tenantId, sealer, {
    clearSessionQueuesForAccount: (accountId) => sessionOps.clearSessionQueuesForAccount(accountId),
    clearSessionQueuesForUser: (userId, provider) => sessionOps.clearSessionQueuesForUser(userId, provider),
  })
  const deliveryOps = createImDeliveryBindingsOps(db, tenantId)

  return {
    ...accountOps,
    ...sessionOps,
    ...deliveryOps,
    parseJsonStringArray,
  }
}

export type ImStore = ReturnType<typeof createImStore>
