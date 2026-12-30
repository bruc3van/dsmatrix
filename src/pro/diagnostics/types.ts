export type DiagnosticsPrivacyLevel = 'anonymous' | 'enterprise-it'

export type DiagnosticsEventCategory =
  | 'lifecycle'
  | 'sync'
  | 'network'
  | 'plugin'
  | 'update'
  | 'runtime'
  | 'error'
  | 'ipc'

export type DiagnosticsEventLevel = 'info' | 'warn' | 'error'

export type DiagnosticsMetaValue = string | number | boolean | null

export interface DiagnosticsEvent {
  readonly at: string
  readonly seq: number
  readonly category: DiagnosticsEventCategory
  readonly level: DiagnosticsEventLevel
  readonly code: string
  readonly message: string
  readonly durationMs?: number
  readonly httpStatus?: number
  readonly requestId?: string
  readonly meta?: Record<string, DiagnosticsMetaValue>
}

export interface DiagnosticsSyncRecord {
  readonly at: string
  readonly trigger: 'auto' | 'manual' | 'watch' | 'boot'
  readonly outcome: 'applied' | 'unchanged' | 'partial' | 'failed' | 'unavailable'
  readonly durationMs: number
  readonly revision?: number
  readonly httpStatus?: number
  readonly errorCode?: string
  readonly requestId?: string
  readonly problemCount?: number
}

export interface DiagnosticsProbeResult {
  readonly target: 'local-host' | 'enterprise-server' | 'update-feed' | 'plugin-registry'
  readonly ok: boolean
  readonly skipped?: boolean
  readonly reason?: string
  readonly hostLabel?: string
  readonly proxyResolved?: string
  readonly dnsMs?: number
  readonly dnsErrorCode?: string
  readonly totalMs: number
  readonly httpStatus?: number
  readonly errorCode?: string
  readonly requestId?: string
}

export interface DiagnosticsProcessMetric {
  readonly type: string
  readonly pid: number
  readonly isHostChild?: boolean
  readonly workingSetKb?: number
  readonly privateKb?: number
  readonly cpuPercent?: number
  readonly creationTimeMs?: number
}

export interface DiagnosticsSlowOperation {
  readonly at: string
  readonly name: string
  readonly durationMs: number
}

export interface DiagnosticsPerformanceSnapshot {
  readonly collectedAt: string
  readonly uptimeSeconds: number
  readonly hostUptimeSeconds?: number
  readonly eventLoopDelayMs?: {
    readonly p50: number
    readonly p95: number
    readonly max: number
  }
  readonly mainProcessMemoryMb: {
    readonly rss: number
    readonly heapUsed: number
    readonly heapTotal: number
    readonly external: number
  }
  readonly osMemoryMb: {
    readonly total: number
    readonly free: number
  }
  readonly cpuCount: number
  readonly processes: DiagnosticsProcessMetric[]
  readonly slowOperations: DiagnosticsSlowOperation[]
  readonly disk: {
    readonly dataDirFreeMb?: number
    readonly dataDirTotalMb?: number
    readonly dataDirWritable: boolean
    readonly subdirsMb: Record<string, number>
  }
}

export interface DiagnosticsKnowledgeSpaceSummary {
  readonly idHash: string
  readonly manifestRevision: number
  readonly fileCount: number
  readonly totalBytes: number
  readonly pendingDeletes: number
}

export interface DiagnosticsKnowledgeSummary {
  readonly enabled: boolean
  readonly wipePending: boolean
  readonly dirPresent: boolean
  readonly dirWritable?: boolean
  readonly desiredSpaceCount: number
  readonly ledgerSpaceCount: number
  readonly totalFiles: number
  readonly totalBytes: number
  readonly objectsBytes: number
  readonly pendingDeleteCount: number
  readonly spaces: DiagnosticsKnowledgeSpaceSummary[]
}

export interface DiagnosticsCrashSummary {
  readonly count: number
  readonly latestAt?: string
  readonly latestSource?: string
  readonly latestHeadline?: string
  readonly files: Array<{
    readonly name: string
    readonly bytes: number
    readonly mtimeIso: string
  }>
}

export interface DiagnosticsPluginOpItem {
  readonly at?: string
  readonly action?: string
  readonly target?: string
  readonly ok?: boolean
  readonly durationMs?: number
  readonly errorCode?: string
}

export interface DiagnosticsPluginOpsSummary {
  readonly count: number
  readonly failedCount: number
  readonly recent: DiagnosticsPluginOpItem[]
}

export interface DiagnosticsSecurityAuditSummary {
  readonly fileCount: number
  readonly eventCount: number
  readonly byAction: Record<string, number>
  readonly latestEventId?: string
  readonly latestAt?: string
}

