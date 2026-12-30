import type { AppAuthGuards } from './app-auth-guards.ts'
import type { ApprovalActor, ApprovalStore } from './approval-store.ts'
import type { Auth } from './auth.ts'
import type { AutomationStore } from './automation-store.ts'
import type { createBrowserGateway } from './browser-gateway.ts'
import type { ClientReleaseStore } from './client-releases.ts'
import type { Composer } from './compose.ts'
import type { ServerConfig } from './config.ts'
import type { Sealer } from './crypto.ts'
import type { createRevisionNotifier, Db } from './db.ts'
import type { createDownloadLimiter } from './download-throttle.ts'
import type { Context } from './http.ts'
import type { IdentityManager } from './identity-settings.ts'
import type { createImIdentityResolver, ImDispatch, ImOutbound, ImStore } from './im/index.ts'
import type { createKnowledgeStore } from './knowledge-store.ts'
import type { Market } from './market.ts'
import type { Metering } from './metering.ts'
import type { RuntimePackStore } from './runtime-packs.ts'
import type { SecurityStore } from './security-store.ts'
import type { Store, User } from './store.ts'
import type { WebProxy } from './web-proxy.ts'
import type { WebWorkspaceStore } from './web-workspace-store.ts'
import type { WorkspaceLifecycle } from './workspace-lifecycle.ts'
import type { ImGatewayClient } from '@dsmatrix/im-gateway/client'
import type { OrchestratorClient } from '@dsmatrix/orchestrator/client'
import type { ImProvider } from '@dsmatrix/protocol'
import type { IncomingMessage, ServerResponse } from 'node:http'

export interface ImProvisionOwner {
  readonly scope: 'user' | 'tenant'
  readonly ownerUserId: string
  readonly provider: ImProvider
  readonly label: string
  readonly endpoints?: Record<string, string>
  readonly expiresAt: number
}

export interface AppContext {
  readonly config: ServerConfig
  readonly db: Db
  readonly fetchImpl: typeof fetch
  readonly sealer: Sealer
  readonly revisionNotifier: ReturnType<typeof createRevisionNotifier>
  readonly store: Store
  readonly auth: Auth
  readonly market: Market
  readonly runtimePacks: RuntimePackStore
  readonly clientReleases: ClientReleaseStore
  readonly downloadLimiter: ReturnType<typeof createDownloadLimiter>
  readonly downloadPortalDefaults: { maxConcurrent: number; rateLimitMbPerSec: number; totalRateLimitMbPerSec: number }
  readonly sendDownloadPortalHtml: (res: ServerResponse, status: number, html: string) => void
  readonly knowledgeStore: ReturnType<typeof createKnowledgeStore>
  readonly securityStore: SecurityStore
  readonly metering: Metering
  readonly webWorkspaceStore: WebWorkspaceStore
  readonly orchestratorClient: OrchestratorClient | undefined
  readonly composer: Composer
  readonly browserGateway: ReturnType<typeof createBrowserGateway>
  readonly approvalStore: ApprovalStore
  readonly imStore: ImStore
  readonly imIdentityResolver: ReturnType<typeof createImIdentityResolver>
  readonly imGatewayClient: ImGatewayClient | undefined
  readonly imProvisionSessions: Map<string, ImProvisionOwner>
  readonly imProvisionPolling: Map<string, Promise<object>>
  readonly pruneImProvisionSessions: (now?: number) => void
  readonly parseAndValidateImEndpoints: (raw: unknown) => Record<string, string> | undefined
  readonly automationStore: AutomationStore
  readonly imOutbound: ImOutbound
  readonly imDispatch: ImDispatch
  readonly webProxy: WebProxy
  readonly resolvePersonApprovalActor: (person: User) => Promise<ApprovalActor>
  readonly resolveAdminSessionActor: (req: IncomingMessage) => Promise<{ actor: ApprovalActor; sessionId: string } | undefined>
  readonly runWithWorkspaceQuotaLock: <T>(work: () => Promise<T>) => Promise<T>
  readonly identity: IdentityManager
  readonly workspace: WorkspaceLifecycle
  readonly guards: AppAuthGuards
  readonly host: () => string
  readonly secureCookies: boolean
  readonly isShuttingDown: () => boolean
  readonly activeWatchWakers: Set<() => void>
  readonly activeWatchByDevice: Map<string, () => void>
  readonly getActiveWatchCount: () => number
  readonly incActiveWatchCount: () => void
  readonly decActiveWatchCount: () => void
  readonly maxWatchConcurrent: number
  readonly watchPollIntervalMs: number
  readonly signArtifactDownloadTicket: (artifactId: string, userId: string, ttlMs?: number) => { ticket: string; expiresAt: number }
  readonly verifyArtifactDownloadTicket: (token: string, expectedArtifactId: string, now?: number) => { userId: string } | undefined
  readonly finishLogin: (ctx: Context, done: Awaited<ReturnType<Auth['callback']>>, options?: { closeBootstrap?: boolean }) => Promise<void>
}
