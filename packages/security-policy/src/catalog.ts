export const TOOL_CAPABILITIES = [
  'filesystem',
  'terminal',
  'network',
  'desktop-automation',
  'agent',
  'host-control',
  'mcp',
] as const

export type ToolCapability = typeof TOOL_CAPABILITIES[number]

export type ToolRiskLevel = 'medium' | 'high' | 'configurable'

export interface ToolCapabilityDefinition {
  readonly id: ToolCapability
  readonly labelZh: string
  readonly labelEn: string
  readonly descriptionZh: string
  readonly descriptionEn: string
  readonly risk: ToolRiskLevel
  readonly tools: readonly string[]
}

export const TOOL_CAPABILITY_CATALOG: readonly ToolCapabilityDefinition[] = [
  {
    id: 'filesystem',
    labelZh: '文件系统与文档',
    labelEn: 'Filesystem & Documents',
    descriptionZh: '读写工作区文件、目录检索、补丁修改与文档转换',
    descriptionEn: 'Read/write workspace files, search, patch, and convert documents',
    risk: 'medium',
    tools: [
      'read',
      'read_image',
      'glob',
      'grep',
      'write',
      'edit',
      'str_replace_editor',
      'apply_patch',
      'document_render',
      'document_convert',
      'document_recalculate',
      'enter_worktree',
      'exit_worktree',
    ],
  },
  {
    id: 'terminal',
    labelZh: '命令行与代码执行',
    labelEn: 'Terminal & Code Execution',
    descriptionZh: 'Shell 命令、持久化终端、后台任务与 PTC 代码执行',
    descriptionEn: 'Shell commands, persistent terminals, background jobs, and PTC code execution',
    risk: 'high',
    tools: [
      'bash',
      'pwsh',
      'run_code',
      'terminal_open',
      'terminal_send',
      'terminal_read',
      'terminal_signal',
      'terminal_close',
      'terminal_list',
      'user_terminal_list',
      'user_terminal_read',
      'job_output',
      'job_list',
      'job_kill',
    ],
  },
  {
    id: 'network',
    labelZh: '联网抓取与搜索',
    labelEn: 'Web Fetch & Search',
    descriptionZh: '直接网页抓取与网络检索工具',
    descriptionEn: 'Direct web page fetching and online search',
    risk: 'medium',
    tools: ['web_fetch', 'web_search'],
  },
  {
    id: 'desktop-automation',
    labelZh: '桌面操控（CUA）',
    labelEn: 'Desktop Automation (CUA)',
    descriptionZh: '截屏与键鼠操控本机桌面（禁用时同步停用 CUA 插件）',
    descriptionEn: 'Screen capture and GUI input automation (also disables CUA plugins)',
    risk: 'high',
    tools: ['cua', 'cua_run_code'],
  },
  {
    id: 'agent',
    labelZh: '多智能体与工作流',
    labelEn: 'Subagents & Workflows',
    descriptionZh: '派生子智能体、团队协作与工作流编排',
    descriptionEn: 'Subagent spawning, team messaging, and workflow orchestration',
    risk: 'medium',
    tools: [
      'subagent',
      'subagent_fork',
      'list_subagent_models',
      'workflow',
      'send_message',
      'list_agents',
      'wait_agent',
      'interrupt_agent',
      'team_task_create',
      'team_task_list',
      'team_task_get',
      'team_task_update',
    ],
  },
  {
    id: 'host-control',
    labelZh: '宿主管理与计划任务',
    labelEn: 'Host Management & Schedules',
    descriptionZh: '插件安装管理、定时任务持久化与执行宿主切换',
    descriptionEn: 'Plugin management, scheduled tasks, and execution host switching',
    risk: 'high',
    tools: [
      'plugin_manager',
      'plugin_market',
      'cordis_inspect',
      'load_workspace_dependencies',
      'schedule_create',
      'schedule_list',
      'schedule_view',
      'schedule_edit',
      'change_host',
      'list_host',
    ],
  },
  {
    id: 'mcp',
    labelZh: 'MCP 工具与资源',
    labelEn: 'MCP Tools & Resources',
    descriptionZh: '外部 MCP 服务资源读取与动态挂载工具',
    descriptionEn: 'External MCP resources and dynamically mounted MCP tools',
    risk: 'configurable',
    tools: [
      'list_mcp_resources',
      'list_mcp_resource_templates',
      'read_mcp_resource',
    ],
  },
] as const

export const INTERACTIVE_HELPER_TOOLS: readonly string[] = [
  'ask_user_question',
  'todo_write',
  'exit_plan_mode',
  'present',
  'skill',
  'get_goal',
  'create_goal',
  'update_goal',
  'lsp',
] as const

export const CORE_ESSENTIAL_TOOLS: readonly string[] = [
  'read',
  'glob',
  'grep',
  'write',
  'edit',
  'apply_patch',
  'bash',
  'pwsh',
] as const

export const FILESYSTEM_WRITE_TOOLS: readonly string[] = [
  'write',
  'edit',
  'str_replace_editor',
  'apply_patch',
  'enter_worktree',
  'exit_worktree',
] as const

