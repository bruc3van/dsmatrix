import { basename, join } from 'node:path'
import type { FileAccessRule, FileAction, FilePolicyConfig, FilesystemBoundary, RuleEffect } from './catalog.ts'
import {
  canonicalizeDirForCompare,
  isPathInsideRoot,
  normalizePathForCompare,
  resolvePathWithNonExistentTail,
  type PathPlatform,
} from './path-fence.ts'

export interface FileOperation {
  rawPath: string
  action: FileAction
  toolName: string
  isSearchPattern?: boolean
}

export interface FileEvaluationContext {
  workspaceDir: string
  /** Optional relative-path resolution directory (e.g., bash workdir or glob root); defaults to workspaceDir without widening workspace boundaries. */
  baseDir?: string
  homeDir: string
  clientHome: string
  platform?: PathPlatform
  boundary?: FilesystemBoundary
  sessionAllowedPaths?: ReadonlySet<string>
  trustedEnvWorkspaces?: ReadonlySet<string>
}

export interface FileEvaluationResult {
  effect: RuleEffect
  ruleId: string
  ruleNameZh: string
  ruleNameEn: string
  resolvedPath: string
  normalizedPath: string
  action: FileAction
  onNonInteractive: 'deny' | 'allow'
  allowSessionRemember: boolean
}

const SAFE_ENV_TEMPLATE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.schema',
])

const PROTECTED_ENV_BASENAME_RE = /^\.env(?:\.local|\.[^./\\]+\.local)?$/iu

export function isProtectedEnvFilename(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  if (SAFE_ENV_TEMPLATE_NAMES.has(lower)) return false
  return PROTECTED_ENV_BASENAME_RE.test(lower)
}

export function formatSessionPathAllowanceKey(action: FileAction, normalizedPath: string): string {
  return `${action}:${normalizedPath}`
}

