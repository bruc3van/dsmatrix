/**
 * Stateless IM channel driver contracts shared across `packages/im-adapters`,
 * `packages/im-gateway`, and `apps/server/src/im/`.
 * Zero `electron`, `apps/server`, DB, or `@deepseek-ai/*` dependencies.
 * @module @dsmatrix/im-adapters/types
 */

export interface ImChannelCapabilities {
  readonly scopes: readonly ('tenant' | 'user')[]
  readonly provisionModes: readonly ('qr' | 'credentials' | 'reuse_identity')[]
  readonly streamingMode: 'none' | 'card_patch' | 'cumulative_stream'
  readonly supportsTyping: boolean
  readonly supportsAttachments: boolean
  readonly maxAttachmentBytes: number
  readonly interactiveButtons: boolean
  readonly proactivePush: boolean
  readonly listGroups: boolean
  readonly supportsThreads: boolean
  readonly maxTextBytes: number
}

export interface ReplyHandle {
  readonly kind: 'req_id' | 'context_token' | 'session_webhook' | 'message_id'
  readonly value: string
  readonly streamId?: string
  readonly expiresAt?: number
}

export interface CanonicalInboundAttachment {
  readonly kind: 'image' | 'file'
  readonly ref: string
  readonly name?: string
  readonly mimeType?: string
  readonly sizeBytes?: number
  readonly dataBase64?: string
  readonly downloadError?: string
}

export interface CanonicalInboundEvent {
  readonly provider: string
  readonly accountId: string
  readonly transportMode: 'gateway' | 'webhook'
  readonly kind: 'message' | 'card_action'
  readonly chatType: 'p2p' | 'group'
  readonly externalChatId: string
  readonly threadId: string
  readonly sender: {
    readonly externalUserId: string
    readonly unionId?: string
    readonly staffId?: string
  }
  readonly messageId: string
  readonly text: string
  readonly mentionedBot: boolean
  readonly replyHandle?: ReplyHandle
  readonly cardAction?: {
    readonly approvalId: string
    readonly action: 'approve' | 'deny' | 'resume' | 'cancel' | 'answer'
    readonly note?: string
  }
  readonly attachments?: readonly CanonicalInboundAttachment[]
  readonly occurredAt: number
}

export type ApprovalActionName = 'approve' | 'deny' | 'answer' | 'resume' | 'cancel'

export type SemanticOutboundEnvelope =
  | { readonly kind: 'ack'; readonly text: string; readonly streamKey?: string; readonly notifyNonStreaming?: boolean }
  | {
      readonly kind: 'progress'
      readonly title: string
      readonly body: string
      readonly streamKey?: string
      readonly done: boolean
      readonly notifyNonStreaming?: boolean
    }
  | {
      readonly kind: 'approval' | 'takeover'
      readonly approvalId: string
      readonly shortCode: string
      readonly title: string
      readonly body: string
      readonly actionUrl: string
      readonly allowedActions: readonly ApprovalActionName[]
      readonly hideShortCodeHints?: boolean
    }
  | { readonly kind: 'run_result'; readonly title: string; readonly body: string; readonly actionUrl: string; readonly status: string; readonly streamKey?: string }
  | { readonly kind: 'notice'; readonly title: string; readonly body: string; readonly actionUrl?: string }
  | {
      readonly kind: 'attachment'
      readonly fileName: string
      readonly mimeType: string
      readonly mediaKind: 'image' | 'file'
      readonly sizeBytes: number
      readonly dataBase64?: string
      readonly artifactId?: string
      readonly caption?: string
    }

export interface DeliveryOutcome {
  readonly outcome: 'sent' | 'retryable' | 'context_expired' | 'permanent_error'
  readonly messageId?: string
  readonly errorCode?: string
}

export interface OutboundTarget {
  readonly externalChatId: string
  readonly threadId: string
  readonly chatType?: 'p2p' | 'group'
  readonly replyHandle?: ReplyHandle
}

export function assertNever(value: never): never {
  throw new Error(`unexpected_variant:${String(value)}`)
}

export interface AccountConnection {
  deliver(target: OutboundTarget, envelope: SemanticOutboundEnvelope, signal?: AbortSignal): Promise<DeliveryOutcome>
  listGroups?(): Promise<ReadonlyArray<{ readonly chatId: string; readonly name: string }>>
  disconnect(): Promise<void>
}

export interface ProvisionSession {
  readonly sessionId: string
  readonly qrContent: string
  readonly userCode?: string
  readonly expiresAt: number
}

export type ProvisionPollResult =
  | { readonly status: 'pending' | 'scanned' }
  | { readonly status: 'expired' | 'denied'; readonly reason?: string }
  | {
      readonly status: 'confirmed'
      readonly credentials: Record<string, string>
      readonly endpoints?: Record<string, string>
      readonly externalBotId?: string
      readonly externalOwnerId?: string
      readonly meta?: Record<string, string>
    }

export interface DoctorIssue {
  readonly code: string
  readonly message: string
  readonly fixUrl?: string
}

export interface DoctorReport {
  readonly status: 'ready' | 'incomplete' | 'error'
  readonly issues: readonly DoctorIssue[]
}

export interface ImChannelDriver {
  readonly id: string
  readonly capabilities: ImChannelCapabilities
  startProvision?(opts: { readonly label?: string; readonly product?: string; readonly endpoints?: Record<string, string> }): Promise<ProvisionSession>
  pollProvision?(sessionId: string): Promise<ProvisionPollResult>
  connect(account: {
    readonly accountId: string
    readonly credentials: Record<string, string>
    readonly cursor?: Record<string, string>
    readonly endpoints?: Record<string, string>
  }, handlers: {
    onInbound(event: CanonicalInboundEvent): Promise<void>
    onCursor(cursor: Record<string, string>): void
    onStatus(status: 'connecting' | 'connected' | 'disconnected' | 'error', detail?: string): void
  }): Promise<AccountConnection>
  doctor(credentials: Record<string, string>, endpoints?: Record<string, string>): Promise<DoctorReport>
}