export interface ToolQuickTemplate {
  readonly id: 'unrestricted' | 'readonly-qa' | 'text-office' | 'doc-analysis-office' | 'engineering'
  readonly labelZh: string
  readonly labelEn: string
  readonly descriptionZh: string
  readonly descriptionEn: string
  readonly denyCapabilities: readonly ToolCapability[]
  readonly deny: readonly string[]
  readonly affectsOfflinePythonSkills: boolean
}

export const TOOL_QUICK_TEMPLATES: readonly ToolQuickTemplate[] = [
  {
    id: 'unrestricted',
    labelZh: '不限制',
    labelEn: 'Unrestricted',
    descriptionZh: '不预设工具禁用项',
    descriptionEn: 'No default tool restrictions',
    denyCapabilities: [],
    deny: [],
    affectsOfflinePythonSkills: false,
  },
  {
    id: 'readonly-qa',
    labelZh: '只读问答',
    labelEn: 'Read-only Q&A',
    descriptionZh: '禁止命令执行、联网、桌面操控、宿主管理及文件写入修改',
    descriptionEn: 'Disable terminal, network, CUA, host control, and file mutations',
    denyCapabilities: ['terminal', 'network', 'desktop-automation', 'host-control'],
    deny: [...FILESYSTEM_WRITE_TOOLS],
    affectsOfflinePythonSkills: true,
  },
  {
    id: 'text-office',
    labelZh: '纯文字办公',
    labelEn: 'Text Office',
    descriptionZh: '禁止命令执行、桌面操控与宿主管理，保留常规读写与联网',
    descriptionEn: 'Disable terminal, CUA, and host control while keeping file & web tools',
    denyCapabilities: ['terminal', 'desktop-automation', 'host-control'],
    deny: [],
    affectsOfflinePythonSkills: true,
  },
  {
    id: 'doc-analysis-office',
    labelZh: '文档分析与办公',
    labelEn: 'Document Analysis & Office',
    descriptionZh: '禁止桌面操控与插件/宿主变更，保留受沙箱约束的脚本执行以支持离线文档技能',
    descriptionEn: 'Disable CUA and plugin/host mutation; keep sandboxed execution for office skills',
    denyCapabilities: ['desktop-automation'],
    deny: ['plugin_manager', 'plugin_market', 'cordis_inspect', 'change_host'],
    affectsOfflinePythonSkills: false,
  },
  {
    id: 'engineering',
    labelZh: '研发编程',
    labelEn: 'Software Engineering',
    descriptionZh: '禁止桌面操控与自动安装插件，保留研发所需完整命令行与文件工具',
    descriptionEn: 'Disable CUA and plugin_manager while keeping full coding tools',
    denyCapabilities: ['desktop-automation'],
    deny: ['plugin_manager'],
    affectsOfflinePythonSkills: false,
  },
] as const

export const SECURITY_PROFILE_TIERS = ['relaxed', 'standard', 'strict'] as const
export type SecurityProfileTier = typeof SECURITY_PROFILE_TIERS[number]

const TIER_RANK: Record<SecurityProfileTier, number> = {
  relaxed: 1,
  standard: 2,
  strict: 3,
}

export function strictestSecurityProfile(
  a: SecurityProfileTier | undefined,
  b: SecurityProfileTier | undefined,
): SecurityProfileTier | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b
}

export interface McpToolRef {
  server: string
  tool?: string
}

export interface ToolPolicySpec {
  denyCapabilities?: ToolCapability[]
  deny?: string[]
  denyMcp?: McpToolRef[]
  message?: string
}

export interface McpPolicySpec {
  allowUserDefined?: boolean
}

export const DLP_CONFIDENCES = ['high', 'medium', 'low'] as const
export type DlpConfidence = typeof DLP_CONFIDENCES[number]

export const DLP_ACTIONS = ['audit', 'redact', 'block'] as const
export type DlpAction = typeof DLP_ACTIONS[number]

export interface DlpRule {
  id: string
  name: string
  source: 'builtin' | 'enterprise' | 'custom'
  enabled: boolean
  confidence: DlpConfidence
  allowedActions: DlpAction[]
  action: DlpAction
  keywords?: string[]
  pattern: string
  secretGroup?: number
  minLength?: number
  minEntropy?: number
  ignorePatterns?: string[]
}

export interface DlpRuleOverride {
  enabled?: boolean
  action?: DlpAction
  ignorePatterns?: string[]
}

export interface CustomDlpRuleSpec {
  id: string
  name: string
  enabled: boolean
  confidence?: DlpConfidence
  action: DlpAction
  pattern: string
  secretGroup?: number
  minLength?: number
  minEntropy?: number
  ignorePatterns?: string[]
}

export interface DlpPolicyConfig {
  enabled: boolean
  action: DlpAction
  blockHistoricalMessages?: boolean
  observeResponses?: boolean
  excludePublicExamples?: boolean
  ruleOverrides?: Record<string, DlpRuleOverride>
  customRules?: CustomDlpRuleSpec[]
  ignorePatterns?: string[]
}

export const RULE_EFFECTS = ['allow', 'prompt', 'deny'] as const
export type RuleEffect = typeof RULE_EFFECTS[number]

export const FILE_ACTIONS = ['read', 'write', 'delete'] as const
export type FileAction = typeof FILE_ACTIONS[number]

