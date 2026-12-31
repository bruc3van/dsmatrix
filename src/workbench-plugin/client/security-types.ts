import type { LocalSecurityGuardrailsView, SecurityGuardEventView, SecurityGuardPolicyView } from './types.ts'

export interface SecuritySessionAllowanceEntryView {
  target: string
  displayTarget: string
  ruleId: string
  addedAt: string
}

export interface SecuritySessionAllowancesView {
  allowedPaths: SecuritySessionAllowanceEntryView[]
  allowedHosts: SecuritySessionAllowanceEntryView[]
  rememberableByEventId: Record<string, { kind: 'path' | 'host'; target: string; displayTarget: string }>
}

export type SecuritySessionActionInput =
  | { kind: 'remember'; eventId: string }
  | { kind: 'forget'; targetKind: 'path' | 'host'; target: string }
  | { kind: 'clear' }

export interface SecurityGuardStateView {
  enterprise: boolean
  locked: boolean
  localGuardrails: LocalSecurityGuardrailsView
  effectivePolicy: SecurityGuardPolicyView
  gatewayDlpSummary: { enabled: boolean; action: 'audit' | 'redact' | 'block' } | null
  recentEvents: SecurityGuardEventView[]
  sessionAllowances?: SecuritySessionAllowancesView
  restartRequired?: boolean
}