export type RedactionCategory =
  | 'secret'
  | 'path'
  | 'identity'
  | 'privateHost'
  | 'urlParam'
  | 'truncated'

export interface RedactionReport {
  readonly privacyLevel: DiagnosticsPrivacyLevel
  readonly totalRedactions: number
  readonly counts: Record<RedactionCategory, number>
  readonly excludedDataNotice: string[]
}

export interface DiagnosticsHostExitInfo {
  readonly at: string
  readonly code?: number | null
  readonly signal?: string | null
  readonly reason?: string
}

export interface DiagnosticsEnvironmentSnapshot {
  readonly desktopVersion: string
  readonly dshVersion: string | null
  readonly electronVersion?: string
  readonly chromeVersion?: string
  readonly nodeVersion: string
  readonly platform: string
  readonly osRelease: string
  readonly osArch: string
  readonly packaged: boolean
  readonly locale: string
  readonly timezone: string
  readonly mode: 'personal' | 'enterprise'
  readonly dshHomeOverridden: boolean
  readonly linuxSandboxFallback?: 'appimage-userns'
  readonly envFlags: {
    readonly httpProxy?: string
    readonly httpsProxy?: string
    readonly noProxySet: boolean
    readonly nodeExtraCaCertsSet: boolean
    readonly dshHomeSet: boolean
  }
  readonly lifecycle: {
    readonly startedAt: string
    readonly hostSpawnCount: number
    readonly hostPid?: number
    readonly lastHostExit?: DiagnosticsHostExitInfo
    readonly milestonesMs: Record<string, number>
  }
}

export interface DiagnosticsNetworkSnapshot {
  readonly proxyMode: string
  readonly proxyUrl?: string
  readonly resolvedSystemProxy?: string
  readonly proxyRestartRequired: boolean
  readonly pluginRegistryMode: string
  readonly pluginRegistryUrl?: string
  readonly pluginRegistryRestartRequired: boolean
  readonly tlsCa: {
    readonly configured: boolean
    readonly source?: string
  }
  readonly updater: {
    readonly phase: string
    readonly availableVersion?: string
    readonly failure?: string
    readonly error?: string
    readonly mandatory?: boolean
  }
  readonly probesIncluded: boolean
  readonly probes: DiagnosticsProbeResult[]
}

export interface DiagnosticsSnapshot {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly privacyLevel: DiagnosticsPrivacyLevel
  readonly health: {
    readonly overall: 'ok' | 'warn' | 'error'
    readonly highlights: string[]
  }
  readonly environment: DiagnosticsEnvironmentSnapshot
  readonly network: DiagnosticsNetworkSnapshot
  readonly enterprise: Record<string, unknown> | null
  readonly syncHistory: DiagnosticsSyncRecord[]
  readonly knowledge: DiagnosticsKnowledgeSummary
  readonly agentRuntime: Record<string, unknown> | null
  readonly denialsSummary: Record<string, number>
  readonly securityAudit?: DiagnosticsSecurityAuditSummary
  readonly permissions: Record<string, string> | null
  readonly performance: DiagnosticsPerformanceSnapshot
  readonly crashes: DiagnosticsCrashSummary
  readonly pluginOperations: DiagnosticsPluginOpsSummary
  readonly recentEvents: DiagnosticsEvent[]
  readonly lastRequestId?: string
  readonly redaction: RedactionReport
}

export interface DiagnosticsRequestOptions {
  readonly privacyLevel?: DiagnosticsPrivacyLevel
  readonly includeProbes?: boolean
}

export interface DiagnosticsProbeSummary {
  readonly total: number
  readonly ok: number
  readonly failed: number
  readonly skipped: number
}

export interface DiagnosticsPreviewResult {
  readonly ok: boolean
  readonly summary: string
  readonly privacyLevel: DiagnosticsPrivacyLevel
  readonly redaction: RedactionReport
  readonly probeSummary: DiagnosticsProbeSummary
  readonly error?: string
}

export interface DiagnosticsCopyResult {
  readonly ok: boolean
  readonly text?: string
  readonly privacyLevel?: DiagnosticsPrivacyLevel
  readonly redactionCount?: number
  readonly probeSummary?: DiagnosticsProbeSummary
  readonly error?: string
}

export interface DiagnosticsExportResult {
  readonly ok: boolean
  readonly cancelled?: boolean
  readonly filePath?: string
  readonly sizeBytes?: number
  readonly privacyLevel?: DiagnosticsPrivacyLevel
  readonly redactionCount?: number
  readonly error?: string
}