export interface FilesystemBoundary {
  mode: 'workspace' | 'allowlisted-roots' | 'host'
  roots?: string[]
}

export interface FileAccessRule {
  id: string
  pathPattern: string
  actions: FileAction[]
  effect: RuleEffect
  source: 'builtin' | 'enterprise' | 'user'
  onNonInteractive?: 'deny' | 'allow'
}

export interface FilePolicyConfig {
  protectSensitiveRead?: boolean
  protectEnvFiles?: boolean
  boundary?: FilesystemBoundary
  rules?: FileAccessRule[]
}

export const COMMAND_RISK_CATEGORIES = [
  'destructive-fs',
  'remote-pipe-exec',
  'credential-path-access',
  'script-proxy-encoded',
  'persistence-schedule',
  'privilege-system-config',
] as const

export type CommandRiskCategory = typeof COMMAND_RISK_CATEGORIES[number]

export interface CommandCategoryPolicy {
  effect: RuleEffect
  onNonInteractive?: 'deny' | 'allow'
}

export interface CustomCommandRule {
  id: string
  name: string
  pattern: string
  effect: RuleEffect
  onNonInteractive?: 'deny' | 'allow'
}

export interface OptionalHardeningFlags {
  wsl?: boolean
  osascript?: boolean
}

export interface CommandPolicyConfig {
  enabled?: boolean
  categories?: Partial<Record<CommandRiskCategory, CommandCategoryPolicy>>
  optionalHardening?: OptionalHardeningFlags
  customRules?: CustomCommandRule[]
}

export const NETWORK_ADDRESS_CLASSES = [
  'loopback',
  'private',
  'link-local',
  'cgnat',
  'benchmarking',
  'multicast',
  'reserved',
  'public',
] as const

export type NetworkAddressClass = typeof NETWORK_ADDRESS_CLASSES[number]

export interface NetworkEgressPolicy {
  allowDomains?: string[]
  denyDomains?: string[]
  allowIntranetHttp?: boolean
  intranetSuffixes?: string[]
  remoteHttpEffect?: RuleEffect
  onNonInteractive?: 'deny' | 'allow'
  allowedCidrs?: string[]
  hostnameAllowlist?: string[]
}

export interface NetworkPolicyConfig {
  egress?: NetworkEgressPolicy
}

export interface ClientDlpPolicyConfig {
  enabled?: boolean
  action?: DlpAction
  excludePublicExamples?: boolean
  ignorePatterns?: string[]
}

export interface DesiredSecurityPolicy {
  locked?: boolean
  profile?: SecurityProfileTier
  disallowDangerFullAccess?: boolean
  disablePtcNodeApi?: boolean
  files?: FilePolicyConfig
  commands?: CommandPolicyConfig
  network?: NetworkPolicyConfig
  dlp?: ClientDlpPolicyConfig
  gatewayDlpSummary?: {
    enabled: boolean
    action: DlpAction
  }
}

export interface TenantSecurityOverride {
  id: string
  targetType: 'department' | 'user'
  targetId: string
  gatewayDlpEnabled?: boolean
  gatewayDlpAction?: DlpAction
  securityProfile?: SecurityProfileTier
  clientGuardrails?: Partial<DesiredSecurityPolicy>
}

export interface TenantSecurityPolicyDoc {
  gatewayDlp: DlpPolicyConfig
  clientGuardrails: DesiredSecurityPolicy
  mcpAllowUserDefined: boolean
  overrides: TenantSecurityOverride[]
  profiles?: Partial<Record<SecurityProfileTier, Partial<DesiredSecurityPolicy>>>
  hmacKeyRotatedAt?: number | null
  updatedAt?: number
  updatedBy?: string | null
}

export interface LocalSecurityGuardrails {
  protectSensitiveRead: boolean
  blockDangerousCommands: boolean
  preventSecretLeakage: boolean
  promptRemotePlaintextHttp: boolean
}

export const DEFAULT_LOCAL_GUARDRAILS: Readonly<LocalSecurityGuardrails> = {
  protectSensitiveRead: true,
  blockDangerousCommands: true,
  preventSecretLeakage: true,
  promptRemotePlaintextHttp: false,
}