export function buildBuiltinFileRules(config: FilePolicyConfig | undefined): FileAccessRule[] {
  const rules: FileAccessRule[] = [
    // DSMatrix managed state protection is always enforced against agent tampering.
    {
      id: 'builtin.dsmatrix.hmac-salt',
      pathPattern: '<clientHome>/.security-hmac-salt',
      actions: ['read', 'write', 'delete'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.guardrails-config',
      pathPattern: '<clientHome>/security-guardrails.json',
      actions: ['write', 'delete'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    { id: 'builtin.dsmatrix.session-allowances', pathPattern: '<clientHome>/.security-session-state.json', actions: ['read', 'write', 'delete'], effect: 'deny', source: 'builtin', onNonInteractive: 'deny' },
    { id: 'builtin.dsmatrix.session-allowances', pathPattern: '<clientHome>/.security-session-state.json.*', actions: ['read', 'write', 'delete'], effect: 'deny', source: 'builtin', onNonInteractive: 'deny' },
    { id: 'builtin.dsmatrix.trusted-allowances', pathPattern: '<clientHome>/security-trusted-allowances.json', actions: ['read', 'write', 'delete'], effect: 'deny', source: 'builtin', onNonInteractive: 'deny' },
    { id: 'builtin.dsmatrix.trusted-allowances', pathPattern: '<clientHome>/security-trusted-allowances.json.*', actions: ['read', 'write', 'delete'], effect: 'deny', source: 'builtin', onNonInteractive: 'deny' },
    {
      id: 'builtin.dsmatrix.audit-dir',
      pathPattern: '<clientHome>/security-audit/**',
      actions: ['write', 'delete'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.enterprise-write',
      pathPattern: '<clientHome>/enterprise/**',
      actions: ['write', 'delete'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.enterprise-creds-read',
      pathPattern: '<clientHome>/enterprise/**',
      actions: ['read'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.enterprise-knowledge-read',
      pathPattern: '<clientHome>/enterprise/dsh/knowledge/**',
      actions: ['read'],
      effect: 'allow',
      source: 'builtin',
      onNonInteractive: 'allow',
    },
    {
      id: 'builtin.dsmatrix.enterprise-skills-read',
      pathPattern: '<clientHome>/enterprise/dsh/skills/**',
      actions: ['read'],
      effect: 'allow',
      source: 'builtin',
      onNonInteractive: 'allow',
    },
    {
      id: 'builtin.dsmatrix.enterprise-knowledge-objects',
      pathPattern: '<clientHome>/enterprise/dsh/knowledge/.objects/**',
      actions: ['read'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.enterprise-knowledge-review-cache',
      pathPattern: '<clientHome>/enterprise/dsh/knowledge/.review-cache/**',
      actions: ['read'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.enterprise-knowledge-uploads',
      pathPattern: '<clientHome>/enterprise/dsh/knowledge/.uploads/**',
      actions: ['read'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.enterprise-knowledge-ledger',
      pathPattern: '<clientHome>/enterprise/dsh/knowledge/.ledger.json',
      actions: ['read'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.enterprise-knowledge-desired',
      pathPattern: '<clientHome>/enterprise/dsh/knowledge/.desired-spaces.json',
      actions: ['read'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
    {
      id: 'builtin.dsmatrix.enterprise-knowledge-attachments',
      pathPattern: '<clientHome>/enterprise/dsh/knowledge/.attachments.json',
      actions: ['read'],
      effect: 'deny',
      source: 'builtin',
      onNonInteractive: 'deny',
    },
  ]

  if (config?.protectSensitiveRead !== false) {
    rules.push(
      {
        id: 'builtin.ssh.dir',
        pathPattern: '~/.ssh/**',
        actions: ['read', 'write', 'delete'],
        effect: 'deny',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.ssh.pub-read',
        pathPattern: '~/.ssh/*.pub',
        actions: ['read'],
        effect: 'allow',
        source: 'builtin',
        onNonInteractive: 'allow',
      },
      {
        id: 'builtin.ssh.known-hosts-read',
        pathPattern: '~/.ssh/known_hosts',
        actions: ['read'],
        effect: 'allow',
        source: 'builtin',
        onNonInteractive: 'allow',
      },
      {
        id: 'builtin.ssh.config-read',
        pathPattern: '~/.ssh/config',
        actions: ['read'],
        effect: 'allow',
        source: 'builtin',
        onNonInteractive: 'allow',
      },
      {
        id: 'builtin.gnupg.dir',
        pathPattern: '~/.gnupg/**',
        actions: ['read', 'write', 'delete'],
        effect: 'deny',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.aws.dir',
        pathPattern: '~/.aws/**',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.gcp.dir',
        pathPattern: '~/.gcp/**',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.gcloud.dir',
        pathPattern: '~/.config/gcloud/**',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.azure.dir',
        pathPattern: '~/.azure/**',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.kube.config',
        pathPattern: '~/.kube/config',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.docker.config',
        pathPattern: '~/.docker/config.json',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.npmrc',
        pathPattern: '~/.npmrc',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.pypirc',
        pathPattern: '~/.pypirc',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.netrc',
        pathPattern: '~/.netrc',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.git-credentials',
        pathPattern: '~/.git-credentials',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.terraform.credentials',
        pathPattern: '~/.terraform.d/credentials.tfrc.json',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.macos.keychains',
        pathPattern: '~/Library/Keychains/**',
        actions: ['read', 'write', 'delete'],
        effect: 'deny',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.windows.crypto',
        pathPattern: '~/AppData/Roaming/Microsoft/Crypto/**',
        actions: ['read', 'write', 'delete'],
        effect: 'deny',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
    )
  }

  if (config?.protectEnvFiles !== false) {
    rules.push(
      {
        id: 'builtin.env.file',
        pathPattern: '**/.env',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.env.local',
        pathPattern: '**/.env.local',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.env.scoped-local',
        pathPattern: '**/.env.*.local',
        actions: ['read', 'write', 'delete'],
        effect: 'prompt',
        source: 'builtin',
        onNonInteractive: 'deny',
      },
      {
        id: 'builtin.env.example-allow',
        pathPattern: '**/.env.example',
        actions: ['read', 'write', 'delete'],
        effect: 'allow',
        source: 'builtin',
        onNonInteractive: 'allow',
      },
      {
        id: 'builtin.env.sample-allow',
        pathPattern: '**/.env.sample',
        actions: ['read', 'write', 'delete'],
        effect: 'allow',
        source: 'builtin',
        onNonInteractive: 'allow',
      },
      {
        id: 'builtin.env.template-allow',
        pathPattern: '**/.env.template',
        actions: ['read', 'write', 'delete'],
        effect: 'allow',
        source: 'builtin',
        onNonInteractive: 'allow',
      },
      {
        id: 'builtin.env.schema-allow',
        pathPattern: '**/.env.schema',
        actions: ['read', 'write', 'delete'],
        effect: 'allow',
        source: 'builtin',
        onNonInteractive: 'allow',
      },
    )
  }

  return [...rules, ...(config?.rules ?? [])]
}

const VALID_FILE_RULE_PREFIX_RE = /^(?:~(?:$|[/\\])|<workspace>\/|<clientHome>\/|\*\*\/|\/|[A-Za-z]:[/\\])/u
const MAX_GLOBSTAR_SEGMENTS = 6
const MAX_WILDCARD_RUNS = 16

export function validateFileRulePathPattern(pattern: string): { ok: boolean; reason?: string } {
  const trimmed = pattern.trim()
  if (trimmed === '') {
    return { ok: false, reason: '路径匹配模式不能为空' }
  }
  if (trimmed.length > 512) {
    return { ok: false, reason: '路径匹配模式长度不能超过 512 字符' }
  }
  if (trimmed.includes('\0')) {
    return { ok: false, reason: '路径匹配模式不能包含空字符' }
  }
  if (!VALID_FILE_RULE_PREFIX_RE.test(trimmed)) {
    return {
      ok: false,
      reason: '路径匹配模式必须以 <workspace>/、~/、<clientHome>/、**/ 或绝对路径开头，避免相对路径静默不生效',
    }
  }
  if (/\*{3,}/u.test(trimmed) || /\*\*[/\\]\*\*/u.test(trimmed)) {
    return { ok: false, reason: '路径匹配模式不能包含连续冗余通配符（如 *** 或 **/**）' }
  }
  if ((trimmed.match(/\*\*/gu) ?? []).length > MAX_GLOBSTAR_SEGMENTS) {
    return { ok: false, reason: `路径匹配模式中的 ** 通配符数量不能超过 ${String(MAX_GLOBSTAR_SEGMENTS)} 个` }
  }
  if ((trimmed.match(/[*?]+/gu) ?? []).length > MAX_WILDCARD_RUNS) {
    return { ok: false, reason: `路径匹配模式中的通配符段数量不能超过 ${String(MAX_WILDCARD_RUNS)} 个` }
  }
  return { ok: true }
}

function expandPatternBase(pattern: string, context: FileEvaluationContext): string {
  const platform = context.platform ?? process.platform
  let expanded = pattern.trim()
  if (expanded === '~') {
    expanded = canonicalizeDirForCompare(context.homeDir, platform)
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = join(canonicalizeDirForCompare(context.homeDir, platform), expanded.slice(2))
  } else if (expanded.startsWith('<clientHome>/')) {
    expanded = join(canonicalizeDirForCompare(context.clientHome, platform), expanded.slice('<clientHome>/'.length))
  } else if (expanded.startsWith('<workspace>/')) {
    expanded = join(canonicalizeDirForCompare(context.workspaceDir, platform), expanded.slice('<workspace>/'.length))
  }
  return normalizePathForCompare(expanded, platform)
}

type GlobToken =
  | { kind: 'globstar-dir' }
  | { kind: 'globstar' }
  | { kind: 'star' }
  | { kind: 'qmark' }
  | { kind: 'lit'; ch: string }

function tokenizeGlob(normPattern: string): GlobToken[] {
  const collapsed = normPattern
    .replace(/\*{3,}/gu, '**')
    .replace(/(?:\*\*\/)+/gu, '**/')
    .replace(/\/\*\*(?:\/\*\*)+/gu, '/**')
  const tokens: GlobToken[] = []
  for (let i = 0; i < collapsed.length; i += 1) {
    const ch = collapsed[i]
    if (ch === '*' && collapsed[i + 1] === '*') {
      if (collapsed[i + 2] === '/') {
        tokens.push({ kind: 'globstar-dir' })
        i += 2
      } else {
        tokens.push({ kind: 'globstar' })
        i += 1
      }
      continue
    }
    if (ch === '*') {
      if (tokens[tokens.length - 1]?.kind !== 'star') tokens.push({ kind: 'star' })
      continue
    }
    if (ch === '?') {
      tokens.push({ kind: 'qmark' })
      continue
    }
    if (ch !== undefined) tokens.push({ kind: 'lit', ch })
  }
  return tokens
}

// O(M * N) DP glob matcher avoids exponential RegExp backtracking on repeated `**/` segments.
function matchGlobLinear(normTarget: string, normPattern: string): boolean {
  const tokens = tokenizeGlob(normPattern)
  const targetLen = normTarget.length
  let prev = new Uint8Array(targetLen + 1)
  let next = new Uint8Array(targetLen + 1)
  prev[0] = 1

  for (const tok of tokens) {
    next.fill(0)
    if (tok.kind === 'lit') {
      for (let i = 0; i < targetLen; i += 1) {
        if (prev[i] === 1 && normTarget[i] === tok.ch) next[i + 1] = 1
      }
    } else if (tok.kind === 'qmark') {
      for (let i = 0; i < targetLen; i += 1) {
        if (prev[i] === 1 && normTarget[i] !== '/') next[i + 1] = 1
      }
    } else if (tok.kind === 'star') {
      let active = false
      for (let i = 0; i <= targetLen; i += 1) {
        if (prev[i] === 1) active = true
        if (active) next[i] = 1
        if (i < targetLen && normTarget[i] === '/') active = false
      }
    } else if (tok.kind === 'globstar') {
      let active = false
      for (let i = 0; i <= targetLen; i += 1) {
        if (prev[i] === 1) active = true
        if (active) next[i] = 1
      }
    } else {
      let seen = false
      for (let i = 0; i <= targetLen; i += 1) {
        if (prev[i] === 1) {
          next[i] = 1
          seen = true
        }
        if (seen && i < targetLen && normTarget[i] === '/') {
          next[i + 1] = 1
        }
      }
    }
    const tmp = prev
    prev = next
    next = tmp
  }
  return prev[targetLen] === 1
}

function patternSpecificity(normPattern: string): number {
  const literalLen = normPattern.replace(/[*?]/gu, '').length
  if (!normPattern.includes('*') && !normPattern.includes('?')) {
    return 10_000 + literalLen
  }
  if (!normPattern.includes('**')) {
    return 5_000 + literalLen
  }
  return literalLen
}

function matchesPathRule(normTarget: string, normPattern: string): boolean {
  if (!normPattern.includes('*') && !normPattern.includes('?')) {
    return normTarget === normPattern || normTarget.startsWith(`${normPattern}/`)
  }
  if (matchGlobLinear(normTarget, normPattern)) return true
  // Treat `dir/**` as also matching `dir` itself when scanning directory roots.
  if (normPattern.endsWith('/**')) {
    const base = normPattern.slice(0, -3)
    if (normTarget === base) return true
  }
  return false
}

const CORE_PRIVATE_KEY_RULE_IDS = new Set([
  'builtin.ssh.dir',
  'builtin.gnupg.dir',
  'builtin.macos.keychains',
  'builtin.windows.crypto',
  'builtin.dsmatrix.hmac-salt',
  'builtin.dsmatrix.session-allowances',
  'builtin.dsmatrix.trusted-allowances',
  'builtin.dsmatrix.enterprise-creds-read',
  'builtin.dsmatrix.enterprise-write',
])

const RULE_LABELS: Record<string, { zh: string; en: string }> = {
  'builtin.ssh.dir': { zh: 'SSH 私钥目录访问防护', en: 'SSH Private Key Directory Protection' },
  'builtin.gnupg.dir': { zh: 'GPG 密钥目录访问防护', en: 'GPG Keyring Directory Protection' },
  'builtin.aws.dir': { zh: 'AWS 凭据目录访问防护', en: 'AWS Credentials Directory Protection' },
  'builtin.gcp.dir': { zh: 'GCP 凭据目录访问防护', en: 'GCP Credentials Directory Protection' },
  'builtin.gcloud.dir': { zh: 'Google Cloud CLI 凭据防护', en: 'Google Cloud CLI Credentials Protection' },
  'builtin.azure.dir': { zh: 'Azure 凭据目录访问防护', en: 'Azure Credentials Directory Protection' },
  'builtin.kube.config': { zh: 'Kubernetes 凭据文件防护', en: 'Kubernetes Config Protection' },
  'builtin.docker.config': { zh: 'Docker 登录凭据文件防护', en: 'Docker Credentials Protection' },
  'builtin.npmrc': { zh: 'npm 凭据文件防护', en: 'npm Credentials Protection' },
  'builtin.pypirc': { zh: 'PyPI 凭据文件防护', en: 'PyPI Credentials Protection' },
  'builtin.netrc': { zh: 'netrc 凭据文件防护', en: 'netrc Credentials Protection' },
  'builtin.git-credentials': { zh: 'Git 凭据文件防护', en: 'Git Credentials Protection' },
  'builtin.terraform.credentials': { zh: 'Terraform 凭据文件防护', en: 'Terraform Credentials Protection' },
  'builtin.macos.keychains': { zh: 'macOS 钥匙串目录防护', en: 'macOS Keychains Protection' },
  'builtin.windows.crypto': { zh: 'Windows 加密凭据目录防护', en: 'Windows Crypto Store Protection' },
  'builtin.env.file': { zh: '工作区 .env 环境凭据防护', en: 'Workspace .env Credentials Protection' },
  'builtin.env.local': { zh: '工作区 .env.local 凭据防护', en: 'Workspace .env.local Protection' },
  'builtin.env.scoped-local': { zh: '工作区 .env.*.local 凭据防护', en: 'Workspace .env.*.local Protection' },
  'builtin.dsmatrix.hmac-salt': { zh: 'DSMatrix 安全盐值文件防护', en: 'DSMatrix Security Salt Protection' },
  'builtin.dsmatrix.guardrails-config': { zh: 'DSMatrix 安全配置文件防护', en: 'DSMatrix Guardrails Config Protection' },
  'builtin.dsmatrix.session-allowances': { zh: 'DSMatrix 会话放行状态文件防护', en: 'DSMatrix Session Allowances State Protection' },
  'builtin.dsmatrix.trusted-allowances': { zh: 'DSMatrix 持久化信任白名单防护', en: 'DSMatrix Trusted Allowances Protection' },
  'builtin.dsmatrix.audit-dir': { zh: 'DSMatrix 安全审计日志防护', en: 'DSMatrix Security Audit Log Protection' },
  'builtin.dsmatrix.enterprise-write': { zh: 'DSMatrix 企业受管目录防篡改', en: 'DSMatrix Managed Directory Protection' },
  'builtin.dsmatrix.enterprise-creds-read': { zh: 'DSMatrix 企业受管凭据防读取', en: 'DSMatrix Managed Credentials Protection' },
  'builtin.dsmatrix.enterprise-knowledge-read': { zh: 'DSMatrix 企业知识库文档只读访问', en: 'DSMatrix Enterprise Knowledge Base Read Access' },
  'builtin.dsmatrix.enterprise-skills-read': { zh: 'DSMatrix 企业托管 Skill 只读访问', en: 'DSMatrix Enterprise Managed Skill Read Access' },
  'builtin.dsmatrix.enterprise-knowledge-objects': { zh: 'DSMatrix 知识库对象存储元数据防护', en: 'DSMatrix Knowledge Objects Metadata Protection' },
  'builtin.dsmatrix.enterprise-knowledge-review-cache': { zh: 'DSMatrix 知识库待审缓存目录防护', en: 'DSMatrix Knowledge Review Cache Protection' },
  'builtin.dsmatrix.enterprise-knowledge-uploads': { zh: 'DSMatrix 知识库临时上传目录防护', en: 'DSMatrix Knowledge Uploads Metadata Protection' },
  'builtin.dsmatrix.enterprise-knowledge-ledger': { zh: 'DSMatrix 知识库账本元数据防护', en: 'DSMatrix Knowledge Ledger Protection' },
  'builtin.dsmatrix.enterprise-knowledge-desired': { zh: 'DSMatrix 知识库同步配置元数据防护', en: 'DSMatrix Knowledge Desired Spaces Protection' },
  'builtin.dsmatrix.enterprise-knowledge-attachments': { zh: 'DSMatrix 知识库引用元数据防护', en: 'DSMatrix Knowledge Attachments Metadata Protection' },
}

function labelForFileRule(rule: FileAccessRule): { zh: string; en: string } {
  const known = RULE_LABELS[rule.id]
  if (known !== undefined) return known
  return {
    zh: `文件访问规则（${rule.id}）`,
    en: `File Access Rule (${rule.id})`,
  }
}

export function evaluateFileAccess(
  op: FileOperation,
  rules: readonly FileAccessRule[],
  context: FileEvaluationContext,
): FileEvaluationResult {
  const platform = context.platform ?? process.platform
  const resolved = resolvePathWithNonExistentTail(op.rawPath, context.baseDir ?? context.workspaceDir, {
    platform,
    homeDir: context.homeDir,
    clientHome: context.clientHome,
  })
  if (!resolved.ok) {
    return {
      effect: 'deny',
      ruleId: `file.invalid-path.${resolved.reason}`,
      ruleNameZh: '非法文件路径或路径穿越',
      ruleNameEn: 'Invalid File Path or Traversal',
      resolvedPath: op.rawPath,
      normalizedPath: op.rawPath,
      action: op.action,
      onNonInteractive: 'deny',
      allowSessionRemember: false,
    }
  }

  const boundary = context.boundary
  if (boundary !== undefined && boundary.mode !== 'host') {
    const allowedRoots = boundary.mode === 'workspace'
      ? [context.workspaceDir]
      : [...(boundary.roots ?? []), context.workspaceDir]
    const resolvedRoots = allowedRoots
      .map(root => resolvePathWithNonExistentTail(root, context.workspaceDir, { platform, homeDir: context.homeDir, clientHome: context.clientHome }))
      .filter((item): item is Extract<typeof item, { ok: true }> => item.ok)
      .map(item => item.resolved)
    const inside = resolvedRoots.some(root => isPathInsideRoot(root, resolved.resolved, platform))
    // Builtin read-only managed enterprise resources (knowledge & managed skills) remain readable
    // under workspace/roots boundary; metadata denies (.ledger.json, .objects/**, etc.) still apply below.
    const isManagedReadonlyAllow = op.action === 'read' && rules.some(rule =>
      rule.source === 'builtin'
      && rule.effect === 'allow'
      && (rule.id === 'builtin.dsmatrix.enterprise-knowledge-read' || rule.id === 'builtin.dsmatrix.enterprise-skills-read')
      && rule.actions.includes('read')
      && matchesPathRule(resolved.normalizedForCompare, expandPatternBase(rule.pathPattern, context)),
    )
    if (!inside && !isManagedReadonlyAllow) {
      return {
        effect: 'deny',
        ruleId: 'file.boundary.outside',
        ruleNameZh: '超出受管文件访问边界',
        ruleNameEn: 'Path Outside Allowed File Boundary',
        resolvedPath: resolved.resolved,
        normalizedPath: resolved.normalizedForCompare,
        action: op.action,
        onNonInteractive: 'deny',
        allowSessionRemember: false,
      }
    }
  }

  const matched: Array<{ rule: FileAccessRule; specificity: number }> = []
  for (const rule of rules) {
    if (!rule.actions.includes(op.action)) continue
    const normPattern = expandPatternBase(rule.pathPattern, context)
    if (matchesPathRule(resolved.normalizedForCompare, normPattern)) {
      matched.push({ rule, specificity: patternSpecificity(normPattern) })
    }
  }

  if (matched.length === 0) {
    return {
      effect: 'allow',
      ruleId: 'file.default-allow',
      ruleNameZh: '默认允许的文件访问',
      ruleNameEn: 'Allowed File Access',
      resolvedPath: resolved.resolved,
      normalizedPath: resolved.normalizedForCompare,
      action: op.action,
      onNonInteractive: 'allow',
      allowSessionRemember: false,
    }
  }

  // Allow specific read exceptions inside SSH (e.g. ~/.ssh/*.pub, ~/.ssh/known_hosts, ~/.ssh/config)
  // to override the builtin directory rule ONLY when both are builtin rules and the allow rule is strictly more specific.
  const enterpriseOrUserDenies = matched.filter(m => m.rule.effect === 'deny' && m.rule.source !== 'builtin')
  if (enterpriseOrUserDenies.length > 0) {
    enterpriseOrUserDenies.sort((a, b) => b.specificity - a.specificity)
    const first = enterpriseOrUserDenies[0]
    if (first === undefined) return {
      effect: 'allow',
      ruleId: 'file.default-allow',
      ruleNameZh: '默认允许的文件访问',
      ruleNameEn: 'Allowed File Access',
      resolvedPath: resolved.resolved,
      normalizedPath: resolved.normalizedForCompare,
      action: op.action,
      onNonInteractive: 'allow',
      allowSessionRemember: false,
    }
    const winner = first.rule
    const label = labelForFileRule(winner)
    return {
      effect: 'deny',
      ruleId: winner.id,
      ruleNameZh: label.zh,
      ruleNameEn: label.en,
      resolvedPath: resolved.resolved,
      normalizedPath: resolved.normalizedForCompare,
      action: op.action,
      onNonInteractive: 'deny',
      allowSessionRemember: false,
    }
  }

  // Sort by specificity descending; at equal specificity: deny > prompt > allow.
  // Resolve builtin-specific allow exceptions (e.g. ~/.ssh/*.pub, enterprise/dsh/knowledge/**) against coarser builtin rules
  // first, so adding an enterprise/user prompt or allow rule never turns an excepted path back into a coarse builtin deny.
  const effectOrder: Record<RuleEffect, number> = { deny: 3, prompt: 2, allow: 1 }
  const builtinMatches = matched.filter(m => m.rule.source === 'builtin')
  const nonBuiltinMatches = matched.filter(m => m.rule.source !== 'builtin')
  const builtinSpecificAllow = builtinMatches.find(m =>
    m.rule.effect === 'allow'
    && builtinMatches.every(other => other.rule.effect === 'allow' || m.specificity > other.specificity),
  )
  const nonBuiltinPrompts = nonBuiltinMatches.filter(m => m.rule.effect === 'prompt')
  const effectiveMatched = builtinSpecificAllow !== undefined
    ? (nonBuiltinPrompts.length > 0 ? nonBuiltinMatches : [builtinSpecificAllow, ...nonBuiltinMatches])
    : matched

  if (builtinSpecificAllow !== undefined && nonBuiltinMatches.length === 0) {
    const label = labelForFileRule(builtinSpecificAllow.rule)
    return {
      effect: 'allow',
      ruleId: builtinSpecificAllow.rule.id,
      ruleNameZh: label.zh,
      ruleNameEn: label.en,
      resolvedPath: resolved.resolved,
      normalizedPath: resolved.normalizedForCompare,
      action: op.action,
      onNonInteractive: 'allow',
      allowSessionRemember: false,
    }
  }

  const anyDeny = effectiveMatched.filter(m => m.rule.effect === 'deny')
  if (anyDeny.length > 0) {
    anyDeny.sort((a, b) => b.specificity - a.specificity)
    const first = anyDeny[0]
    if (first !== undefined) {
      const winner = first.rule
      const label = labelForFileRule(winner)
      return {
        effect: 'deny',
        ruleId: winner.id,
        ruleNameZh: label.zh,
        ruleNameEn: label.en,
        resolvedPath: resolved.resolved,
        normalizedPath: resolved.normalizedForCompare,
        action: op.action,
        onNonInteractive: 'deny',
        allowSessionRemember: false,
      }
    }
  }

  effectiveMatched.sort((a, b) => {
    if (b.specificity !== a.specificity) return b.specificity - a.specificity
    return effectOrder[b.rule.effect] - effectOrder[a.rule.effect]
  })
  const topMatch = effectiveMatched[0]
  if (topMatch === undefined) {
    return {
      effect: 'allow',
      ruleId: 'file.default-allow',
      ruleNameZh: '默认允许的文件访问',
      ruleNameEn: 'Allowed File Access',
      resolvedPath: resolved.resolved,
      normalizedPath: resolved.normalizedForCompare,
      action: op.action,
      onNonInteractive: 'allow',
      allowSessionRemember: false,
    }
  }
  const winner = topMatch.rule
  const label = labelForFileRule(winner)

  if (winner.effect === 'prompt' && op.action === 'read') {
    if (context.sessionAllowedPaths?.has(formatSessionPathAllowanceKey('read', resolved.normalizedForCompare)) === true) {
      return {
        effect: 'allow',
        ruleId: `${winner.id}.session-allowed`,
        ruleNameZh: label.zh,
        ruleNameEn: label.en,
        resolvedPath: resolved.resolved,
        normalizedPath: resolved.normalizedForCompare,
        action: op.action,
        onNonInteractive: 'allow',
        allowSessionRemember: true,
      }
    }
    if (
      (winner.id === 'builtin.env.file' || winner.id === 'builtin.env.local' || winner.id === 'builtin.env.scoped-local')
      && context.trustedEnvWorkspaces !== undefined
      && context.trustedEnvWorkspaces.size > 0
      && [...context.trustedEnvWorkspaces].some(root => isPathInsideRoot(root, resolved.resolved, platform))
    ) {
      return {
        effect: 'allow',
        ruleId: `${winner.id}.trusted-allowed`,
        ruleNameZh: label.zh,
        ruleNameEn: label.en,
        resolvedPath: resolved.resolved,
        normalizedPath: resolved.normalizedForCompare,
        action: op.action,
        onNonInteractive: 'allow',
        allowSessionRemember: true,
      }
    }
  }

  return {
    effect: winner.effect,
    ruleId: winner.id,
    ruleNameZh: label.zh,
    ruleNameEn: label.en,
    resolvedPath: resolved.resolved,
    normalizedPath: resolved.normalizedForCompare,
    action: op.action,
    onNonInteractive: winner.onNonInteractive ?? 'deny',
    allowSessionRemember: winner.effect === 'prompt' && op.action === 'read' && !CORE_PRIVATE_KEY_RULE_IDS.has(winner.id),
  }
}

export function parseApplyPatchTargets(patchText: string): Array<{ path: string; action: FileAction }> {
  const out: Array<{ path: string; action: FileAction }> = []
  for (const rawLine of patchText.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.startsWith('*** Add File:')) {
      const target = line.slice('*** Add File:'.length).trim()
      if (target !== '') out.push({ path: target, action: 'write' })
    } else if (line.startsWith('*** Update File:')) {
      const target = line.slice('*** Update File:'.length).trim()
      if (target !== '') out.push({ path: target, action: 'write' })
    } else if (line.startsWith('*** Delete File:')) {
      const target = line.slice('*** Delete File:'.length).trim()
      if (target !== '') out.push({ path: target, action: 'delete' })
    } else if (line.startsWith('*** Move to:')) {
      const target = line.slice('*** Move to:'.length).trim()
      if (target !== '') out.push({ path: target, action: 'write' })
    }
  }
  return out
}

function readStringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = args[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return undefined
}

const ENV_PATTERN_PROBE_RE = /(?:^|[/\\])\.env(?:\.local|\.\*|\*|\.[^/\\]+\.local)?$/iu

export function extractFileOperationsFromToolCall(
  toolName: string,
  rawArgs: unknown,
  workspaceDir: string,
): FileOperation[] {
  if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    if (toolName === 'glob' || toolName === 'grep') {
      return [{ rawPath: workspaceDir, action: 'read', toolName }]
    }
    return []
  }
  const args = rawArgs as Record<string, unknown>

  if (toolName === 'read' || toolName === 'read_image' || toolName === 'document_render' || toolName === 'document_convert' || toolName === 'document_recalculate') {
    const target = readStringArg(args, ['file_path', 'filePath', 'path', 'input', 'source'])
    return target !== undefined ? [{ rawPath: target, action: 'read', toolName }] : []
  }

  if (toolName === 'write' || toolName === 'edit' || toolName === 'str_replace_editor') {
    const target = readStringArg(args, ['file_path', 'filePath', 'path'])
    return target !== undefined ? [{ rawPath: target, action: 'write', toolName }] : []
  }

  if (toolName === 'apply_patch') {
    const patchText = readStringArg(args, ['patch', 'input', 'patchText', 'diff'])
    if (patchText === undefined) return []
    return parseApplyPatchTargets(patchText).map(item => ({
      rawPath: item.path,
      action: item.action,
      toolName,
    }))
  }

  if (toolName === 'glob' || toolName === 'grep') {
    const ops: FileOperation[] = []
    const baseTarget = readStringArg(args, ['path', 'directory', 'cwd', 'dir']) ?? workspaceDir
    ops.push({ rawPath: baseTarget, action: 'read', toolName })

    const patternKeys = toolName === 'grep' ? ['include', 'glob'] : ['pattern', 'glob', 'include']
    let addedEnvProbe = false
    for (const key of patternKeys) {
      const patternArg = readStringArg(args, [key])
      if (patternArg === undefined) continue
      const unifiedPat = patternArg.trim().replace(/\\/gu, '/')
      // Extract static prefix before the first glob wildcard when pattern points outside workspace or into special roots.
      if (
        unifiedPat.startsWith('..')
        || unifiedPat.includes('/../')
        || unifiedPat.endsWith('/..')
        || unifiedPat.startsWith('~')
        || unifiedPat.startsWith('<clientHome>')
        || unifiedPat.startsWith('/')
        || /^[A-Za-z]:\//u.test(unifiedPat)
      ) {
        const wildcardIdx = unifiedPat.search(/[*?[{]/u)
        const staticPrefix = (wildcardIdx >= 0 ? unifiedPat.slice(0, wildcardIdx) : unifiedPat).replace(/\/+$/u, '')
        if (staticPrefix !== '') {
          const probeTarget = (
            staticPrefix.startsWith('~')
            || staticPrefix.startsWith('<clientHome>')
            || staticPrefix.startsWith('/')
            || /^[A-Za-z]:\//u.test(staticPrefix)
          )
            ? staticPrefix
            : join(baseTarget, staticPrefix)
          ops.push({
            rawPath: probeTarget,
            action: 'read',
            toolName,
            isSearchPattern: true,
          })
        }
      }
      const probeName = basename(unifiedPat)
      if (!addedEnvProbe && (ENV_PATTERN_PROBE_RE.test(patternArg) || isProtectedEnvFilename(probeName))) {
        ops.push({
          rawPath: join(baseTarget, probeName.includes('*') ? '.env' : probeName),
          action: 'read',
          toolName,
          isSearchPattern: true,
        })
        addedEnvProbe = true
      }
    }
    return ops
  }

  return []
}

export function isProtectedSearchResultPath(
  filePath: string,
  rules: readonly FileAccessRule[],
  context: FileEvaluationContext,
): boolean {
  const result = evaluateFileAccess(
    { rawPath: filePath, action: 'read', toolName: 'grep' },
    rules,
    context,
  )
  return result.effect !== 'allow'
}
