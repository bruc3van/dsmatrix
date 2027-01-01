export interface LocalSecurityGuardrailsView {
  protectSensitiveRead: boolean
  protectEnvFiles: boolean
  blockDangerousCommands: boolean
  preventSecretLeakage: boolean
  promptRemotePlaintextHttp: boolean
}

export interface SecurityGuardEventView {
  eventId: string
  at: string
  action: 'security.blocked' | 'security.redacted' | 'security.detected' | 'security.prompted' | 'security.queue_dropped'
  ruleId: string
  category: 'file' | 'command' | 'dlp' | 'network' | 'tool' | 'mcp' | 'system'
  source: 'gateway-hard' | 'enterprise-soft' | 'personal-soft' | 'enterprise' | 'personal'
  tool?: string
  targetType?: string
  matchCount?: number
  hmacFingerprint?: string
}

export interface SecurityGuardPolicyView {
  locked?: boolean
  profile?: 'relaxed' | 'standard' | 'strict'
  disallowDangerFullAccess?: boolean
  disablePtcNodeApi?: boolean
  files?: {
    protectSensitiveRead?: boolean
    protectEnvFiles?: boolean
    boundary?: { mode: 'workspace' | 'allowlisted-roots' | 'host'; roots?: string[] }
    rules?: unknown[]
  }
  commands?: {
    enabled?: boolean
    categories?: Record<string, { effect: 'allow' | 'prompt' | 'deny' }>
    optionalHardening?: { wsl?: boolean; osascript?: boolean }
  }
  network?: {
    egress?: {
      allowDomains?: string[]
      denyDomains?: string[]
      allowIntranetHttp?: boolean
      remoteHttpEffect?: 'allow' | 'prompt' | 'deny'
    }
  }
  dlp?: {
    enabled?: boolean
    action?: 'audit' | 'redact' | 'block'
  }
  gatewayDlpSummary?: {
    enabled: boolean
    action: 'audit' | 'redact' | 'block'
  }
}

export interface SecuritySessionAllowanceEntryView {
  target: string
  displayTarget: string
  ruleId: string
  addedAt: string
}

export interface SecuritySessionAllowancesView {
  allowedPaths: SecuritySessionAllowanceEntryView[]
  allowedHosts: SecuritySessionAllowanceEntryView[]
  rememberableByEventId: Record<string, {
    kind: 'path' | 'host'
    target: string
    displayTarget: string
    workspaceDir?: string
    normalizedWorkspaceDir?: string
    isEnvRule?: boolean
  }>
}

export interface SecurityTrustedAllowancesView {
  trustedPaths: SecuritySessionAllowanceEntryView[]
  trustedWorkspaceEnvs: SecuritySessionAllowanceEntryView[]
  trustedHosts: SecuritySessionAllowanceEntryView[]
}

export interface SecurityPtcLockView {
  enforced: boolean
  impliedByOtherPolicies: boolean
  reasons: readonly ('managed-runtime' | 'file-guardrails' | 'network-guardrails' | 'tool-deny' | 'explicit')[]
}

export type SecuritySessionActionInput =
  | { kind: 'remember'; eventId: string }
  | { kind: 'trust'; eventId: string; scope?: 'exact' | 'workspace-env' }
  | { kind: 'forget'; targetKind: 'path' | 'host'; target: string }
  | { kind: 'untrust'; targetKind: 'path' | 'workspace-env' | 'host'; target: string }
  | { kind: 'clear' }
  | { kind: 'clear-trusted' }

export interface SecurityGuardStateView {
  enterprise: boolean
  locked: boolean
  localGuardrails: LocalSecurityGuardrailsView
  effectivePolicy: SecurityGuardPolicyView
  ptcNodeApiLock?: SecurityPtcLockView
  gatewayDlpSummary: { enabled: boolean; action: 'audit' | 'redact' | 'block' } | null
  recentEvents: SecurityGuardEventView[]
  sessionAllowances?: SecuritySessionAllowancesView
  trustedAllowances?: SecurityTrustedAllowancesView
  restartRequired?: boolean
}