export const SECURITY_PROFILE_PRESETS: Readonly<Record<SecurityProfileTier, DesiredSecurityPolicy>> = {
  relaxed: {
    profile: 'relaxed',
    disallowDangerFullAccess: false,
    disablePtcNodeApi: false,
    files: {
      protectSensitiveRead: true,
      protectEnvFiles: false,
    },
    commands: {
      enabled: true,
      categories: {
        'destructive-fs': { effect: 'prompt', onNonInteractive: 'deny' },
        'remote-pipe-exec': { effect: 'deny', onNonInteractive: 'deny' },
        'credential-path-access': { effect: 'prompt', onNonInteractive: 'allow' },
        'script-proxy-encoded': { effect: 'allow', onNonInteractive: 'allow' },
        'persistence-schedule': { effect: 'allow', onNonInteractive: 'allow' },
        'privilege-system-config': { effect: 'allow', onNonInteractive: 'allow' },
      },
    },
    network: {
      egress: {
        allowIntranetHttp: true,
        remoteHttpEffect: 'allow',
        onNonInteractive: 'allow',
      },
    },
    dlp: {
      enabled: true,
      action: 'audit',
      excludePublicExamples: true,
    },
  },
  standard: {
    profile: 'standard',
    disallowDangerFullAccess: false,
    disablePtcNodeApi: true,
    files: {
      protectSensitiveRead: true,
      protectEnvFiles: true,
    },
    commands: {
      enabled: true,
      categories: {
        'destructive-fs': { effect: 'deny', onNonInteractive: 'deny' },
        'remote-pipe-exec': { effect: 'deny', onNonInteractive: 'deny' },
        'credential-path-access': { effect: 'prompt', onNonInteractive: 'deny' },
        'script-proxy-encoded': { effect: 'prompt', onNonInteractive: 'deny' },
        'persistence-schedule': { effect: 'prompt', onNonInteractive: 'deny' },
        'privilege-system-config': { effect: 'prompt', onNonInteractive: 'deny' },
      },
    },
    network: {
      egress: {
        allowIntranetHttp: true,
        remoteHttpEffect: 'prompt',
        onNonInteractive: 'deny',
      },
    },
    dlp: {
      enabled: true,
      action: 'redact',
      excludePublicExamples: true,
    },
  },
  strict: {
    profile: 'strict',
    disallowDangerFullAccess: true,
    disablePtcNodeApi: true,
    files: {
      protectSensitiveRead: true,
      protectEnvFiles: true,
    },
    commands: {
      enabled: true,
      categories: {
        'destructive-fs': { effect: 'deny', onNonInteractive: 'deny' },
        'remote-pipe-exec': { effect: 'deny', onNonInteractive: 'deny' },
        'credential-path-access': { effect: 'deny', onNonInteractive: 'deny' },
        'script-proxy-encoded': { effect: 'deny', onNonInteractive: 'deny' },
        'persistence-schedule': { effect: 'deny', onNonInteractive: 'deny' },
        'privilege-system-config': { effect: 'deny', onNonInteractive: 'deny' },
      },
      optionalHardening: {
        wsl: true,
        osascript: true,
      },
    },
    network: {
      egress: {
        allowIntranetHttp: false,
        remoteHttpEffect: 'deny',
        onNonInteractive: 'deny',
      },
    },
    dlp: {
      enabled: true,
      action: 'block',
      excludePublicExamples: true,
    },
  },
}

export const DEFAULT_TENANT_SECURITY_POLICY: Readonly<TenantSecurityPolicyDoc> = {
  gatewayDlp: {
    enabled: false,
    action: 'audit',
    blockHistoricalMessages: false,
    observeResponses: false,
    excludePublicExamples: true,
    ruleOverrides: {},
    customRules: [],
    ignorePatterns: [],
  },
  clientGuardrails: {
    locked: false,
    profile: 'standard',
    disallowDangerFullAccess: false,
    disablePtcNodeApi: true,
    files: {
      protectSensitiveRead: true,
      protectEnvFiles: true,
    },
    commands: {
      enabled: true,
      categories: {
        'destructive-fs': { effect: 'deny', onNonInteractive: 'deny' },
        'remote-pipe-exec': { effect: 'deny', onNonInteractive: 'deny' },
        'credential-path-access': { effect: 'prompt', onNonInteractive: 'deny' },
        'script-proxy-encoded': { effect: 'prompt', onNonInteractive: 'deny' },
        'persistence-schedule': { effect: 'prompt', onNonInteractive: 'deny' },
        'privilege-system-config': { effect: 'prompt', onNonInteractive: 'deny' },
      },
      optionalHardening: {
        wsl: false,
        osascript: false,
      },
    },
    network: {
      egress: {
        allowDomains: [],
        denyDomains: [],
        allowIntranetHttp: true,
        intranetSuffixes: ['.local', '.internal', '.corp', '.lan', '.intranet'],
        remoteHttpEffect: 'prompt',
        onNonInteractive: 'deny',
        allowedCidrs: [],
        hostnameAllowlist: [],
      },
    },
    dlp: {
      enabled: true,
      action: 'redact',
      excludePublicExamples: true,
      ignorePatterns: [],
    },
  },
  mcpAllowUserDefined: true,
  overrides: [],
}

export type SecurityControlSource = 'gateway-hard' | 'enterprise-soft' | 'personal-soft'

export interface BlockNoticeParts {
  source: SecurityControlSource
  ruleNameZh: string
  ruleNameEn: string
  adviceZh: string
  adviceEn: string
  eventId: string
}

export function controlSourceLabel(source: SecurityControlSource): { zh: string; en: string } {
  if (source === 'gateway-hard') {
    return { zh: '服务端网关硬管控', en: 'Server Gateway Hard Control' }
  }
  if (source === 'enterprise-soft') {
    return { zh: '企业下发本机软护栏', en: 'Enterprise Local Soft Guardrail' }
  }
  return { zh: '个人本机软护栏', en: 'Personal Local Soft Guardrail' }
}

