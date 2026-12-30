import { randomBytes, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import {
  buildBuiltinFileRules,
  buildEffectiveDlpRules,
  compileDeniedTools,
  compileDlpEngine,
  evaluateCommand,
  evaluateFileAccess,
  evaluateNetworkUrl,
  extractFileOperationsFromToolCall,
  extractLeadingCommand,
  formatBlockNotice,
  isProtectedSearchResultPath,
  isToolDeniedByCompiled,
  tokenizeShellSegments,
  type CompiledDlpEngine,
  type DesiredSecurityPolicy,
  type FileAccessRule,
  type McpToolRef,
  type SecurityControlSource,
  type ToolCapability,
  type ToolPolicySpec,
} from '@dsmatrix/security-policy'
import type { PolicyConfig } from '../../../pro/enterprise/policy-plugin.ts'
import { createLocalSecurityAuditLogger, type LocalSecurityAuditLogger } from './audit-log.ts'
import { createHostSecurityPolicyStore, type HostSecurityPolicyStore } from './policy-store.ts'

interface ContentBlock {
  type: string
  text?: string
  [key: string]: unknown
}

interface ToolExecutionLike {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: {
    readonly session?: unknown
    readonly workingDirectory?: string
    readonly cwd?: string
    readonly ctx?: {
      readonly workingDirectory?: { get?(session?: unknown): string | undefined }
      readonly tools?: { restrict(filter: { deny: string[] }): () => void }
    }
  }
  readonly parent?: unknown
  readonly signal?: AbortSignal
}

interface ToolExecutionResultLike {
  readonly content: ContentBlock[]
  readonly isError: boolean
  readonly value?: unknown
}

type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: Record<string, unknown> }
  | { kind: 'ask'; reason: string; displayReason?: { en: string; zh?: string }; info?: Record<string, unknown> }

type PostToolDecisionLike =
  | { kind: 'accept'; content?: ContentBlock[]; value?: unknown; additionalContexts?: unknown[] }
  | { kind: 'block'; feedback: ContentBlock[]; info?: Record<string, unknown>; additionalContexts?: unknown[] }

interface ApprovalServiceLike {
  config?: { policy?: 'ask' | 'never' }
  overrideOf?(session: unknown): 'ask' | 'never' | null | undefined
}

interface WorkingDirectoryServiceLike {
  get?(session?: unknown): string | undefined
  resolve?(session?: unknown): string | undefined
}

interface GuardToolsServiceLike {
  guard(fn: (execution: Readonly<{ name: string }>) => string | undefined): () => void
  restrict?(filter: { deny: string[] }): () => void
}

export interface SecurityGuardContext {
  tools?: GuardToolsServiceLike
  workingDirectory?: WorkingDirectoryServiceLike
  get?(name: string): unknown
  effect?(cb: () => void | (() => void)): unknown
  on?(event: string, listener: (...args: unknown[]) => unknown, options?: { global?: boolean }): unknown
  inject?(services: string[], callback: (child: SecurityGuardContext & { effect(cb: () => () => void): void }) => void): void
}

const UNMASKABLE = new Set(['run_code'])

function newSecurityEventId(): string {
  return `sec_${randomBytes(6).toString('hex')}`
}

function buildAdditionalContextNotice(summary: string, text: string): Record<string, unknown> {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'dsmatrix-security',
      form: 'notice',
      summary,
    },
  }
}

const REDACTION_GUIDANCE_TEXT =
  'Security guardrail notice: One or more sensitive credentials or protected paths were redacted (`[REDACTED:...]`) or filtered from the tool output by policy. '
  + 'Do NOT retry reading the original secret via other tools or commands, and do NOT write any `[REDACTED:...]` placeholder back into local files.'

function parseStringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && v !== '') : []
}

function parseDenyMcp(raw: unknown): McpToolRef[] {
  if (!Array.isArray(raw)) return []
  const out: McpToolRef[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec['server'] !== 'string' || rec['server'] === '') continue
    out.push(typeof rec['tool'] === 'string' && rec['tool'] !== '' ? { server: rec['server'], tool: rec['tool'] } : { server: rec['server'] })
  }
  return out
}

function parseToolPolicy(config: PolicyConfig | undefined): ToolPolicySpec {
  return {
    deny: parseStringArray(config?.deny),
    denyCapabilities: parseStringArray(config?.denyCapabilities) as ToolCapability[],
    denyMcp: parseDenyMcp(config?.denyMcp),
    ...(typeof config?.message === 'string' && config.message.trim() !== '' ? { message: config.message.trim() } : {}),
  }
}

function resolveWorkspaceDir(ctx: SecurityGuardContext, exec: ToolExecutionLike): string {
  const session = exec.agent?.session
  const wdService = (ctx.get?.('workingDirectory') ?? ctx.workingDirectory) as WorkingDirectoryServiceLike | undefined
  const fromService = wdService?.get?.(session) ?? wdService?.resolve?.(session)
  if (typeof fromService === 'string' && fromService.trim() !== '') return fromService
  const fromAgent = exec.agent?.workingDirectory ?? exec.agent?.cwd
  if (typeof fromAgent === 'string' && fromAgent.trim() !== '') return fromAgent
  return process.cwd()
}

function resolveEffectiveApproval(ctx: SecurityGuardContext, session: unknown): 'ask' | 'never' {
  const approval = ctx.get?.('approval') as ApprovalServiceLike | undefined
  const override = session !== undefined ? approval?.overrideOf?.(session) : undefined
  if (override === 'ask' || override === 'never') return override
  return approval?.config?.policy === 'never' ? 'never' : 'ask'
}

function hasImageBlocks(content: readonly ContentBlock[] | undefined): boolean {
  return Array.isArray(content) && content.some(block => block.type === 'image')
}

interface DlpScanStats {
  changed: boolean
  matchCount: number
  blocked: boolean
  hasHighConfidence: boolean
  hitRuleId?: string
  hitRuleName?: string
  hmacFingerprint?: string
}

function redactContentBlocks(
  content: readonly ContentBlock[],
  engine: CompiledDlpEngine,
  hmacKey: string,
  excludePublicExamples: boolean,
): { nextContent: ContentBlock[]; changed: boolean; hitRuleId?: string; hitRuleName?: string; matchCount: number; blocked: boolean; hmacFingerprint?: string } {
  let changed = false
  let matchCount = 0
  let blocked = false
  let hitRuleId: string | undefined
  let hitRuleName: string | undefined
  let hmacFingerprint: string | undefined

  const nextContent = content.map((block) => {
    const scanField = (text: string): string => {
      if (text.length === 0) return text
      const scan = engine.scanText(text, { hmacKey, excludePublicExamples })
      if (scan.matches.length === 0) return text
      matchCount += scan.matches.length
      const first = scan.matches[0]
      if (hitRuleId === undefined && first !== undefined) {
        hitRuleId = first.ruleId
        hitRuleName = first.ruleName
        hmacFingerprint = first.hmacFingerprint
      }
      if (scan.blockedRuleIds.length > 0) blocked = true
      if (scan.redactedText !== text) {
        changed = true
        return scan.redactedText
      }
      return text
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      const cleaned = scanField(block.text)
      return cleaned !== block.text ? { ...block, text: cleaned } : block
    }
    if (block.type === 'resource' && block['resource'] !== null && typeof block['resource'] === 'object' && !Array.isArray(block['resource'])) {
      const resObj = block['resource'] as Record<string, unknown>
      let resChanged = false
      const nextRes = { ...resObj }
      for (const field of ['text', 'uri'] as const) {
        if (typeof nextRes[field] === 'string') {
          const cleaned = scanField(nextRes[field])
          if (cleaned !== nextRes[field]) { nextRes[field] = cleaned; resChanged = true }
        }
      }
      return resChanged ? { ...block, resource: nextRes } : block
    }
    if (block.type === 'resource_link') {
      let linkChanged = false
      const nextBlock = { ...block }
      for (const field of ['uri', 'name', 'description'] as const) {
        if (typeof nextBlock[field] === 'string') {
          const cleaned = scanField(nextBlock[field])
          if (cleaned !== nextBlock[field]) { nextBlock[field] = cleaned; linkChanged = true }
        }
      }
      return linkChanged ? nextBlock : block
    }
    return block
  })

  return { nextContent, changed, hitRuleId, hitRuleName, matchCount, blocked, hmacFingerprint }
}

