import type {
  DesiredSecurityPolicy,
  LocalSecurityGuardrails,
} from './catalog.ts'

export type PtcNodeApiLockReason =
  | 'managed-runtime'
  | 'file-guardrails'
  | 'network-guardrails'
  | 'tool-deny'
  | 'explicit'

export interface EffectivePtcNodeApiLock {
  readonly enforced: boolean
  readonly impliedByOtherPolicies: boolean
  readonly reasons: readonly PtcNodeApiLockReason[]
}

export interface PtcLockSecurityLike {
  readonly disablePtcNodeApi?: boolean | undefined
  readonly files?: {
    readonly protectSensitiveRead?: boolean | undefined
    readonly protectEnvFiles?: boolean | undefined
    readonly rules?: readonly unknown[] | undefined
    readonly boundary?: { readonly mode: 'workspace' | 'allowlisted-roots' | 'host' } | undefined
  } | undefined
  readonly network?: {
    readonly egress?: {
      readonly denyDomains?: readonly string[] | undefined
      readonly allowDomains?: readonly string[] | undefined
      readonly hostnameAllowlist?: readonly string[] | undefined
      readonly allowedCidrs?: readonly string[] | undefined
      readonly remoteHttpEffect?: 'allow' | 'prompt' | 'deny' | undefined
    } | undefined
  } | undefined
}

export interface ResolvePtcNodeApiLockInput {
  readonly security?: PtcLockSecurityLike | undefined
  readonly deniedTools?: readonly string[] | undefined
  readonly denyAllMcp?: boolean | undefined
  readonly targetProfile?: 'desktop' | 'headless' | 'web' | undefined
  readonly webManaged?: boolean | undefined
}

export function resolveEffectivePtcNodeApiLock(input: ResolvePtcNodeApiLockInput): EffectivePtcNodeApiLock {
  const deniedTools = input.deniedTools ?? []
  if (deniedTools.includes('run_code')) {
    return { enforced: false, impliedByOtherPolicies: false, reasons: [] }
  }

  const security = input.security
  const managedRuntime = input.targetProfile === 'headless' || input.webManaged === true
  const fileGuardrails = security !== undefined && (
    security.files?.protectSensitiveRead !== false
    || security.files?.protectEnvFiles !== false
    || (security.files?.rules?.length ?? 0) > 0
    || (security.files?.boundary !== undefined && security.files.boundary.mode !== 'host')
  )
  const egress = security?.network?.egress
  const networkGuardrails = (egress?.denyDomains?.length ?? 0) > 0
    || (egress?.allowDomains?.length ?? 0) > 0
    || (egress?.hostnameAllowlist?.length ?? 0) > 0
    || (egress?.allowedCidrs?.length ?? 0) > 0
    || egress?.remoteHttpEffect === 'prompt'
    || egress?.remoteHttpEffect === 'deny'
  const toolDeny = input.denyAllMcp === true || deniedTools.some(item => item !== 'web_search')
  const explicit = security?.disablePtcNodeApi === true

  const reasons: PtcNodeApiLockReason[] = []
  if (managedRuntime) reasons.push('managed-runtime')
  if (fileGuardrails) reasons.push('file-guardrails')
  if (networkGuardrails) reasons.push('network-guardrails')
  if (toolDeny) reasons.push('tool-deny')
  if (explicit) reasons.push('explicit')

  const impliedByOtherPolicies = managedRuntime || fileGuardrails || networkGuardrails || toolDeny
  return {
    enforced: explicit || impliedByOtherPolicies,
    impliedByOtherPolicies,
    reasons,
  }
}

export function localGuardrailsToPolicy(local: LocalSecurityGuardrails): DesiredSecurityPolicy {
  return {
    locked: false,
    disablePtcNodeApi: local.protectSensitiveRead || local.protectEnvFiles || local.promptRemotePlaintextHttp,
    files: {
      protectSensitiveRead: local.protectSensitiveRead,
      protectEnvFiles: local.protectEnvFiles,
    },
    commands: {
      enabled: local.blockDangerousCommands,
      categories: local.blockDangerousCommands
        ? {
            'destructive-fs': { effect: 'deny', onNonInteractive: 'deny' },
            'remote-pipe-exec': { effect: 'deny', onNonInteractive: 'deny' },
            'credential-path-access': { effect: 'prompt', onNonInteractive: 'deny' },
            'script-proxy-encoded': { effect: 'prompt', onNonInteractive: 'allow' },
            'persistence-schedule': { effect: 'prompt', onNonInteractive: 'allow' },
            'privilege-system-config': { effect: 'prompt', onNonInteractive: 'allow' },
          }
        : {},
    },
    network: {
      egress: {
        allowIntranetHttp: true,
        intranetSuffixes: ['.local', '.internal', '.corp', '.lan', '.intranet'],
        remoteHttpEffect: local.promptRemotePlaintextHttp ? 'prompt' : 'allow',
        onNonInteractive: local.promptRemotePlaintextHttp ? 'deny' : 'allow',
      },
    },
    dlp: {
      enabled: local.preventSecretLeakage,
      action: 'redact',
      excludePublicExamples: true,
    },
  }
}

export function localGuardrailsRequirePtcLock(local: LocalSecurityGuardrails): boolean {
  return resolveEffectivePtcNodeApiLock({
    security: localGuardrailsToPolicy(local),
  }).enforced
}

export function mergeEnterpriseAndLocalSecurity(
  enterprise: DesiredSecurityPolicy | undefined,
  local: LocalSecurityGuardrails,
): DesiredSecurityPolicy {
  if (enterprise !== undefined) return structuredClone(enterprise)
  return localGuardrailsToPolicy(local)
}