export function formatBlockNotice(parts: BlockNoticeParts): { zh: string; en: string; combined: string } {
  const src = controlSourceLabel(parts.source)
  const zh = `[${src.zh}] 命中规则「${parts.ruleNameZh}」。${parts.adviceZh}（事件 ID: ${parts.eventId}）`
  const en = `[${src.en}] Matched rule "${parts.ruleNameEn}". ${parts.adviceEn} (Event ID: ${parts.eventId})`
  return { zh, en, combined: `${zh} / ${en}` }
}

export interface SecurityEventRecord {
  eventId: string
  at: string
  action: 'security.blocked' | 'security.redacted' | 'security.detected' | 'security.prompted' | 'security.queue_dropped'
  source: SecurityControlSource
  ruleId: string
  ruleNameZh: string
  ruleNameEn: string
  category: string
  tool?: string
  targetType?: string
  matchCount?: number
  hmacFingerprint?: string
  droppedCount?: number
  firstDroppedAt?: string
  lastDroppedAt?: string
}

const CAPABILITY_TOOLS_MAP = new Map<ToolCapability, readonly string[]>(
  TOOL_CAPABILITY_CATALOG.map(entry => [entry.id, entry.tools]),
)

export function isValidToolCapability(value: unknown): value is ToolCapability {
  return typeof value === 'string' && CAPABILITY_TOOLS_MAP.has(value as ToolCapability)
}

export function expandCapabilities(capabilities: readonly ToolCapability[] | undefined): string[] {
  if (capabilities === undefined || capabilities.length === 0) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const cap of capabilities) {
    const tools = CAPABILITY_TOOLS_MAP.get(cap)
    if (tools === undefined) continue
    for (const tool of tools) {
      if (!seen.has(tool)) {
        seen.add(tool)
        out.push(tool)
      }
    }
  }
  return out
}

// Pure JS SHA-256 keeps `@dsmatrix/security-policy/catalog` free of `node:*` imports for browser bundles.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

export function sha256HexPure(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000)
  const bitLenLo = (bytes.length * 8) >>> 0
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(bytes)
  buf[bytes.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, bitLenHi, false)
  view.setUint32(paddedLen - 4, bitLenLo, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0
      const w2 = w[i - 2] ?? 0
      const w16 = w[i - 16] ?? 0
      const w7 = w[i - 7] ?? 0
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      w[i] = (w16 + s0 + w7 + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('')
}

const MAX_PUBLIC_MCP_NAME_LENGTH = 64
const MCP_HASH_LENGTH = 12
const INVALID_MCP_NAME_CHARS = /[^A-Za-z0-9_-]/g

export function publicToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(INVALID_MCP_NAME_CHARS, '_')
  if (normalized === joined && normalized.length <= MAX_PUBLIC_MCP_NAME_LENGTH) {
    return normalized
  }
  const hash = sha256HexPure(`${serverName}\0${rawName}`).slice(0, MCP_HASH_LENGTH)
  return `${normalized.slice(0, MAX_PUBLIC_MCP_NAME_LENGTH - MCP_HASH_LENGTH - 1)}_${hash}`
}

export function mcpServerPrefix(serverName: string): string {
  return `mcp__${serverName.replace(INVALID_MCP_NAME_CHARS, '_')}__`
}

export function compileDeniedTools(policy: ToolPolicySpec | undefined, mcpServers?: readonly string[]): {
  exact: Set<string>
  prefixes: string[]
  denyAllMcp: boolean
} {
  const exact = new Set<string>()
  const prefixes: string[] = []
  let denyAllMcp = false

  if (policy === undefined) return { exact, prefixes, denyAllMcp }

  for (const cap of policy.denyCapabilities ?? []) {
    if (cap === 'mcp') denyAllMcp = true
    for (const tool of expandCapabilities([cap])) {
      exact.add(tool)
    }
  }
  for (const name of policy.deny ?? []) {
    if (name !== '') exact.add(name)
  }
  for (const ref of policy.denyMcp ?? []) {
    if (ref.server === '') continue
    if (ref.tool !== undefined && ref.tool !== '') {
      exact.add(publicToolName(ref.server, ref.tool))
    } else {
      prefixes.push(mcpServerPrefix(ref.server))
      exact.add(publicToolName(ref.server, 'load_tools'))
    }
  }
  if (denyAllMcp) {
    prefixes.push('mcp__')
    for (const server of mcpServers ?? []) {
      exact.add(publicToolName(server, 'load_tools'))
    }
  }
  return { exact, prefixes: [...new Set(prefixes)], denyAllMcp }
}

export function isToolDeniedByCompiled(
  compiled: { exact: ReadonlySet<string>; prefixes: readonly string[]; denyAllMcp: boolean },
  toolName: string,
): boolean {
  if (compiled.exact.has(toolName)) return true
  if (compiled.denyAllMcp && toolName.startsWith('mcp__')) return true
  return compiled.prefixes.some(prefix => toolName.startsWith(prefix))
}

const EFFECT_RANK: Record<RuleEffect, number> = {
  allow: 0,
  prompt: 1,
  deny: 2,
}

export function tightenEffect(a: RuleEffect | undefined, b: RuleEffect | undefined): RuleEffect | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return EFFECT_RANK[a] >= EFFECT_RANK[b] ? a : b
}

const DLP_ACTION_RANK: Record<DlpAction, number> = {
  audit: 0,
  redact: 1,
  block: 2,
}