function deepRedactStrings(
  input: unknown,
  engine: CompiledDlpEngine,
  hmacKey: string,
  excludePublicExamples: boolean,
  stats: DlpScanStats,
  depth = 0,
): unknown {
  if (depth > 16 || input === null || input === undefined) return input
  if (typeof input === 'string') {
    if (input.length === 0) return input
    const scan = engine.scanText(input, { hmacKey, excludePublicExamples })
    if (scan.matches.length === 0) return input
    stats.matchCount += scan.matches.length
    if (scan.matches.some(m => m.confidence === 'high')) stats.hasHighConfidence = true
    const first = scan.matches[0]
    if (stats.hitRuleId === undefined && first !== undefined) {
      stats.hitRuleId = first.ruleId
      stats.hitRuleName = first.ruleName
      stats.hmacFingerprint = first.hmacFingerprint
    }
    if (scan.blockedRuleIds.length > 0) stats.blocked = true
    if (scan.redactedText !== input) {
      stats.changed = true
      return scan.redactedText
    }
    return input
  }
  if (Array.isArray(input)) {
    return input.map(item => deepRedactStrings(item, engine, hmacKey, excludePublicExamples, stats, depth + 1))
  }
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'data' && obj['type'] === 'image') {
        out[k] = v
        continue
      }
      out[k] = deepRedactStrings(v, engine, hmacKey, excludePublicExamples, stats, depth + 1)
    }
    return out
  }
  return input
}

function scanObjectForDlp(
  value: unknown,
  engine: CompiledDlpEngine,
  hmacKey: string,
  excludePublicExamples: boolean,
): DlpScanStats {
  const stats: DlpScanStats = {
    changed: false,
    matchCount: 0,
    blocked: false,
    hasHighConfidence: false,
  }
  deepRedactStrings(value, engine, hmacKey, excludePublicExamples, stats)
  return stats
}

function redactMultilineTexts(
  texts: readonly string[],
  engine: CompiledDlpEngine,
  hmacKey: string,
  excludePublicExamples: boolean,
  stats: DlpScanStats,
): { nextTexts: string[]; changed: boolean } {
  if (texts.length === 0) return { nextTexts: [], changed: false }
  const joined = texts.join('\n')
  if (joined.length === 0) return { nextTexts: [...texts], changed: false }
  const scan = engine.scanText(joined, { hmacKey, excludePublicExamples })
  if (scan.matches.length === 0) return { nextTexts: [...texts], changed: false }

  stats.matchCount += scan.matches.length
  if (scan.matches.some(m => m.confidence === 'high')) stats.hasHighConfidence = true
  const first = scan.matches[0]
  if (stats.hitRuleId === undefined && first !== undefined) {
    stats.hitRuleId = first.ruleId
    stats.hitRuleName = first.ruleName
    stats.hmacFingerprint = first.hmacFingerprint
  }
  if (scan.blockedRuleIds.length > 0) stats.blocked = true

  const actionMatches = scan.matches.filter(m => m.action === 'redact' || m.action === 'block')
  if (actionMatches.length === 0) {
    return { nextTexts: [...texts], changed: false }
  }

  const lineStarts: number[] = []
  const lineEnds: number[] = []
  let offset = 0
  for (const t of texts) {
    lineStarts.push(offset)
    offset += t.length
    lineEnds.push(offset)
    offset += 1 // '\n'
  }

  const nextTexts = [...texts]
  // Apply replacements from end to start so earlier offsets remain valid within each line.
  for (let mIdx = actionMatches.length - 1; mIdx >= 0; mIdx -= 1) {
    const match = actionMatches[mIdx]
    if (match === undefined) continue
    let firstAffected = -1
    for (let i = 0; i < texts.length; i += 1) {
      const start = lineStarts[i] ?? 0
      const end = lineEnds[i] ?? 0
      if (match.secretEnd <= start || match.secretStart >= end) continue
      const localStart = Math.max(0, match.secretStart - start)
      const localEnd = Math.min(end - start, match.secretEnd - start)
      const cur = nextTexts[i] ?? ''
      const replacement = firstAffected === -1 ? match.placeholder : ''
      if (firstAffected === -1) firstAffected = i
      nextTexts[i] = cur.slice(0, localStart) + replacement + cur.slice(localEnd)
    }
  }

  const changed = nextTexts.some((t, i) => t !== texts[i])
  if (changed) stats.changed = true
  return { nextTexts, changed }
}

function mergeDlpStats(target: DlpScanStats, incoming: DlpScanStats): void {
  target.matchCount += incoming.matchCount
  if (incoming.changed) target.changed = true
  if (incoming.blocked) target.blocked = true
  if (incoming.hasHighConfidence) target.hasHighConfidence = true
  if (target.hitRuleId === undefined && incoming.hitRuleId !== undefined) {
    target.hitRuleId = incoming.hitRuleId
    target.hitRuleName = incoming.hitRuleName
    target.hmacFingerprint = incoming.hmacFingerprint
  }
}

export interface SecurityGuardRuntime {
  readonly policyStore: HostSecurityPolicyStore
  readonly auditLogger: LocalSecurityAuditLogger
  dispose(): void
}