export function tightenDlpAction(a: DlpAction | undefined, b: DlpAction | undefined): DlpAction | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return DLP_ACTION_RANK[a] >= DLP_ACTION_RANK[b] ? a : b
}

function tightenNonInteractive(a: 'deny' | 'allow' | undefined, b: 'deny' | 'allow' | undefined): 'deny' | 'allow' | undefined {
  if (a === 'deny' || b === 'deny') return 'deny'
  return a ?? b
}

function unionStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined {
  if (a === undefined && b === undefined) return undefined
  const out: string[] = []
  for (const list of [a, b]) {
    for (const item of list ?? []) {
      if (!out.includes(item)) out.push(item)
    }
  }
  return out
}

function tightenOptionalStringSet(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined {
  if (a === undefined) return b === undefined ? undefined : [...new Set(b)]
  if (b === undefined) return [...new Set(a)]
  const setB = new Set(b.map(s => s.trim().toLowerCase()))
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of a) {
    const key = item.trim().toLowerCase()
    if (setB.has(key) && !seen.has(key)) {
      seen.add(key)
      out.push(item)
    }
  }
  return out
}

const FILE_BOUNDARY_RANK: Record<FilesystemBoundary['mode'], number> = {
  host: 1,
  'allowlisted-roots': 2,
  workspace: 3,
}

function intersectExplicitStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined {
  if (a === undefined && b === undefined) return undefined
  const listA = (a ?? []).map(s => s.trim()).filter(Boolean)
  const listB = (b ?? []).map(s => s.trim()).filter(Boolean)
  if (a === undefined) return [...new Set(listB)]
  if (b === undefined) return [...new Set(listA)]
  if (listA.length === 0 || listB.length === 0) return []
  const setB = new Set(listB.map(s => s.toLowerCase()))
  const intersected: string[] = []
  const seen = new Set<string>()
  for (const item of listA) {
    const key = item.toLowerCase()
    if (setB.has(key) && !seen.has(key)) {
      seen.add(key)
      intersected.push(item)
    }
  }
  return intersected
}

function tightenFileBoundary(
  base: FilesystemBoundary | undefined,
  extra: FilesystemBoundary | undefined,
): FilesystemBoundary | undefined {
  if (base === undefined) return extra === undefined ? undefined : structuredClone(extra)
  if (extra === undefined) return structuredClone(base)
  const baseRank = FILE_BOUNDARY_RANK[base.mode]
  const extraRank = FILE_BOUNDARY_RANK[extra.mode]
  if (baseRank > extraRank) return structuredClone(base)
  if (extraRank > baseRank) return structuredClone(extra)
  if (base.mode === 'allowlisted-roots' && extra.mode === 'allowlisted-roots') {
    const hasExplicitRoots = base.roots !== undefined || extra.roots !== undefined
    const roots = intersectExplicitStrings(base.roots, extra.roots) ?? []
    if (roots.length === 0 && hasExplicitRoots) {
      return { mode: 'workspace' }
    }
    return { mode: 'allowlisted-roots', ...(roots.length > 0 ? { roots } : {}) }
  }
  return structuredClone(base)
}

function dedupeFileRules(rules: readonly FileAccessRule[]): FileAccessRule[] {
  const byId = new Map<string, FileAccessRule>()
  for (const rule of rules) {
    const existing = byId.get(rule.id)
    if (existing === undefined) {
      byId.set(rule.id, rule)
    } else {
      const winnerEffect = tightenEffect(existing.effect, rule.effect) ?? rule.effect
      byId.set(rule.id, winnerEffect === existing.effect ? existing : rule)
    }
  }
  return [...byId.values()]
}

function dedupeCustomCommandRules(rules: readonly CustomCommandRule[]): CustomCommandRule[] {
  const byId = new Map<string, CustomCommandRule>()
  for (const rule of rules) {
    const existing = byId.get(rule.id)
    if (existing === undefined) {
      byId.set(rule.id, rule)
    } else {
      const winnerEffect = tightenEffect(existing.effect, rule.effect) ?? rule.effect
      byId.set(rule.id, winnerEffect === existing.effect ? existing : rule)
    }
  }
  return [...byId.values()]
}

export function mergeDesiredSecurityPolicies(
  base: DesiredSecurityPolicy | undefined,
  extra: DesiredSecurityPolicy | undefined,
): DesiredSecurityPolicy {
  if (base === undefined) return extra === undefined ? {} : structuredClone(extra)
  if (extra === undefined) return structuredClone(base)

  const profile = strictestSecurityProfile(base.profile, extra.profile)
  const mergedCategories: Partial<Record<CommandRiskCategory, CommandCategoryPolicy>> = {}
  for (const category of COMMAND_RISK_CATEGORIES) {
    const bc = base.commands?.categories?.[category]
    const ec = extra.commands?.categories?.[category]
    if (bc === undefined && ec === undefined) continue
    const effect = tightenEffect(bc?.effect, ec?.effect) ?? 'prompt'
    const onNonInteractive = tightenNonInteractive(bc?.onNonInteractive, ec?.onNonInteractive)
    mergedCategories[category] = {
      effect,
      ...(onNonInteractive !== undefined ? { onNonInteractive } : {}),
    }
  }

  const baseOpt = base.commands?.optionalHardening
  const extraOpt = extra.commands?.optionalHardening
  const optionalHardening: OptionalHardeningFlags | undefined = (baseOpt !== undefined || extraOpt !== undefined)
    ? {
        wsl: baseOpt?.wsl === true || extraOpt?.wsl === true,
        osascript: baseOpt?.osascript === true || extraOpt?.osascript === true,
      }
    : undefined

  const baseEgress = base.network?.egress
  const extraEgress = extra.network?.egress
  const collectHostnames = (egress: NetworkEgressPolicy | undefined, hasAny: boolean): string[] | undefined => {
    if (egress === undefined) return undefined
    const hosts = unionStrings(egress.allowDomains, egress.hostnameAllowlist)
    if (hosts !== undefined && hosts.length > 0) return hosts
    return hasAny ? [] : undefined
  }
  const hasAnyAllowlist = (egress: NetworkEgressPolicy | undefined): boolean =>
    egress !== undefined && (
      (egress.allowDomains ?? []).some(item => item.trim() !== '')
      || (egress.hostnameAllowlist ?? []).some(item => item.trim() !== '')
      || (egress.allowedCidrs ?? []).some(item => item.trim() !== '')
    )
  const baseHasAnyAllow = hasAnyAllowlist(baseEgress)
  const extraHasAnyAllow = hasAnyAllowlist(extraEgress)
  const baseHosts = collectHostnames(baseEgress, baseHasAnyAllow)
  const extraHosts = collectHostnames(extraEgress, extraHasAnyAllow)
  const baseCidrs = baseEgress?.allowedCidrs !== undefined && baseEgress.allowedCidrs.some(item => item.trim() !== '')
    ? baseEgress.allowedCidrs
    : (baseHasAnyAllow ? [] : undefined)
  const extraCidrs = extraEgress?.allowedCidrs !== undefined && extraEgress.allowedCidrs.some(item => item.trim() !== '')
    ? extraEgress.allowedCidrs
    : (extraHasAnyAllow ? [] : undefined)
  const mergedCombinedHosts = intersectExplicitStrings(baseHosts, extraHosts)
  const mergedAllowDomains = mergedCombinedHosts
  const mergedDenyDomains = unionStrings(baseEgress?.denyDomains, extraEgress?.denyDomains)
  const mergedIntranetSuffixes = tightenOptionalStringSet(baseEgress?.intranetSuffixes, extraEgress?.intranetSuffixes)
  const mergedAllowedCidrs = intersectExplicitStrings(baseCidrs, extraCidrs)
  const mergedHostnameAllowlist = mergedCombinedHosts !== undefined && (baseEgress?.hostnameAllowlist !== undefined || extraEgress?.hostnameAllowlist !== undefined)
    ? mergedCombinedHosts
    : undefined
  const hadNonEmptyAllowlist = baseHasAnyAllow || extraHasAnyAllow
  const hasRemainingAllowlist = (mergedAllowDomains?.length ?? 0) > 0
    || (mergedAllowedCidrs?.length ?? 0) > 0
    || (mergedHostnameAllowlist?.length ?? 0) > 0
  // Fail-closed when intersecting explicit egress allowlists eliminates every entry so evaluation cannot fall back to allow-all.
  const finalDenyDomains = hadNonEmptyAllowlist && !hasRemainingAllowlist
    ? unionStrings(mergedDenyDomains, ['*'])
    : mergedDenyDomains
  const mergedEgress: NetworkEgressPolicy | undefined = (baseEgress !== undefined || extraEgress !== undefined)
    ? {
        ...(mergedAllowDomains !== undefined ? { allowDomains: mergedAllowDomains } : {}),
        ...(finalDenyDomains !== undefined ? { denyDomains: finalDenyDomains } : {}),
        ...(baseEgress?.allowIntranetHttp !== undefined || extraEgress?.allowIntranetHttp !== undefined
          ? { allowIntranetHttp: (baseEgress?.allowIntranetHttp ?? true) && (extraEgress?.allowIntranetHttp ?? true) }
          : {}),
        ...(mergedIntranetSuffixes !== undefined ? { intranetSuffixes: mergedIntranetSuffixes } : {}),
        ...(tightenEffect(baseEgress?.remoteHttpEffect, extraEgress?.remoteHttpEffect) !== undefined
          ? { remoteHttpEffect: tightenEffect(baseEgress?.remoteHttpEffect, extraEgress?.remoteHttpEffect) }
          : {}),
        ...(tightenNonInteractive(baseEgress?.onNonInteractive, extraEgress?.onNonInteractive) !== undefined
          ? { onNonInteractive: tightenNonInteractive(baseEgress?.onNonInteractive, extraEgress?.onNonInteractive) }
          : {}),
        ...(mergedAllowedCidrs !== undefined ? { allowedCidrs: mergedAllowedCidrs } : {}),
        ...(mergedHostnameAllowlist !== undefined ? { hostnameAllowlist: mergedHostnameAllowlist } : {}),
      }
    : undefined

  const mergedIgnorePatterns = tightenOptionalStringSet(base.dlp?.ignorePatterns, extra.dlp?.ignorePatterns)
  const mergedDlp: ClientDlpPolicyConfig | undefined = (base.dlp !== undefined || extra.dlp !== undefined)
    ? {
        ...(base.dlp?.enabled !== undefined || extra.dlp?.enabled !== undefined
          ? { enabled: base.dlp?.enabled === true || extra.dlp?.enabled === true }
          : {}),
        ...(tightenDlpAction(base.dlp?.action, extra.dlp?.action) !== undefined
          ? { action: tightenDlpAction(base.dlp?.action, extra.dlp?.action) }
          : {}),
        ...(base.dlp?.excludePublicExamples !== undefined || extra.dlp?.excludePublicExamples !== undefined
          ? { excludePublicExamples: (base.dlp?.excludePublicExamples ?? true) && (extra.dlp?.excludePublicExamples ?? true) }
          : {}),
        ...(mergedIgnorePatterns !== undefined ? { ignorePatterns: mergedIgnorePatterns } : {}),
      }
    : undefined

  const fileRules = dedupeFileRules([...(base.files?.rules ?? []), ...(extra.files?.rules ?? [])])
  const customCmdRules = dedupeCustomCommandRules([...(base.commands?.customRules ?? []), ...(extra.commands?.customRules ?? [])])
  const mergedBoundary = tightenFileBoundary(base.files?.boundary, extra.files?.boundary)
  const mergedGatewayDlpSummary = extra.gatewayDlpSummary ?? base.gatewayDlpSummary

  return {
    locked: base.locked === true || extra.locked === true,
    ...(profile !== undefined ? { profile } : {}),
    disallowDangerFullAccess: base.disallowDangerFullAccess === true || extra.disallowDangerFullAccess === true,
    disablePtcNodeApi: base.disablePtcNodeApi === true || extra.disablePtcNodeApi === true,
    ...(base.files !== undefined || extra.files !== undefined
      ? {
          files: {
            ...(base.files?.protectSensitiveRead !== undefined || extra.files?.protectSensitiveRead !== undefined
              ? {
                  protectSensitiveRead:
                    (base.files !== undefined ? base.files.protectSensitiveRead !== false : false)
                    || (extra.files !== undefined ? extra.files.protectSensitiveRead !== false : false),
                }
              : {}),
            ...(base.files?.protectEnvFiles !== undefined || extra.files?.protectEnvFiles !== undefined
              ? {
                  protectEnvFiles:
                    (base.files !== undefined ? base.files.protectEnvFiles !== false : false)
                    || (extra.files !== undefined ? extra.files.protectEnvFiles !== false : false),
                }
              : {}),
            ...(mergedBoundary !== undefined ? { boundary: mergedBoundary } : {}),
            ...(fileRules.length > 0 ? { rules: fileRules } : {}),
          },
        }
      : {}),
    ...(base.commands !== undefined || extra.commands !== undefined
      ? {
          commands: {
            ...(base.commands?.enabled !== undefined || extra.commands?.enabled !== undefined
              ? {
                  enabled:
                    (base.commands !== undefined ? base.commands.enabled !== false : false)
                    || (extra.commands !== undefined ? extra.commands.enabled !== false : false),
                }
              : {}),
            ...(Object.keys(mergedCategories).length > 0 ? { categories: mergedCategories } : {}),
            ...(optionalHardening !== undefined ? { optionalHardening } : {}),
            ...(customCmdRules.length > 0 ? { customRules: customCmdRules } : {}),
          },
        }
      : {}),
    ...(mergedEgress !== undefined ? { network: { egress: mergedEgress } } : {}),
    ...(mergedDlp !== undefined ? { dlp: mergedDlp } : {}),
    ...(mergedGatewayDlpSummary !== undefined ? { gatewayDlpSummary: mergedGatewayDlpSummary } : {}),
  }
}