export function applySecurityGuard(
  ctx: SecurityGuardContext,
  config: PolicyConfig | undefined,
  options: { homeDir?: string; pollIntervalMs?: number } = {},
): SecurityGuardRuntime | undefined {
  const clientHome = typeof config?.clientHome === 'string' && config.clientHome.trim() !== ''
    ? config.clientHome.trim()
    : undefined
  if (clientHome === undefined) return undefined

  const enterprise = config?.enterprise === true
  const homeDir = options.homeDir ?? homedir()
  const enterprisePolicy = config?.security !== null && typeof config?.security === 'object' && !Array.isArray(config?.security)
    ? config.security as DesiredSecurityPolicy
    : undefined
  const enterpriseLogPath = enterprise && typeof config?.log === 'string' && config.log.trim() !== ''
    ? config.log.trim()
    : undefined

  const policyStore = createHostSecurityPolicyStore({
    clientHome,
    enterprise,
    ...(enterprisePolicy !== undefined ? { enterprisePolicy } : {}),
    ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
  })
  const auditLogger = createLocalSecurityAuditLogger({
    clientHome,
    ...(enterpriseLogPath !== undefined ? { enterpriseLogPath } : {}),
  })

  const managedMcps = parseStringArray(config?.managedMcps)
  const toolPolicy = parseToolPolicy(config)
  const compiledDeny = compileDeniedTools(toolPolicy, managedMcps)
  const source: SecurityControlSource = enterprise ? 'enterprise-soft' : 'personal-soft'

  let activeFileRules: FileAccessRule[] = []
  let activeDlpEngine: CompiledDlpEngine | undefined

  const compileRuntimeState = (): void => {
    const policy = policyStore.getEffectivePolicy()
    activeFileRules = buildBuiltinFileRules(policy.files)
    if (policy.dlp?.enabled !== false) {
      const action = policy.dlp?.action ?? 'redact'
      activeDlpEngine = compileDlpEngine(buildEffectiveDlpRules({
        enabled: true,
        action,
        excludePublicExamples: policy.dlp?.excludePublicExamples !== false,
        ignorePatterns: policy.dlp?.ignorePatterns ?? [],
      }))
    } else {
      activeDlpEngine = undefined
    }
  }
  compileRuntimeState()
  const unsubPolicy = policyStore.onChange(() => compileRuntimeState())
  const terminalSessions = new Map<string, { cwd: string; pendingLine: string; dirUnknown: boolean }>()
  const MAX_TERMINAL_SESSIONS = 128
  const trackTerminalSession = (id: string, entry: { cwd: string; pendingLine: string; dirUnknown: boolean }): void => {
    if (terminalSessions.has(id)) terminalSessions.delete(id)
    terminalSessions.set(id, entry)
    if (terminalSessions.size > MAX_TERMINAL_SESSIONS) {
      const oldest = terminalSessions.keys().next().value
      if (oldest !== undefined) terminalSessions.delete(oldest)
    }
  }
  ctx.effect?.(() => () => {
    unsubPolicy()
    terminalSessions.clear()
    policyStore.dispose()
  })

  const mountOnTools = (scope: SecurityGuardContext, tools: GuardToolsServiceLike): void => {
    // 1. Mask denied tools on every agent creation WITHOUT tools.get() pre-filtering (supports PTC root & async MCP).
    const maskable = [...compiledDeny.exact].filter(item => !UNMASKABLE.has(item))
    if (maskable.length > 0) {
      scope.on?.('agent/created', (rawPayload: unknown) => {
        const payload = rawPayload as { agent?: { ctx?: { tools?: { restrict(f: { deny: string[] }): () => void } } } } | undefined
        try {
          payload?.agent?.ctx?.tools?.restrict({ deny: maskable })
        } catch (_restrictErr) {
          // Scope-local own tools are still blocked by tools.guard below.
        }
        return undefined
      }, { global: true })
    }

    // 2. Monotonic guard backstop covering run_code, own-layer tools, and dynamic mcp__* tools.
    if (compiledDeny.exact.size > 0 || compiledDeny.prefixes.length > 0 || compiledDeny.denyAllMcp) {
      tools.guard((execution) => {
        if (!isToolDeniedByCompiled(compiledDeny, execution.name)) return undefined
        const eventId = newSecurityEventId()
        const notice = formatBlockNotice({
          source,
          ruleNameZh: `工具禁用策略（${execution.name}）`,
          ruleNameEn: `Tool Deny Policy (${execution.name})`,
          adviceZh: toolPolicy.message ?? '该工具已被安全策略禁用，请勿重试。',
          adviceEn: toolPolicy.message ?? 'This tool is disabled by policy; do not retry.',
          eventId,
        })
        auditLogger.record({
          eventId,
          at: new Date().toISOString(),
          action: 'security.blocked',
          source,
          ruleId: `tool.deny.${execution.name}`,
          ruleNameZh: `工具禁用策略（${execution.name}）`,
          ruleNameEn: `Tool Deny Policy (${execution.name})`,
          category: 'tool',
          tool: execution.name,
        })
        return notice.combined
      })
    }

    // 3. tools/pre-execute waterfall: files, shell commands, web_fetch network, and arguments DLP.
    scope.on?.('tools/pre-execute', async (rawExec: unknown, rawNext: unknown): Promise<PreToolDecisionLike> => {
      const exec = rawExec as ToolExecutionLike
      const next = rawNext as () => Promise<PreToolDecisionLike>
      const policy = policyStore.getEffectivePolicy()
      const workspaceDir = resolveWorkspaceDir(scope, exec)
      const session = exec.agent?.session
      const effectiveApproval = resolveEffectiveApproval(scope, session)

      const resolveEffect = (decision: {
        effect: 'allow' | 'prompt' | 'deny'
        ruleId: string
        ruleNameZh: string
        ruleNameEn: string
        category: string
        adviceZh: string
        adviceEn: string
        onNonInteractive: 'deny' | 'allow'
        targetType?: string
      }): PreToolDecisionLike | undefined => {
        if (decision.effect === 'allow') return undefined
        const eventId = newSecurityEventId()
        const notice = formatBlockNotice({
          source,
          ruleNameZh: decision.ruleNameZh,
          ruleNameEn: decision.ruleNameEn,
          adviceZh: decision.adviceZh,
          adviceEn: decision.adviceEn,
          eventId,
        })

        if (decision.effect === 'deny') {
          auditLogger.record({
            eventId,
            at: new Date().toISOString(),
            action: 'security.blocked',
            source,
            ruleId: decision.ruleId,
            ruleNameZh: decision.ruleNameZh,
            ruleNameEn: decision.ruleNameEn,
            category: decision.category,
            tool: exec.name,
            ...(decision.targetType !== undefined ? { targetType: decision.targetType } : {}),
          })
          return { kind: 'deny', reason: notice.combined, info: { eventId, ruleId: decision.ruleId } }
        }

        // effect === 'prompt'
        if (effectiveApproval === 'never') {
          if (decision.onNonInteractive === 'allow') {
            auditLogger.record({
              eventId,
              at: new Date().toISOString(),
              action: 'security.prompted',
              source,
              ruleId: decision.ruleId,
              ruleNameZh: decision.ruleNameZh,
              ruleNameEn: decision.ruleNameEn,
              category: decision.category,
              tool: exec.name,
              ...(decision.targetType !== undefined ? { targetType: decision.targetType } : {}),
            })
            return undefined
          }
          auditLogger.record({
            eventId,
            at: new Date().toISOString(),
            action: 'security.blocked',
            source,
            ruleId: decision.ruleId,
            ruleNameZh: decision.ruleNameZh,
            ruleNameEn: decision.ruleNameEn,
            category: decision.category,
            tool: exec.name,
            ...(decision.targetType !== undefined ? { targetType: decision.targetType } : {}),
          })
          return { kind: 'deny', reason: notice.combined, info: { eventId, ruleId: decision.ruleId } }
        }

        auditLogger.record({
          eventId,
          at: new Date().toISOString(),
          action: 'security.prompted',
          source,
          ruleId: decision.ruleId,
          ruleNameZh: decision.ruleNameZh,
          ruleNameEn: decision.ruleNameEn,
          category: decision.category,
          tool: exec.name,
          ...(decision.targetType !== undefined ? { targetType: decision.targetType } : {}),
        })
        return {
          kind: 'ask',
          reason: notice.combined,
          displayReason: { zh: notice.zh, en: notice.en },
          info: { eventId, ruleId: decision.ruleId },
        }
      }

      // 3a. Tool denial check (early fast-path before other evaluations)
      if (isToolDeniedByCompiled(compiledDeny, exec.name)) {
        const res = resolveEffect({
          effect: 'deny',
          ruleId: `tool.deny.${exec.name}`,
          ruleNameZh: `工具禁用策略（${exec.name}）`,
          ruleNameEn: `Tool Deny Policy (${exec.name})`,
          category: 'tool',
          adviceZh: toolPolicy.message ?? '该工具已被安全策略禁用，请勿重试。',
          adviceEn: toolPolicy.message ?? 'This tool is disabled by policy; do not retry.',
          onNonInteractive: 'deny',
        })
        if (res !== undefined) return res
      }

      // 3b. File operations & search boundary check
      const fileOps = extractFileOperationsFromToolCall(exec.name, exec.arguments, workspaceDir)
      for (const op of fileOps) {
        const evalRes = evaluateFileAccess(op, activeFileRules, {
          workspaceDir,
          homeDir,
          clientHome,
          ...(policy.files?.boundary !== undefined ? { boundary: policy.files.boundary } : {}),
        })
        const mapped = resolveEffect({
          effect: evalRes.effect,
          ruleId: evalRes.ruleId,
          ruleNameZh: evalRes.ruleNameZh,
          ruleNameEn: evalRes.ruleNameEn,
          category: 'file',
          adviceZh: '目标路径受敏感文件保护策略约束，请勿尝试通过其他工具读取。',
          adviceEn: 'Target path is protected by file security policy; do not attempt alternate access.',
          onNonInteractive: evalRes.onNonInteractive,
          targetType: `file.${op.action}`,
        })
        if (mapped !== undefined) return mapped
      }

      // 3c. Shell command classification (bash / pwsh / persistent terminal)
      if (exec.name === 'bash' || exec.name === 'pwsh') {
        const argObj = exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
          ? exec.arguments as Record<string, unknown>
          : undefined
        const rawWorkdir = typeof argObj?.['workdir'] === 'string' && argObj['workdir'].trim() !== ''
          ? argObj['workdir'].trim()
          : undefined
        let commandBaseDir: string | undefined
        if (rawWorkdir !== undefined) {
          const workdirEval = evaluateFileAccess(
            { rawPath: rawWorkdir, action: 'read', toolName: exec.name },
            activeFileRules,
            {
              workspaceDir,
              homeDir,
              clientHome,
              ...(policy.files?.boundary !== undefined ? { boundary: policy.files.boundary } : {}),
            },
          )
          const workdirMapped = resolveEffect({
            effect: workdirEval.effect,
            ruleId: workdirEval.ruleId,
            ruleNameZh: workdirEval.ruleNameZh,
            ruleNameEn: workdirEval.ruleNameEn,
            category: 'file',
            adviceZh: '命令工作目录受安全策略限制，请在受允许的目录内执行。',
            adviceEn: 'Command working directory is restricted by file security policy.',
            onNonInteractive: workdirEval.onNonInteractive,
            targetType: 'command.workdir',
          })
          if (workdirMapped !== undefined) return workdirMapped
          commandBaseDir = workdirEval.resolvedPath
        }
        const commandText = typeof argObj?.['command'] === 'string'
          ? argObj['command']
          : typeof argObj?.['script'] === 'string'
            ? argObj['script']
            : ''
        if (commandText.trim() !== '') {
          const cmdRes = evaluateCommand(commandText, policy.commands, activeFileRules, {
            workspaceDir,
            ...(commandBaseDir !== undefined ? { baseDir: commandBaseDir } : {}),
            homeDir,
            clientHome,
            ...(policy.files?.boundary !== undefined ? { boundary: policy.files.boundary } : {}),
          })
          const mapped = resolveEffect({
            effect: cmdRes.effect,
            ruleId: cmdRes.ruleId,
            ruleNameZh: cmdRes.ruleNameZh,
            ruleNameEn: cmdRes.ruleNameEn,
            category: 'command',
            adviceZh: '请改用安全的替代命令，或在获得用户明确确认后执行。',
            adviceEn: 'Use a safer command or obtain explicit user confirmation before executing.',
            onNonInteractive: cmdRes.onNonInteractive,
            targetType: cmdRes.category ?? 'command',
          })
          if (mapped !== undefined) return mapped
        }
      } else if (exec.name === 'terminal_open') {
        const argObj = exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
          ? exec.arguments as Record<string, unknown>
          : undefined
        const rawCwd = typeof argObj?.['cwd'] === 'string' && argObj['cwd'].trim() !== ''
          ? argObj['cwd'].trim()
          : undefined
        if (rawCwd !== undefined) {
          const cwdEval = evaluateFileAccess(
            { rawPath: rawCwd, action: 'read', toolName: exec.name },
            activeFileRules,
            {
              workspaceDir,
              homeDir,
              clientHome,
              ...(policy.files?.boundary !== undefined ? { boundary: policy.files.boundary } : {}),
            },
          )
          const cwdMapped = resolveEffect({
            effect: cwdEval.effect,
            ruleId: cwdEval.ruleId,
            ruleNameZh: cwdEval.ruleNameZh,
            ruleNameEn: cwdEval.ruleNameEn,
            category: 'file',
            adviceZh: '终端工作目录受安全策略限制，请在受允许的目录内打开终端。',
            adviceEn: 'Terminal working directory is restricted by file security policy.',
            onNonInteractive: cwdEval.onNonInteractive,
            targetType: 'terminal.cwd',
          })
          if (cwdMapped !== undefined) return cwdMapped
        }
        const termId = typeof argObj?.['sessionId'] === 'string' && argObj['sessionId'].trim() !== ''
          ? argObj['sessionId'].trim()
          : (typeof argObj?.['id'] === 'string' && argObj['id'].trim() !== '' ? argObj['id'].trim() : undefined)
        if (termId !== undefined) {
          trackTerminalSession(termId, {
            cwd: rawCwd !== undefined ? resolve(workspaceDir, rawCwd) : workspaceDir,
            pendingLine: '',
            dirUnknown: false,
          })
        }
      } else if (exec.name === 'terminal_send') {
        const argObj = exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
          ? exec.arguments as Record<string, unknown>
          : undefined
        const termId = typeof argObj?.['sessionId'] === 'string' && argObj['sessionId'].trim() !== ''
          ? argObj['sessionId'].trim()
          : (typeof argObj?.['id'] === 'string' && argObj['id'].trim() !== '' ? argObj['id'].trim() : '__default__')
        const state = terminalSessions.get(termId) ?? { cwd: workspaceDir, pendingLine: '', dirUnknown: false }
        const inputText = typeof argObj?.['text'] === 'string' ? argObj['text'] : ''
        const submit = argObj?.['submit'] !== false
        const hasControlChars = [...inputText].some((ch) => {
          const code = ch.charCodeAt(0)
          return code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f
        })
        const combinedText = `${state.pendingLine}${inputText}`
        if (hasControlChars && policy.commands?.enabled !== false) {
          const ctrlMapped = resolveEffect({
            effect: 'prompt',
            ruleId: 'command.terminal-control-char',
            ruleNameZh: '持久化终端包含控制字符输入',
            ruleNameEn: 'Persistent Terminal Control Characters',
            category: 'command',
            adviceZh: '包含退格或转义控制字符的终端输入无法静态安全校验，请改用单次 bash 命令或在获得确认后执行。',
            adviceEn: 'Terminal input containing backspace or escape control characters cannot be statically verified.',
            onNonInteractive: 'deny',
            targetType: 'terminal.control',
          })
          if (ctrlMapped !== undefined) return ctrlMapped
        }
        if (!submit && !inputText.includes('\n') && !inputText.includes('\r')) {
          // Buffer partial unsubmitted fragments so split dangerous commands or credential paths are evaluated before submit.
          const nextPending = combinedText.length > 8192 ? combinedText.slice(-8192) : combinedText
          if (nextPending.trim() !== '') {
            const partialRes = evaluateCommand(nextPending, policy.commands, activeFileRules, {
              workspaceDir,
              baseDir: state.cwd,
              homeDir,
              clientHome,
              ...(policy.files?.boundary !== undefined ? { boundary: policy.files.boundary } : {}),
            })
            const partialMapped = resolveEffect({
              effect: partialRes.effect,
              ruleId: partialRes.ruleId,
              ruleNameZh: partialRes.ruleNameZh,
              ruleNameEn: partialRes.ruleNameEn,
              category: 'command',
              adviceZh: '请改用安全的替代命令，或在获得用户明确确认后执行。',
              adviceEn: 'Use a safer command or obtain explicit user confirmation before executing.',
              onNonInteractive: partialRes.onNonInteractive,
              targetType: partialRes.category ?? 'terminal.command',
            })
            if (partialMapped !== undefined) return partialMapped
          }
          if (policy.commands?.enabled !== false) {
            const splitMapped = resolveEffect({
              effect: 'prompt',
              ruleId: 'command.terminal-fragment',
              ruleNameZh: '持久化终端分片未提交输入',
              ruleNameEn: 'Unsubmitted Persistent Terminal Fragment',
              category: 'command',
              adviceZh: '未提交的分片终端输入无法与后续内容独立审计，请提交完整命令行或改用单次 bash 调用。',
              adviceEn: 'Fragmented unsubmitted terminal input cannot be independently audited; submit a complete line or use bash.',
              onNonInteractive: 'deny',
              targetType: 'terminal.fragment',
            })
            if (splitMapped !== undefined) return splitMapped
          }
          trackTerminalSession(termId, { ...state, pendingLine: nextPending })
        } else {
          const textToCheck = combinedText
          const segments = tokenizeShellSegments(textToCheck)
          const hasDirChange = segments.some((seg) => {
            const info = extractLeadingCommand(seg.tokens)
            const checkCmd = (name: string): boolean => name === 'cd' || name === 'pushd' || name === 'popd'
            if (checkCmd(info.cmd)) return true
            return info.embeddedCommands.some((sub) =>
              tokenizeShellSegments(sub).some((inner) => checkCmd(extractLeadingCommand(inner.tokens).cmd)),
            )
          })
          if (state.dirUnknown && policy.commands?.enabled !== false && (policy.files?.boundary !== undefined || activeFileRules.length > 0)) {
            const driftMapped = resolveEffect({
              effect: 'prompt',
              ruleId: 'command.terminal-dir-drift',
              ruleNameZh: '持久化终端目录变更后的命令执行',
              ruleNameEn: 'Command After Persistent Terminal Directory Change',
              category: 'command',
              adviceZh: '终端会话切换过工作目录，请确认当前操作路径符合文件边界策略。',
              adviceEn: 'The persistent terminal changed working directory; confirm this command respects file boundaries.',
              onNonInteractive: 'deny',
              targetType: 'terminal.cwd_drift',
            })
            if (driftMapped !== undefined) return driftMapped
          }
          if (textToCheck.trim() !== '') {
            const cmdRes = evaluateCommand(textToCheck, policy.commands, activeFileRules, {
              workspaceDir,
              baseDir: state.cwd,
              homeDir,
              clientHome,
              ...(policy.files?.boundary !== undefined ? { boundary: policy.files.boundary } : {}),
            })
            const mapped = resolveEffect({
              effect: cmdRes.effect,
              ruleId: cmdRes.ruleId,
              ruleNameZh: cmdRes.ruleNameZh,
              ruleNameEn: cmdRes.ruleNameEn,
              category: 'command',
              adviceZh: '请改用安全的替代命令，或在获得用户明确确认后执行。',
              adviceEn: 'Use a safer command or obtain explicit user confirmation before executing.',
              onNonInteractive: cmdRes.onNonInteractive,
              targetType: cmdRes.category ?? 'terminal.command',
            })
            if (mapped !== undefined) return mapped
          }
          trackTerminalSession(termId, {
            cwd: state.cwd,
            pendingLine: '',
            dirUnknown: state.dirUnknown || hasDirChange,
          })
        }
      }

      // 3d. web_fetch network egress & plaintext HTTP policy
      if (exec.name === 'web_fetch') {
        const argObj = exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
          ? exec.arguments as Record<string, unknown>
          : undefined
        const rawUrl = typeof argObj?.['url'] === 'string' ? argObj['url'] : ''
        if (rawUrl.trim() !== '') {
          const netRes = evaluateNetworkUrl(rawUrl, policy.network?.egress)
          const mapped = resolveEffect({
            effect: netRes.effect,
            ruleId: netRes.ruleId,
            ruleNameZh: netRes.ruleNameZh,
            ruleNameEn: netRes.ruleNameEn,
            category: 'network',
            adviceZh: '请使用 HTTPS 或经允许的目标域名重试。',
            adviceEn: 'Retry with HTTPS or an allowlisted target domain.',
            onNonInteractive: netRes.onNonInteractive,
            targetType: 'network.web_fetch',
          })
          if (mapped !== undefined) return mapped
        }
      }

      // 3e. Tool arguments DLP scan (when tool sends data externally, e.g., web_fetch / web_search / mcp__*)
      if (activeDlpEngine !== undefined && (exec.name === 'web_fetch' || exec.name === 'web_search' || exec.name.startsWith('mcp__'))) {
        const argScan = scanObjectForDlp(
          exec.arguments,
          activeDlpEngine,
          policyStore.deviceHmacSalt,
          policy.dlp?.excludePublicExamples !== false,
        )
        if (argScan.matchCount > 0) {
          if (argScan.blocked || (argScan.changed && argScan.hasHighConfidence)) {
            const mapped = resolveEffect({
              effect: 'deny',
              ruleId: argScan.hitRuleId ?? 'dlp.args',
              ruleNameZh: `工具参数敏感信息防泄漏（${argScan.hitRuleName ?? 'DLP'}）`,
              ruleNameEn: `Tool Arguments DLP (${argScan.hitRuleName ?? 'DLP'})`,
              category: 'dlp',
              adviceZh: '检测到工具调用参数包含敏感凭据，请移除敏感内容后重试。',
              adviceEn: 'Sensitive credential detected in tool arguments; remove it and retry.',
              onNonInteractive: 'deny',
              targetType: 'tool.arguments',
            })
            if (mapped !== undefined) return mapped
          } else if (argScan.changed) {
            const mapped = resolveEffect({
              effect: 'prompt',
              ruleId: argScan.hitRuleId ?? 'dlp.args',
              ruleNameZh: `工具参数敏感信息防泄漏（${argScan.hitRuleName ?? 'DLP'}）`,
              ruleNameEn: `Tool Arguments DLP (${argScan.hitRuleName ?? 'DLP'})`,
              category: 'dlp',
              adviceZh: '检测到工具调用参数可能包含敏感信息，请确认是否继续外发。',
              adviceEn: 'Potential sensitive data detected in outbound tool arguments; confirm before sending.',
              onNonInteractive: 'deny',
              targetType: 'tool.arguments',
            })
            if (mapped !== undefined) return mapped
          } else {
            auditLogger.record({
              eventId: newSecurityEventId(),
              at: new Date().toISOString(),
              action: 'security.detected',
              source,
              ruleId: argScan.hitRuleId ?? 'dlp.args',
              ruleNameZh: `工具参数敏感信息审计（${argScan.hitRuleName ?? 'DLP'}）`,
              ruleNameEn: `Tool Arguments DLP Audit (${argScan.hitRuleName ?? 'DLP'})`,
              category: 'dlp',
              tool: exec.name,
              targetType: 'tool.arguments',
              matchCount: argScan.matchCount,
              ...(argScan.hmacFingerprint !== undefined ? { hmacFingerprint: argScan.hmacFingerprint } : {}),
            })
          }
        }
      }

      return next()
    })

    // 4. tools/post-execute waterfall: search result path filtering + schema-preserving DLP redaction.
    scope.on?.('tools/post-execute', async (rawExec: unknown, rawResult: unknown, rawNext: unknown): Promise<PostToolDecisionLike> => {
      const exec = rawExec as ToolExecutionLike
      const result = rawResult as Readonly<ToolExecutionResultLike>
      const next = rawNext as () => Promise<PostToolDecisionLike>
      const downstream = await next()
      if (downstream.kind === 'block') return downstream

      const policy = policyStore.getEffectivePolicy()
      const workspaceDir = resolveWorkspaceDir(scope, exec)
      const fileContext = {
        workspaceDir,
        homeDir,
        clientHome,
        ...(policy.files?.boundary !== undefined ? { boundary: policy.files.boundary } : {}),
      }
      const excludeExamples = policy.dlp?.excludePublicExamples !== false
      const hmacKey = policyStore.deviceHmacSalt

      // Error results MUST NEVER replace `value` (upstream PostToolDecision throws TypeError).
      if (result.isError) {
        if (activeDlpEngine === undefined) return downstream
        const baseContent = downstream.content ?? result.content
        const scan = redactContentBlocks(baseContent, activeDlpEngine, hmacKey, excludeExamples)
        if (scan.matchCount === 0) return downstream
        const eventId = newSecurityEventId()
        auditLogger.record({
          eventId,
          at: new Date().toISOString(),
          action: scan.blocked ? 'security.blocked' : (scan.changed ? 'security.redacted' : 'security.detected'),
          source,
          ruleId: scan.hitRuleId ?? 'dlp.error',
          ruleNameZh: `错误输出敏感信息清洗（${scan.hitRuleName ?? 'DLP'}）`,
          ruleNameEn: `Error Output DLP Redaction (${scan.hitRuleName ?? 'DLP'})`,
          category: 'dlp',
          tool: exec.name,
          targetType: 'tool.error_content',
          matchCount: scan.matchCount,
          ...(scan.hmacFingerprint !== undefined ? { hmacFingerprint: scan.hmacFingerprint } : {}),
        })
        if (!scan.blocked && !scan.changed) return downstream
        const noticeMsg = buildAdditionalContextNotice(`DLP redaction (${exec.name})`, REDACTION_GUIDANCE_TEXT)
        if (scan.blocked) {
          const notice = formatBlockNotice({
            source,
            ruleNameZh: scan.hitRuleName ?? '敏感信息防泄漏',
            ruleNameEn: scan.hitRuleName ?? 'Sensitive Data Loss Prevention',
            adviceZh: '工具错误输出包含敏感凭据已被拦截。',
            adviceEn: 'Sensitive credential in tool error output was blocked.',
            eventId,
          })
          return {
            kind: 'block',
            feedback: [{ type: 'text', text: notice.combined }],
            info: { eventId, ruleId: scan.hitRuleId },
            additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
          }
        }
        return {
          kind: 'accept',
          content: scan.nextContent,
          additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
        }
      }

      const valueSource = downstream.value !== undefined ? downstream.value : result.value
      let valueChanged = false
      let pathFilteredCount = 0
      const dlpStats: DlpScanStats = {
        changed: false,
        matchCount: 0,
        blocked: false,
        hasHighConfidence: false,
      }

      const redactStr = (text: string): string => {
        if (activeDlpEngine === undefined || text.length === 0) return text
        const scan = activeDlpEngine.scanText(text, { hmacKey, excludePublicExamples: excludeExamples })
        if (scan.matches.length === 0) return text
        dlpStats.matchCount += scan.matches.length
        if (scan.matches.some(m => m.confidence === 'high')) dlpStats.hasHighConfidence = true
        const first = scan.matches[0]
        if (dlpStats.hitRuleId === undefined && first !== undefined) {
          dlpStats.hitRuleId = first.ruleId
          dlpStats.hitRuleName = first.ruleName
          dlpStats.hmacFingerprint = first.hmacFingerprint
        }
        if (scan.blockedRuleIds.length > 0) dlpStats.blocked = true
        if (scan.redactedText !== text) {
          dlpStats.changed = true
          return scan.redactedText
        }
        return text
      }

      let nextValue: unknown = valueSource

      if (valueSource !== null && typeof valueSource === 'object' && !Array.isArray(valueSource)) {
        const valObj = valueSource as Record<string, unknown>

        // 4a. grep & glob: post-execute protected path stripping FIRST, then line redaction for grep.
        if (exec.name === 'grep' && Array.isArray(valObj['matches'])) {
          const origMatches = valObj['matches'] as Array<Record<string, unknown>>
          const keptMatches: Array<Record<string, unknown>> = []
          for (const m of origMatches) {
            const p = typeof m['path'] === 'string' ? m['path'] : (typeof m['file'] === 'string' ? m['file'] : '')
            if (p !== '' && isProtectedSearchResultPath(p, activeFileRules, fileContext)) {
              pathFilteredCount += 1
              valueChanged = true
              continue
            }
            if (typeof m['line'] === 'string') {
              const cleaned = redactStr(m['line'])
              if (cleaned !== m['line']) {
                valueChanged = true
                keptMatches.push({ ...m, line: cleaned })
                continue
              }
            }
            keptMatches.push(m)
          }
          if (valueChanged) {
            nextValue = {
              ...valObj,
              matches: keptMatches,
              ...(typeof valObj['incomplete'] === 'boolean' && pathFilteredCount > 0 ? { incomplete: true } : {}),
            }
          }
        } else if (exec.name === 'glob') {
          const cloned = { ...valObj }
          const globRoot = typeof valObj['root'] === 'string' && valObj['root'].trim() !== ''
            ? valObj['root'].trim()
            : undefined
          // Upstream glob returns `root` relative to workdir and `paths` already relative to workdir.
          // Only use `root` as baseDir when it is an absolute path (legacy/custom fixtures).
          const globFileContext = globRoot !== undefined && isAbsolute(globRoot)
            ? { ...fileContext, baseDir: globRoot }
            : fileContext
          for (const key of ['files', 'paths', 'entries', 'matches'] as const) {
            const list = cloned[key]
            if (!Array.isArray(list)) continue
            const filtered = list.filter((item) => {
              const p = typeof item === 'string'
                ? item
                : (item !== null && typeof item === 'object' && typeof (item as Record<string, unknown>)['path'] === 'string'
                    ? String((item as Record<string, unknown>)['path'])
                    : '')
              if (p !== '' && isProtectedSearchResultPath(p, activeFileRules, globFileContext)) {
                pathFilteredCount += 1
                valueChanged = true
                return false
              }
              return true
            })
            if (filtered.length !== list.length) cloned[key] = filtered
          }
          if (valueChanged) nextValue = cloned
        } else if (activeDlpEngine !== undefined) {
          // 4b. bash / pwsh: foreground (stdout.text, stderr.text) and promoted (output)
          if (exec.name === 'bash' || exec.name === 'pwsh') {
            const cloned = { ...valObj }
            if (cloned['kind'] === 'promoted' && typeof cloned['output'] === 'string') {
              const cleaned = redactStr(cloned['output'])
              if (cleaned !== cloned['output']) { cloned['output'] = cleaned; valueChanged = true }
            } else {
              for (const streamKey of ['stdout', 'stderr'] as const) {
                const streamObj = cloned[streamKey]
                if (streamObj !== null && typeof streamObj === 'object' && !Array.isArray(streamObj) && typeof (streamObj as Record<string, unknown>)['text'] === 'string') {
                  const sRec = streamObj as Record<string, unknown>
                  const cleaned = redactStr(String(sRec['text']))
                  if (cleaned !== sRec['text']) {
                    cloned[streamKey] = { ...sRec, text: cleaned }
                    valueChanged = true
                  }
                } else if (typeof streamObj === 'string') {
                  const cleaned = redactStr(streamObj)
                  if (cleaned !== streamObj) { cloned[streamKey] = cleaned; valueChanged = true }
                }
              }
            }
            if (valueChanged) nextValue = cloned
          } else if (exec.name === 'job_output' || exec.name === 'terminal_read') {
            if (typeof valObj['text'] === 'string') {
              const cleaned = redactStr(valObj['text'])
              if (cleaned !== valObj['text']) { nextValue = { ...valObj, text: cleaned }; valueChanged = true }
            }
          } else if (exec.name === 'terminal_send') {
            if (typeof valObj['viewport'] === 'string') {
              const cleaned = redactStr(valObj['viewport'])
              if (cleaned !== valObj['viewport']) { nextValue = { ...valObj, viewport: cleaned }; valueChanged = true }
            }
          } else if (exec.name === 'terminal_open') {
            if (!result.isError && typeof valObj['sessionId'] === 'string' && valObj['sessionId'].trim() !== '') {
              const reqArgs = exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
                ? exec.arguments as Record<string, unknown>
                : undefined
              const reqCwd = typeof reqArgs?.['cwd'] === 'string' && reqArgs['cwd'].trim() !== ''
                ? reqArgs['cwd'].trim()
                : undefined
              const actualCwd = typeof valObj['cwd'] === 'string' && valObj['cwd'].trim() !== ''
                ? resolve(fileContext.workspaceDir, valObj['cwd'].trim())
                : (reqCwd !== undefined ? resolve(fileContext.workspaceDir, reqCwd) : fileContext.workspaceDir)
              trackTerminalSession(valObj['sessionId'].trim(), {
                cwd: actualCwd,
                pendingLine: '',
                dirUnknown: false,
              })
            }
            if (typeof valObj['motd'] === 'string') {
              const cleaned = redactStr(valObj['motd'])
              if (cleaned !== valObj['motd']) { nextValue = { ...valObj, motd: cleaned }; valueChanged = true }
            }
          } else if (exec.name === 'terminal_close') {
            if (!result.isError) {
              const reqArgs = exec.arguments !== null && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
                ? exec.arguments as Record<string, unknown>
                : undefined
              const closedId = typeof reqArgs?.['sessionId'] === 'string' && reqArgs['sessionId'].trim() !== ''
                ? reqArgs['sessionId'].trim()
                : (typeof valObj['sessionId'] === 'string' ? valObj['sessionId'].trim() : '')
              if (closedId !== '') terminalSessions.delete(closedId)
            }
          } else if (exec.name === 'user_terminal_read') {
            const cloned = { ...valObj }
            for (const field of ['text', 'content', 'viewport'] as const) {
              if (typeof cloned[field] === 'string') {
                const cleaned = redactStr(cloned[field])
                if (cleaned !== cloned[field]) { cloned[field] = cleaned; valueChanged = true }
              }
            }
            if (valueChanged) nextValue = cloned
          } else if (exec.name === 'read' && Array.isArray(valObj['lines'])) {
            const rawLines = valObj['lines'] as Array<Record<string, unknown>>
            const lineIndices: number[] = []
            const lineTexts: string[] = []
            for (let i = 0; i < rawLines.length; i += 1) {
              const textVal = rawLines[i]?.['text']
              if (typeof textVal === 'string') {
                lineIndices.push(i)
                lineTexts.push(textVal)
              }
            }
            const multi = redactMultilineTexts(lineTexts, activeDlpEngine, hmacKey, excludeExamples, dlpStats)
            if (multi.changed) {
              const nextLines = [...rawLines]
              for (let j = 0; j < lineIndices.length; j += 1) {
                const idx = lineIndices[j]
                const updated = multi.nextTexts[j]
                if (idx !== undefined && updated !== undefined && updated !== lineTexts[j]) {
                  nextLines[idx] = { ...rawLines[idx], text: updated }
                }
              }
              valueChanged = true
              nextValue = { ...valObj, lines: nextLines }
            }
          } else if (exec.name === 'web_fetch') {
            const bodyObj = valObj['body']
            if (bodyObj !== null && typeof bodyObj === 'object' && !Array.isArray(bodyObj) && typeof (bodyObj as Record<string, unknown>)['content'] === 'string') {
              const bRec = bodyObj as Record<string, unknown>
              const cleaned = redactStr(String(bRec['content']))
              if (cleaned !== bRec['content']) {
                nextValue = { ...valObj, body: { ...bRec, content: cleaned } }
                valueChanged = true
              }
            }
          } else if (exec.name === 'web_search') {
            const cloned = { ...valObj }
            for (const field of ['content', 'answer'] as const) {
              if (typeof cloned[field] === 'string') {
                const cleaned = redactStr(cloned[field])
                if (cleaned !== cloned[field]) {
                  cloned[field] = cleaned
                  valueChanged = true
                }
              }
            }
            if (Array.isArray(cloned['sources'])) {
              let sourcesChanged = false
              const nextSources = (cloned['sources'] as unknown[]).map((item) => {
                if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
                const srcRec = item as Record<string, unknown>
                let itemChanged = false
                const nextItem = { ...srcRec }
                for (const key of ['title', 'snippet', 'summary'] as const) {
                  if (typeof nextItem[key] === 'string') {
                    const cleaned = redactStr(nextItem[key])
                    if (cleaned !== nextItem[key]) {
                      nextItem[key] = cleaned
                      itemChanged = true
                    }
                  }
                }
                if (itemChanged) {
                  sourcesChanged = true
                  return nextItem
                }
                return item
              })
              if (sourcesChanged) {
                cloned['sources'] = nextSources
                valueChanged = true
              }
            }
            if (valueChanged) nextValue = cloned
          } else if (exec.name === 'run_code') {
            // Preserve projected images in run_code: when image blocks exist, redact content text blocks only.
            if (hasImageBlocks(downstream.content ?? result.content)) {
              const contentScan = redactContentBlocks(downstream.content ?? result.content, activeDlpEngine, hmacKey, excludeExamples)
              if (contentScan.matchCount > 0) {
                const eventId = newSecurityEventId()
                auditLogger.record({
                  eventId,
                  at: new Date().toISOString(),
                  action: contentScan.blocked ? 'security.blocked' : (contentScan.changed ? 'security.redacted' : 'security.detected'),
                  source,
                  ruleId: contentScan.hitRuleId ?? 'dlp.run_code',
                  ruleNameZh: `代码执行输出清洗（${contentScan.hitRuleName ?? 'DLP'}）`,
                  ruleNameEn: `Code Output DLP (${contentScan.hitRuleName ?? 'DLP'})`,
                  category: 'dlp',
                  tool: exec.name,
                  matchCount: contentScan.matchCount,
                  ...(contentScan.hmacFingerprint !== undefined ? { hmacFingerprint: contentScan.hmacFingerprint } : {}),
                })
                if (!contentScan.blocked && !contentScan.changed) return downstream
                const noticeMsg = buildAdditionalContextNotice('DLP redaction (run_code)', REDACTION_GUIDANCE_TEXT)
                if (contentScan.blocked) {
                  return {
                    kind: 'block',
                    feedback: [{ type: 'text', text: formatBlockNotice({ source, ruleNameZh: contentScan.hitRuleName ?? 'DLP', ruleNameEn: contentScan.hitRuleName ?? 'DLP', adviceZh: '代码执行输出包含敏感凭据已被拦截。', adviceEn: 'Sensitive credential in code output was blocked.', eventId }).combined }],
                    info: { eventId, ruleId: contentScan.hitRuleId },
                    additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
                  }
                }
                return {
                  kind: 'accept',
                  content: contentScan.nextContent,
                  additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
                }
              }
              return downstream
            }
            if (Array.isArray(valObj['logs'])) {
              const rawLogs = valObj['logs'] as unknown[]
              const logIndices: number[] = []
              const logTexts: string[] = []
              for (let i = 0; i < rawLogs.length; i += 1) {
                const item = rawLogs[i]
                if (typeof item === 'string') {
                  logIndices.push(i)
                  logTexts.push(item)
                }
              }
              const multi = redactMultilineTexts(logTexts, activeDlpEngine, hmacKey, excludeExamples, dlpStats)
              if (multi.changed) {
                const nextLogs = [...rawLogs]
                for (let j = 0; j < logIndices.length; j += 1) {
                  const idx = logIndices[j]
                  const updated = multi.nextTexts[j]
                  if (idx !== undefined && updated !== undefined) {
                    nextLogs[idx] = updated
                  }
                }
                valueChanged = true
                nextValue = { ...valObj, logs: nextLogs }
              }
            }
          } else if (exec.name.startsWith('mcp__')) {
            const hasImg = hasImageBlocks(downstream.content ?? result.content)
            const isNestedPtc = exec.parent !== undefined
            const cloned = { ...valObj }
            let structuredChanged = false
            if (cloned['structuredContent'] !== undefined) {
              const scStats: DlpScanStats = {
                changed: false,
                matchCount: 0,
                blocked: false,
                hasHighConfidence: false,
              }
              const nextStructured = deepRedactStrings(cloned['structuredContent'], activeDlpEngine, hmacKey, excludeExamples, scStats)
              mergeDlpStats(dlpStats, scStats)
              if (scStats.changed) {
                cloned['structuredContent'] = nextStructured
                structuredChanged = true
                valueChanged = true
              }
            }

            if (hasImg && !isNestedPtc && !Array.isArray(cloned['content'])) {
              if (dlpStats.blocked) {
                if (valueChanged) nextValue = cloned
              } else {
                const contentScan = redactContentBlocks(downstream.content ?? result.content, activeDlpEngine, hmacKey, excludeExamples)
                if (structuredChanged) {
                  // Upstream forbids replacing value and content together, so fail-closed if content also requires redaction.
                  if (contentScan.blocked || contentScan.changed) dlpStats.blocked = true
                  if (contentScan.matchCount > 0) {
                    dlpStats.matchCount += contentScan.matchCount
                    if (dlpStats.hitRuleId === undefined && contentScan.hitRuleId !== undefined) {
                      dlpStats.hitRuleId = contentScan.hitRuleId
                      dlpStats.hitRuleName = contentScan.hitRuleName
                      dlpStats.hmacFingerprint = contentScan.hmacFingerprint
                    }
                  }
                  nextValue = cloned
                } else if (contentScan.matchCount > 0) {
                  const eventId = newSecurityEventId()
                  const blocked = contentScan.blocked || dlpStats.blocked
                  const fp = contentScan.hmacFingerprint ?? dlpStats.hmacFingerprint
                  auditLogger.record({
                    eventId,
                    at: new Date().toISOString(),
                    action: blocked ? 'security.blocked' : (contentScan.changed ? 'security.redacted' : 'security.detected'),
                    source,
                    ruleId: contentScan.hitRuleId ?? dlpStats.hitRuleId ?? 'dlp.mcp',
                    ruleNameZh: `MCP 输出清洗（${contentScan.hitRuleName ?? dlpStats.hitRuleName ?? 'DLP'}）`,
                    ruleNameEn: `MCP Output DLP (${contentScan.hitRuleName ?? dlpStats.hitRuleName ?? 'DLP'})`,
                    category: 'dlp',
                    tool: exec.name,
                    matchCount: contentScan.matchCount + dlpStats.matchCount,
                    ...(fp !== undefined ? { hmacFingerprint: fp } : {}),
                  })
                  if (!blocked && !contentScan.changed) return downstream
                  const noticeMsg = buildAdditionalContextNotice(`DLP redaction (${exec.name})`, REDACTION_GUIDANCE_TEXT)
                  if (blocked) {
                    return {
                      kind: 'block',
                      feedback: [{ type: 'text', text: formatBlockNotice({ source, ruleNameZh: contentScan.hitRuleName ?? 'DLP', ruleNameEn: contentScan.hitRuleName ?? 'DLP', adviceZh: 'MCP 输出包含敏感凭据已被拦截。', adviceEn: 'Sensitive credential in MCP output was blocked.', eventId }).combined }],
                      info: { eventId, ruleId: contentScan.hitRuleId },
                      additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
                    }
                  }
                  return {
                    kind: 'accept',
                    content: contentScan.nextContent,
                    additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
                  }
                }
              }
            } else {
              if (Array.isArray(cloned['content'])) {
                cloned['content'] = (cloned['content'] as ContentBlock[]).map((block) => {
                  if (block.type === 'text' && typeof block.text === 'string') {
                    const cleaned = redactStr(block.text)
                    if (cleaned !== block.text) { valueChanged = true; return { ...block, text: cleaned } }
                  } else if (block.type === 'resource' && block['resource'] !== null && typeof block['resource'] === 'object' && !Array.isArray(block['resource'])) {
                    const resObj = block['resource'] as Record<string, unknown>
                    let resChanged = false
                    const nextRes = { ...resObj }
                    if (typeof nextRes['text'] === 'string') {
                      const cleaned = redactStr(nextRes['text'])
                      if (cleaned !== nextRes['text']) { nextRes['text'] = cleaned; resChanged = true }
                    }
                    if (typeof nextRes['uri'] === 'string') {
                      const cleaned = redactStr(nextRes['uri'])
                      if (cleaned !== nextRes['uri']) { nextRes['uri'] = cleaned; resChanged = true }
                    }
                    if (resChanged) { valueChanged = true; return { ...block, resource: nextRes } }
                  } else if (block.type === 'resource_link') {
                    let linkChanged = false
                    const nextBlock = { ...block }
                    for (const field of ['uri', 'name', 'description'] as const) {
                      if (typeof nextBlock[field] === 'string') {
                        const cleaned = redactStr(nextBlock[field])
                        if (cleaned !== nextBlock[field]) { nextBlock[field] = cleaned; linkChanged = true }
                      }
                    }
                    if (linkChanged) { valueChanged = true; return nextBlock }
                  }
                  return block
                })
              }
              if (valueChanged) nextValue = cloned
            }
          } else {
            // Unknown custom tool: scan content (and block nested PTC if opaque value cannot be safely rewritten).
            const contentScan = redactContentBlocks(downstream.content ?? result.content, activeDlpEngine, hmacKey, excludeExamples)
            if (contentScan.matchCount > 0) {
              const eventId = newSecurityEventId()
              const shouldBlock = contentScan.blocked || (contentScan.changed && exec.parent !== undefined)
              auditLogger.record({
                eventId,
                at: new Date().toISOString(),
                action: shouldBlock ? 'security.blocked' : (contentScan.changed ? 'security.redacted' : 'security.detected'),
                source,
                ruleId: contentScan.hitRuleId ?? 'dlp.custom_tool',
                ruleNameZh: `工具输出敏感信息防护（${contentScan.hitRuleName ?? 'DLP'}）`,
                ruleNameEn: `Tool Output DLP (${contentScan.hitRuleName ?? 'DLP'})`,
                category: 'dlp',
                tool: exec.name,
                matchCount: contentScan.matchCount,
                ...(contentScan.hmacFingerprint !== undefined ? { hmacFingerprint: contentScan.hmacFingerprint } : {}),
              })
              if (!shouldBlock && !contentScan.changed) return downstream
              const noticeMsg = buildAdditionalContextNotice(`DLP (${exec.name})`, REDACTION_GUIDANCE_TEXT)
              if (shouldBlock) {
                return {
                  kind: 'block',
                  feedback: [{ type: 'text', text: formatBlockNotice({ source, ruleNameZh: contentScan.hitRuleName ?? 'DLP', ruleNameEn: contentScan.hitRuleName ?? 'DLP', adviceZh: '工具返回包含敏感凭据已被拦截。', adviceEn: 'Sensitive credential in tool output was blocked.', eventId }).combined }],
                  info: { eventId, ruleId: contentScan.hitRuleId },
                  additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
                }
              }
              return {
                kind: 'accept',
                content: contentScan.nextContent,
                additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
              }
            }
            return downstream
          }
        }
      } else if (activeDlpEngine !== undefined) {
        if (typeof valueSource === 'string') {
          const cleaned = redactStr(valueSource)
          if (cleaned !== valueSource) {
            valueChanged = true
            nextValue = cleaned
          }
        } else {
          const contentScan = redactContentBlocks(downstream.content ?? result.content, activeDlpEngine, hmacKey, excludeExamples)
          if (contentScan.matchCount > 0) {
            const eventId = newSecurityEventId()
            const shouldBlock = contentScan.blocked || (contentScan.changed && exec.parent !== undefined)
            auditLogger.record({
              eventId,
              at: new Date().toISOString(),
              action: shouldBlock ? 'security.blocked' : (contentScan.changed ? 'security.redacted' : 'security.detected'),
              source,
              ruleId: contentScan.hitRuleId ?? 'dlp.content',
              ruleNameZh: `工具输出清洗（${contentScan.hitRuleName ?? 'DLP'}）`,
              ruleNameEn: `Tool Output DLP (${contentScan.hitRuleName ?? 'DLP'})`,
              category: 'dlp',
              tool: exec.name,
              matchCount: contentScan.matchCount,
              ...(contentScan.hmacFingerprint !== undefined ? { hmacFingerprint: contentScan.hmacFingerprint } : {}),
            })
            if (!shouldBlock && !contentScan.changed) return downstream
            const noticeMsg = buildAdditionalContextNotice(`DLP (${exec.name})`, REDACTION_GUIDANCE_TEXT)
            if (shouldBlock) {
              return {
                kind: 'block',
                feedback: [{ type: 'text', text: formatBlockNotice({ source, ruleNameZh: contentScan.hitRuleName ?? 'DLP', ruleNameEn: contentScan.hitRuleName ?? 'DLP', adviceZh: '工具输出包含敏感凭据已被拦截。', adviceEn: 'Sensitive credential in tool output was blocked.', eventId }).combined }],
                info: { eventId, ruleId: contentScan.hitRuleId },
                additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
              }
            }
            return {
              kind: 'accept',
              content: contentScan.nextContent,
              additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
            }
          }
        }
      }

      if (!dlpStats.blocked && !valueChanged && pathFilteredCount === 0 && dlpStats.matchCount === 0) {
        return downstream
      }

      const eventId = newSecurityEventId()
      const ruleId = dlpStats.hitRuleId ?? (pathFilteredCount > 0 ? 'file.search-filter' : 'dlp.output')
      const ruleNameZh = dlpStats.hitRuleName ?? '敏感文件路径搜索过滤'
      const ruleNameEn = dlpStats.hitRuleName ?? 'Sensitive File Search Filter'
      const auditAction = dlpStats.blocked
        ? 'security.blocked'
        : ((valueChanged || pathFilteredCount > 0) ? 'security.redacted' : 'security.detected')
      auditLogger.record({
        eventId,
        at: new Date().toISOString(),
        action: auditAction,
        source,
        ruleId,
        ruleNameZh,
        ruleNameEn,
        category: dlpStats.matchCount > 0 ? 'dlp' : 'file',
        tool: exec.name,
        matchCount: dlpStats.matchCount + pathFilteredCount,
        ...(dlpStats.hmacFingerprint !== undefined ? { hmacFingerprint: dlpStats.hmacFingerprint } : {}),
      })

      if (!dlpStats.blocked && !valueChanged && pathFilteredCount === 0) {
        return downstream
      }

      const noticeMsg = buildAdditionalContextNotice(`Security filter (${exec.name})`, REDACTION_GUIDANCE_TEXT)
      if (dlpStats.blocked) {
        return {
          kind: 'block',
          feedback: [{ type: 'text', text: formatBlockNotice({ source, ruleNameZh, ruleNameEn, adviceZh: '工具输出包含敏感凭据已被策略拦截。', adviceEn: 'Sensitive credential in tool output was blocked by policy.', eventId }).combined }],
          info: { eventId, ruleId },
          additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
        }
      }

      // Replace ONLY `value` (never both `content` and `value`), letting upstream re-validate schema & render.
      return {
        kind: 'accept',
        value: nextValue,
        additionalContexts: [...(downstream.additionalContexts ?? []), noticeMsg],
      }
    })
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (child) => {
      const tools = child.tools
      if (tools === undefined || typeof tools.guard !== 'function') return
      mountOnTools(child, tools)
    })
  } else if (ctx.tools !== undefined && typeof ctx.tools.guard === 'function') {
    mountOnTools(ctx, ctx.tools)
  }

  return {
    policyStore,
    auditLogger,
    dispose(): void {
      unsubPolicy()
      policyStore.dispose()
    },
  }
}