export function localGuardrailsToPolicy(local: LocalSecurityGuardrails): DesiredSecurityPolicy {
  return {
    locked: false,
    disablePtcNodeApi: local.protectSensitiveRead || local.promptRemotePlaintextHttp,
    files: {
      protectSensitiveRead: local.protectSensitiveRead,
      protectEnvFiles: local.protectSensitiveRead,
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

export function mergeEnterpriseAndLocalSecurity(
  enterprise: DesiredSecurityPolicy | undefined,
  local: LocalSecurityGuardrails,
): DesiredSecurityPolicy {
  const localPolicy = localGuardrailsToPolicy(local)
  if (enterprise === undefined) return localPolicy
  if (enterprise.locked === true) return structuredClone(enterprise)
  // Do not let local hardcoded default intranet suffixes expand or intersect enterprise's explicit configuration.
  const localForEnterprise: DesiredSecurityPolicy = enterprise.network?.egress?.intranetSuffixes !== undefined && localPolicy.network?.egress !== undefined
    ? {
        ...localPolicy,
        network: {
          egress: {
            allowIntranetHttp: localPolicy.network.egress.allowIntranetHttp,
            remoteHttpEffect: localPolicy.network.egress.remoteHttpEffect,
            onNonInteractive: localPolicy.network.egress.onNonInteractive,
          },
        },
      }
    : localPolicy
  return mergeDesiredSecurityPolicies(enterprise, localForEnterprise)
}
