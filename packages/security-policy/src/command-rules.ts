import { basename, join } from 'node:path'
import type {
  CommandPolicyConfig,
  CommandRiskCategory,
  FileAccessRule,
  FileAction,
  RuleEffect,
} from './catalog.ts'
import {
  decodeAnsiCSingleQuoted,
  extractEmbeddedScripts,
  extractFindPlans,
  extractPipeTargetCandidates,
  extractXargsPlan,
  inspectInlineScript,
  isPassthroughPipeFilter,
  isPythonCommandName,
} from './command-inline.ts'
import { validateSafeRegexPattern } from './dlp.ts'
import { buildBuiltinFileRules, evaluateFileAccess, type FileEvaluationContext } from './file-rules.ts'
import { isPathInsideRoot, normalizePathForCompare, resolvePathWithNonExistentTail } from './path-fence.ts'

export interface CommandEvaluationResult {
  effect: RuleEffect
  category?: CommandRiskCategory | 'custom'
  ruleId: string
  ruleNameZh: string
  ruleNameEn: string
  matchedSegment?: string
  onNonInteractive: 'deny' | 'allow'
  allowSessionRemember: boolean
}

export interface ShellToken {
  value: string
  hadQuotes: boolean
  singleQuotedOnly: boolean
  hasSubstitution: boolean
  substitutions: string[]
}

export interface ParsedCommandSegment {
  tokens: ShellToken[]
  redirectionTargets: string[]
  inputRedirectionTargets: string[]
  redirectionSubstitutions: string[]
  hereStrings?: string[]
  unterminatedQuote?: boolean
  operatorAfter?: string
  raw: string
}

const MAX_RECURSION_DEPTH = 4

function extractCommandSubstitutions(input: string, startIndex: number): { content: string; endIndex: number } {
  let depth = 1
  let i = startIndex
  let inSingle = false
  let inDouble = false
  let escaped = false
  while (i < input.length && depth > 0) {
    const ch = input[i]
    if (escaped) {
      escaped = false
      i += 1
      continue
    }
    if (ch === '\\' && !inSingle) {
      escaped = true
      i += 1
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      i += 1
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      i += 1
      continue
    }
    if (!inSingle) {
      if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
    }
    i += 1
  }
  const end = depth === 0 ? i - 1 : input.length
  return { content: input.slice(startIndex, end), endIndex: i }
}

function extractParamExpansion(input: string, startIndex: number): { endIndex: number; substitutions: string[] } {
  const substitutions: string[] = []
  let depth = 1
  let i = startIndex
  let inSingle = false
  let inDouble = false
  let escaped = false
  while (i < input.length && depth > 0) {
    const ch = input.charAt(i)
    if (escaped) {
      escaped = false
      i += 1
      continue
    }
    if (ch === '\\' && !inSingle) {
      escaped = true
      i += 1
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      i += 1
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      i += 1
      continue
    }
    if (!inSingle) {
      if (ch === '$' && input[i + 1] === '(') {
        const sub = extractCommandSubstitutions(input, i + 2)
        substitutions.push(sub.content)
        i = sub.endIndex
        continue
      }
      if (ch === '$' && input[i + 1] === '{') {
        depth += 1
        i += 2
        continue
      }
      if (ch === '`') {
        i += 1
        const btStart = i
        while (i < input.length && input[i] !== '`') {
          if (input[i] === '\\' && i + 1 < input.length) {
            i += 2
            continue
          }
          i += 1
        }
        substitutions.push(input.slice(btStart, i))
        if (i < input.length) i += 1
        continue
      }
      if (ch === '}') {
        depth -= 1
        i += 1
        continue
      }
    }
    i += 1
  }
  return { endIndex: i, substitutions }
}

const CMD_DELETE_SWITCH_RE = /^\/(?:s|q|p|f|a(?::[a-z-]+)?)$/iu

export function tokenizeShellSegments(command: string, platform: NodeJS.Platform = process.platform): ParsedCommandSegment[] {
  const segments: ParsedCommandSegment[] = []
  let tokens: ShellToken[] = []
  let redirectionTargets: string[] = []
  let inputRedirectionTargets: string[] = []
  let redirectionSubstitutions: string[] = []
  let hereStrings: string[] = []
  let segUnterminatedQuote = false
  let segStart = 0

  let curValue = ''
  let hasToken = false
  let hadQuotes = false
  let hasNonSingle = false
  let hasSubstitution = false
  let substitutions: string[] = []
  let expectRedirectMode: 'none' | 'output' | 'input' | 'herestring' = 'none'

  const flushToken = (): void => {
    if (!hasToken) return
    const tok: ShellToken = {
      value: curValue,
      hadQuotes,
      singleQuotedOnly: hadQuotes && !hasNonSingle,
      hasSubstitution,
      substitutions,
    }
    if (expectRedirectMode === 'output') {
      redirectionTargets.push(tok.value)
      if (tok.substitutions.length > 0) redirectionSubstitutions.push(...tok.substitutions)
      expectRedirectMode = 'none'
    } else if (expectRedirectMode === 'input') {
      inputRedirectionTargets.push(tok.value)
      if (tok.substitutions.length > 0) redirectionSubstitutions.push(...tok.substitutions)
      expectRedirectMode = 'none'
    } else if (expectRedirectMode === 'herestring') {
      hereStrings.push(tok.value)
      if (tok.substitutions.length > 0) redirectionSubstitutions.push(...tok.substitutions)
      expectRedirectMode = 'none'
    } else {
      tokens.push(tok)
    }
    curValue = ''
    hasToken = false
    hadQuotes = false
    hasNonSingle = false
    hasSubstitution = false
    substitutions = []
  }

  const flushSegment = (operatorAfter: string | undefined, endIdx: number): void => {
    flushToken()
    if (
      tokens.length > 0
      || redirectionTargets.length > 0
      || inputRedirectionTargets.length > 0
      || redirectionSubstitutions.length > 0
      || hereStrings.length > 0
      || segUnterminatedQuote
    ) {
      segments.push({
        tokens,
        redirectionTargets,
        inputRedirectionTargets,
        redirectionSubstitutions,
        ...(hereStrings.length > 0 ? { hereStrings } : {}),
        ...(segUnterminatedQuote ? { unterminatedQuote: true } : {}),
        ...(operatorAfter !== undefined ? { operatorAfter } : {}),
        raw: command.slice(segStart, endIdx).trim(),
      })
    }
    tokens = []
    redirectionTargets = []
    inputRedirectionTargets = []
    redirectionSubstitutions = []
    hereStrings = []
    segUnterminatedQuote = false
    expectRedirectMode = 'none'
    segStart = endIdx
  }

  let i = 0
  while (i < command.length) {
    const ch = command.charAt(i)
    const next = command[i + 1]

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken()
      i += 1
      continue
    }

    if (ch === '#' && !hasToken) {
      // POSIX shell comment runs until newline (preserving `\n` so the next line starts a new segment).
      while (i < command.length && command[i] !== '\n') i += 1
      continue
    }

    if (ch === '\n' || ch === ';') {
      flushSegment(ch, i)
      i += 1
      segStart = i
      continue
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flushSegment(ch + next, i)
      i += 2
      segStart = i
      continue
    }

    if (ch === '&' && next === '>') {
      flushToken()
      i += command[i + 2] === '>' ? 3 : 2
      expectRedirectMode = 'output'
      continue
    }

    if (ch === '&') {
      flushSegment('&', i)
      i += 1
      segStart = i
      continue
    }

    if (ch === '|') {
      flushSegment('|', i)
      i += 1
      segStart = i
      continue
    }

    // Process substitution `<(...)` or `>(...)` must be matched before `<` / `>` redirection.
    if ((ch === '<' || ch === '>') && next === '(') {
      const sub = extractCommandSubstitutions(command, i + 2)
      hasToken = true
      hasNonSingle = true
      hasSubstitution = true
      substitutions.push(sub.content)
      curValue += `${ch}(${sub.content})`
      i = sub.endIndex
      continue
    }

    if (ch === '>' || (!hasToken && (ch === '1' || ch === '2') && next === '>')) {
      flushToken()
      if (ch !== '>') i += 1
      if (command[i + 1] === '&') {
        // FD duplication such as `2>&1` or `>&-`: consume target descriptor instead of splitting on `&`.
        i += 2
        while (i < command.length && /[0-9-]/.test(command.charAt(i))) i += 1
        continue
      }
      if (command[i + 1] === '>') i += 2
      else i += 1
      expectRedirectMode = 'output'
      continue
    }

    if (ch === '<' || (!hasToken && ch === '0' && next === '<')) {
      flushToken()
      if (ch !== '<') i += 1
      if (command[i + 1] === '&') {
        i += 2
        while (i < command.length && /[0-9-]/.test(command.charAt(i))) i += 1
        continue
      }
      if (command[i + 1] === '<') {
        if (command[i + 2] === '<') {
          i += 3
          expectRedirectMode = 'herestring'
        } else {
          // Here-doc `<<`: consume operator without treating delimiter as file path.
          i += 2
        }
      } else {
        i += 1
        expectRedirectMode = 'input'
      }
      continue
    }

    // ANSI-C `$'...'` and Bash locale `$"..."` quoting must decode before command/path classification.
    if (ch === '$' && next === "'") {
      hasToken = true
      hadQuotes = true
      const decoded = decodeAnsiCSingleQuoted(command, i + 2)
      curValue += decoded.value
      if (decoded.unterminated) segUnterminatedQuote = true
      i = decoded.endIndex
      continue
    }

    if (ch === "'") {
      hasToken = true
      hadQuotes = true
      i += 1
      while (i < command.length && command[i] !== "'") {
        curValue += command[i]
        i += 1
      }
      if (i < command.length) i += 1
      else segUnterminatedQuote = true
      continue
    }

    if (ch === '"' || (ch === '$' && next === '"')) {
      hasToken = true
      hadQuotes = true
      hasNonSingle = true
      i += ch === '$' ? 2 : 1
      while (i < command.length && command[i] !== '"') {
        const inner = command.charAt(i)
        const nextInner = command[i + 1]
        if (
          inner === '\\'
          && nextInner !== undefined
          && (nextInner === '"' || nextInner === '\\' || nextInner === '$' || nextInner === '`' || nextInner === '\n')
        ) {
          curValue += nextInner
          i += 2
          continue
        }
        if (inner === '$' && command[i + 1] === '(') {
          const sub = extractCommandSubstitutions(command, i + 2)
          hasSubstitution = true
          substitutions.push(sub.content)
          curValue += `$(${sub.content})`
          i = sub.endIndex
          continue
        }
        if (inner === '`') {
          i += 1
          const btStart = i
          while (i < command.length && command[i] !== '`') {
            if (command[i] === '\\' && i + 1 < command.length) { i += 2; continue }
            i += 1
          }
          const btContent = command.slice(btStart, i)
          hasSubstitution = true
          substitutions.push(btContent)
          curValue += `\`${btContent}\``
          if (i < command.length) i += 1
          continue
        }
        curValue += inner
        i += 1
      }
      if (i < command.length) i += 1
      else segUnterminatedQuote = true
      continue
    }

    if (ch === '$' && next === '{') {
      hasToken = true
      hasNonSingle = true
      const exp = extractParamExpansion(command, i + 2)
      if (exp.substitutions.length > 0) {
        hasSubstitution = true
        substitutions.push(...exp.substitutions)
      }
      curValue += command.slice(i, exp.endIndex)
      i = exp.endIndex
      continue
    }

    if (ch === '$' && next === '(') {
      hasToken = true
      hasNonSingle = true
      hasSubstitution = true
      const sub = extractCommandSubstitutions(command, i + 2)
      substitutions.push(sub.content)
      curValue += `$(${sub.content})`
      i = sub.endIndex
      continue
    }

    // Subshell `(...)` and standalone group `{ ...; }` delimiters split command boundaries so `(rm -rf /)` is classified.
    if (ch === '(' || ch === ')') {
      flushSegment(ch, i)
      i += 1
      segStart = i
      continue
    }
    if ((ch === '{' || ch === '}') && !hasToken && (next === undefined || /[\s;()|&]/u.test(next))) {
      flushSegment(ch, i)
      i += 1
      segStart = i
      continue
    }

    if (ch === '`') {
      hasToken = true
      hasNonSingle = true
      hasSubstitution = true
      i += 1
      const btStart = i
      while (i < command.length && command[i] !== '`') {
        if (command[i] === '\\' && i + 1 < command.length) { i += 2; continue }
        i += 1
      }
      const btContent = command.slice(btStart, i)
      substitutions.push(btContent)
      curValue += `\`${btContent}\``
      if (i < command.length) i += 1
      continue
    }

    if (ch === '\\' && next !== undefined) {
      if (platform !== 'win32') {
        // POSIX line continuation `\<newline>` is removed completely; any other `\X` unescapes to literal `X`.
        if (next === '\n') {
          i += 2
          continue
        }
        hasToken = true
        hasNonSingle = true
        curValue += next
        i += 2
        continue
      }
      if (/[\s;&|<>()$`"'\\]/u.test(next)) {
        hasToken = true
        hasNonSingle = true
        curValue += next
        i += 2
        continue
      }
    }

    hasToken = true
    hasNonSingle = true
    curValue += ch
    i += 1
  }

  flushSegment(undefined, command.length)
  return segments
}

const SAFE_WORKSPACE_BUILD_DIRS = new Set([
  'dist',
  'build',
  'node_modules',
  '.turbo',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  'out',
  '.build',
])

const CATEGORY_LABELS: Record<CommandRiskCategory, { zh: string; en: string }> = {
  'destructive-fs': { zh: '高危破坏性文件或磁盘删除命令', en: 'Destructive Filesystem / Disk Command' },
  'remote-pipe-exec': { zh: '远程下载直接管道执行（T1059）', en: 'Remote Download Pipe Execution (T1059)' },
  'credential-path-access': { zh: '命令访问受保护凭据路径（T1552）', en: 'Command Accessing Protected Credential Path (T1552)' },
  'script-proxy-encoded': { zh: '编码混淆或代理脚本执行（T1059/T1218）', en: 'Encoded or Proxy Script Execution (T1059/T1218)' },
  'persistence-schedule': { zh: '计划任务或持久化配置修改（T1053）', en: 'Scheduled Task or Persistence Modification (T1053)' },
  'privilege-system-config': { zh: '提权或系统服务配置修改（T1112/T1548）', en: 'Privilege Escalation or System Config Change (T1112/T1548)' },
}

const DEFAULT_CATEGORY_EFFECTS: Record<CommandRiskCategory, { effect: RuleEffect; onNonInteractive: 'deny' | 'allow' }> = {
  'destructive-fs': { effect: 'deny', onNonInteractive: 'deny' },
  'remote-pipe-exec': { effect: 'deny', onNonInteractive: 'deny' },
  'credential-path-access': { effect: 'prompt', onNonInteractive: 'deny' },
  'script-proxy-encoded': { effect: 'prompt', onNonInteractive: 'deny' },
  'persistence-schedule': { effect: 'prompt', onNonInteractive: 'deny' },
  'privilege-system-config': { effect: 'prompt', onNonInteractive: 'deny' },
}

const EFFECT_RANK: Record<RuleEffect, number> = {
  allow: 0,
  prompt: 1,
  deny: 2,
}

function normalizeCmdName(raw: string): string {
  const base = basename(raw.replace(/\\/gu, '/')).toLowerCase()
  return base.endsWith('.exe') || base.endsWith('.cmd') || base.endsWith('.bat')
    ? base.slice(0, -4)
    : base
}

function isEnvAssignment(tok: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)
}

const ENV_LONG_VALUE_FLAGS = new Set(['--unset', '--chdir', '--split-string'])
const ENV_SHORT_VALUE_CHARS = new Set(['u', 'C', 'S'])
const SUDO_SHORT_VALUE_CHARS = new Set(['u', 'g', 'C', 'D', 'h', 'p', 'r', 't', 'T', 'U'])
const SUDO_LONG_VALUE_FLAGS = new Set([
  '--user', '--group', '--close-from', '--chdir',
  '--host', '--prompt', '--role', '--type',
  '--command-timeout', '--other-user',
])

interface LeadingCommandInfo {
  cmd: string
  cmdIndex: number
  args: ShellToken[]
  wrappers: string[]
  embeddedCommands: string[]
  chdir?: string
}

function quoteForEmbedded(value: string): string {
  return value === '' || /[\s"'\\$`|;&<>()]/u.test(value) ? `'${value.replace(/'/gu, "'\\''")}'` : value
}

export function extractLeadingCommand(tokens: readonly ShellToken[]): LeadingCommandInfo {
  let idx = 0
  const wrappers: string[] = []
  const embeddedCommands: string[] = []
  let chdir: string | undefined

  while (idx < tokens.length) {
    while (idx < tokens.length) {
      const current = tokens[idx]
      if (current === undefined || !isEnvAssignment(current.value)) break
      idx += 1
    }
    const firstToken = tokens[idx]
    if (firstToken === undefined) {
      const lastWrapper = wrappers[wrappers.length - 1] ?? ''
      return { cmd: lastWrapper, cmdIndex: Math.max(0, idx - 1), args: [], wrappers, embeddedCommands, ...(chdir !== undefined ? { chdir } : {}) }
    }
    const first = normalizeCmdName(firstToken.value)
    if (first === 'env') {
      wrappers.push(first)
      idx += 1
      let pendingSplit: string | undefined
      while (idx < tokens.length) {
        const current = tokens[idx]
        if (current === undefined) break
        const val = current.value
        if (val === '--') { idx += 1; break }
        if (val === '--chdir') { const d = tokens[idx + 1]?.value; if (d) chdir = d; idx += 2; continue }
        if (val.startsWith('--chdir=')) { const d = val.slice('--chdir='.length); if (d !== '') chdir = d; idx += 1; continue }
        if (val === '--split-string') { pendingSplit = tokens[idx + 1]?.value; idx += 2; continue }
        if (val.startsWith('--split-string=')) { pendingSplit = val.slice('--split-string='.length); idx += 1; continue }
        if (ENV_LONG_VALUE_FLAGS.has(val)) { idx += 2; continue }
        if (val.startsWith('-') && !val.startsWith('--') && val.length > 1) {
          let consumedNext = false
          for (let j = 1; j < val.length; j += 1) {
            const ch = val.charAt(j)
            if (!ENV_SHORT_VALUE_CHARS.has(ch)) continue
            const attached = val.slice(j + 1)
            const flagVal = attached !== '' ? attached : tokens[idx + 1]?.value
            if (attached === '') consumedNext = true
            if (ch === 'C' && flagVal !== undefined && flagVal !== '') chdir = flagVal
            else if (ch === 'S' && flagVal !== undefined) pendingSplit = flagVal
            break
          }
          idx += consumedNext ? 2 : 1
          continue
        }
        if (val.startsWith('-') || isEnvAssignment(val)) { idx += 1; continue }
        break
      }
      if (pendingSplit !== undefined) {
        const trailing = tokens.slice(idx).map(t => quoteForEmbedded(t.value))
        embeddedCommands.push(trailing.length > 0 ? `${pendingSplit} ${trailing.join(' ')}` : pendingSplit)
      }
      continue
    }
    if (first === 'command' || first === 'nohup' || first === 'time' || first === 'builtin' || first === 'setsid') {
      wrappers.push(first)
      idx += 1
      while (idx < tokens.length) {
        const val = tokens[idx]?.value
        if (val === undefined) break
        if (val === '--') { idx += 1; break }
        if (val.startsWith('-')) { idx += 1; continue }
        break
      }
      continue
    }
    if (first === 'exec') {
      wrappers.push(first)
      idx += 1
      while (idx < tokens.length) {
        const val = tokens[idx]?.value
        if (val === undefined) break
        if (val === '--') { idx += 1; break }
        if (val === '-a') { idx += 2; continue }
        if (val.startsWith('-')) { idx += 1; continue }
        break
      }
      continue
    }
    if (first === 'timeout') {
      wrappers.push(first)
      idx += 1
      let sawDuration = false
      while (idx < tokens.length) {
        const val = tokens[idx]?.value
        if (val === undefined) break
        if (val === '--') { idx += 1; if (!sawDuration) idx += 1; break }
        if (val === '-s' || val === '--signal' || val === '-k' || val === '--kill-after') { idx += 2; continue }
        if (val.startsWith('-')) { idx += 1; continue }
        if (!sawDuration) { sawDuration = true; idx += 1; continue }
        break
      }
      continue
    }
    if (first === 'nice' || first === 'ionice' || first === 'stdbuf') {
      wrappers.push(first)
      idx += 1
      while (idx < tokens.length) {
        const val = tokens[idx]?.value
        if (val === undefined) break
        if (val === '--') { idx += 1; break }
        if (
          (first === 'nice' && (val === '-n' || val === '--adjustment'))
          || (first === 'ionice' && (val === '-c' || val === '--class' || val === '-n' || val === '--classdata' || val === '-p' || val === '--pid'))
          || (first === 'stdbuf' && (val === '-i' || val === '-o' || val === '-e' || val === '--input' || val === '--output' || val === '--error'))
        ) { idx += 2; continue }
        if (val.startsWith('-')) { idx += 1; continue }
        break
      }
      continue
    }
    if (first === 'sudo') {
      wrappers.push(first)
      idx += 1
      while (idx < tokens.length) {
        const val = tokens[idx]?.value
        if (val === undefined) break
        if (val === '--') { idx += 1; break }
        if (val === '--chdir') { const d = tokens[idx + 1]?.value; if (d) chdir = d; idx += 2; continue }
        if (val.startsWith('--chdir=')) { const d = val.slice('--chdir='.length); if (d !== '') chdir = d; idx += 1; continue }
        if (SUDO_LONG_VALUE_FLAGS.has(val)) { idx += 2; continue }
        if (val.startsWith('-') && !val.startsWith('--') && val.length > 1) {
          let consumedNext = false
          for (let j = 1; j < val.length; j += 1) {
            const ch = val.charAt(j)
            if (!SUDO_SHORT_VALUE_CHARS.has(ch)) continue
            const attached = val.slice(j + 1)
            const flagVal = attached !== '' ? attached : tokens[idx + 1]?.value
            if (attached === '') consumedNext = true
            if (ch === 'D' && flagVal !== undefined && flagVal !== '') chdir = flagVal
            break
          }
          idx += consumedNext ? 2 : 1
          continue
        }
        if (val.startsWith('-') || isEnvAssignment(val)) { idx += 1; continue }
        break
      }
      continue
    }
    return {
      cmd: first,
      cmdIndex: idx,
      args: tokens.slice(idx + 1),
      wrappers,
      embeddedCommands,
      ...(chdir !== undefined ? { chdir } : {}),
    }
  }

  const lastWrapper = wrappers[wrappers.length - 1] ?? ''
  return { cmd: lastWrapper, cmdIndex: Math.max(0, idx - 1), args: [], wrappers, embeddedCommands, ...(chdir !== undefined ? { chdir } : {}) }
}

function isNonExecutingLiteralSlot(cmd: string, args: readonly ShellToken[], argIndex: number): boolean {
  const token = args[argIndex]
  if (token === undefined || token.hasSubstitution) return false
  if (cmd === 'echo' || cmd === 'printf') return true
  if (cmd === 'git') {
    const prev = argIndex > 0 ? (args[argIndex - 1]?.value ?? '') : ''
    if (prev === '-m' || prev === '--message') return true
  }
  if (cmd === 'rg' || cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep') {
    // If pattern was already supplied via `-e`/`--regexp`/`-f`/`--file`, all positional args are paths.
    let patternProvidedByFlag = false
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? ''
      if (val === '--') break
      if (
        val === '-e'
        || val === '--regexp'
        || val === '-f'
        || val === '--file'
        || val.startsWith('--regexp=')
        || val.startsWith('--file=')
        || (val.startsWith('-e') && val.length > 2)
        || (val.startsWith('-f') && val.length > 2)
      ) {
        patternProvidedByFlag = true
        break
      }
    }
    if (patternProvidedByFlag) return false
    // First non-flag argument is the search pattern, not a path or subcommand.
    let nonFlagIdx = 0
    let afterDoubleDash = false
    for (let i = 0; i <= argIndex; i += 1) {
      const val = args[i]?.value ?? ''
      if (!afterDoubleDash && val === '--') {
        if (i === argIndex) return false
        afterDoubleDash = true
        continue
      }
      if (afterDoubleDash || !val.startsWith('-')) {
        if (i === argIndex && nonFlagIdx === 0) return true
        nonFlagIdx += 1
      }
    }
  }
  return false
}

function extractPathCandidatesFromToken(rawToken: string): string[] {
  const candidates: string[] = []
  const trimmed = rawToken.trim()
  if (trimmed === '') return candidates

  // Handle `--flag=/path/to/file`, `--from-file=~/.ssh/id_rsa`, `if=~/.ssh/id_rsa`, `of=/dev/sda`, `-v ~/.ssh:/mnt`
  let body = trimmed
  const eqIdx = trimmed.indexOf('=')
  if (eqIdx > 0) {
    const lhs = trimmed.slice(0, eqIdx)
    if (trimmed.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_.-]*$/u.test(lhs)) {
      body = trimmed.slice(eqIdx + 1)
    }
  }
  const volumeMatch = /^([^:]+):(\/[^:]*)(?::(?:ro|rw|z|Z))?$/u.exec(body)
  if (volumeMatch !== null && volumeMatch[1] !== undefined) {
    candidates.push(volumeMatch[1])
  }
  candidates.push(body)
  // Strip curl/httpie-style leading `@`/`@+`/`<` file-upload prefixes and glued short flags such as `-i~/.ssh/id_rsa`.
  const strippedPrefix = body.replace(/^@?\+|^[<@]/u, '')
  if (strippedPrefix !== body && strippedPrefix !== '') candidates.push(strippedPrefix)
  if (/^-[A-Za-z](?:@?\+|[<@]|[~/\\$%.])/u.test(body)) {
    const afterFlag = body.slice(2)
    candidates.push(afterFlag)
    const strippedAfterFlag = afterFlag.replace(/^@?\+|^[<@]/u, '')
    if (strippedAfterFlag !== afterFlag && strippedAfterFlag !== '') candidates.push(strippedAfterFlag)
  }
  return candidates
}

function isSafeWorkspaceBuildCleanup(target: string, cwd: string, workspaceDir: string, platform: NodeJS.Platform): boolean {
  const resolved = resolvePathWithNonExistentTail(target, cwd, { platform })
  const ws = resolvePathWithNonExistentTail(workspaceDir, workspaceDir, { platform })
  if (!resolved.ok || !ws.ok) return false
  if (!isPathInsideRoot(ws.resolved, resolved.resolved, platform)) return false
  if (resolved.normalizedForCompare === ws.normalizedForCompare) return false
  const name = basename(resolved.resolved).toLowerCase()
  return SAFE_WORKSPACE_BUILD_DIRS.has(name)
}

function isDangerousRmTarget(target: string, cwd: string, context: FileEvaluationContext): boolean {
  const platform = context.platform ?? process.platform
  const trimmed = target.trim()
  if (
    trimmed === '/'
    || trimmed === '/*'
    || trimmed === '~'
    || trimmed === '~/'
    || trimmed === '$HOME'
    || trimmed === '${HOME}'
    || /^%USERPROFILE%[\\/]?$/iu.test(trimmed)
    || trimmed === '.'
    || trimmed === '..'
    || /^[A-Za-z]:[\\/]?$/u.test(trimmed)
  ) {
    return true
  }
  if (isSafeWorkspaceBuildCleanup(trimmed, cwd, context.workspaceDir, platform)) {
    return false
  }
  const resolved = resolvePathWithNonExistentTail(trimmed, cwd, {
    platform,
    homeDir: context.homeDir,
    clientHome: context.clientHome,
  })
  const ws = resolvePathWithNonExistentTail(context.workspaceDir, context.workspaceDir, { platform })
  const home = resolvePathWithNonExistentTail(context.homeDir, context.homeDir, { platform })
  if (!resolved.ok) return true
  if (ws.ok && resolved.normalizedForCompare === ws.normalizedForCompare) return true
  if (home.ok && resolved.normalizedForCompare === home.normalizedForCompare) return true
  if (ws.ok && !isPathInsideRoot(ws.resolved, resolved.resolved, platform)) return true
  return false
}

const SHELL_INTERPRETERS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell', 'python', 'python3', 'node',
  'iex', 'invoke-expression', 'source', '.', 'eval',
])
const PWSH_ENCODED_FLAG_RE = /^-e(?:c|n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?$/iu
const REMOTE_FETCHERS = new Set(['curl', 'wget', 'iwr', 'invoke-webrequest', 'irm', 'invoke-restmethod'])
const PERSISTENCE_FILES = new Set(['.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile'])

const BUILTIN_CREDENTIAL_PATH_RULES: readonly FileAccessRule[] = buildBuiltinFileRules({
  protectSensitiveRead: true,
  protectEnvFiles: false,
})

const DELETE_FILE_COMMANDS = new Set(['rm', 'rmdir', 'unlink', 'del', 'rd', 'remove-item', 'ri', 'shred'])
const WRITE_FILE_COMMANDS = new Set(['tee', 'touch', 'truncate', 'chmod', 'chown'])

function actionsForCommandArg(cmd: string, args: readonly ShellToken[], argIndex: number, rawToken: string): FileAction[] {
  if (DELETE_FILE_COMMANDS.has(cmd)) return ['delete']
  if (WRITE_FILE_COMMANDS.has(cmd)) return ['write']
  if (cmd === 'find' && args.some(a => a.value === '-delete')) return ['read', 'delete']
  if (cmd === 'dd') {
    if (/^of=/iu.test(rawToken)) return ['write']
    return ['read']
  }
  if (cmd === 'sed') {
    const inPlace = args.some(a => a.value === '-i' || a.value.startsWith('-i') || a.value === '--in-place' || a.value.startsWith('--in-place='))
    return inPlace ? ['read', 'write'] : ['read']
  }
  if (cmd === 'cp' || cmd === 'mv') {
    let targetDirArgIdx = -1
    let hasExplicitTargetDir = false
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? ''
      if (val === '--') break
      if (val === '-t' || val === '--target-directory') {
        hasExplicitTargetDir = true
        if (i + 1 < args.length) targetDirArgIdx = i + 1
        i += 1
        continue
      }
      if (val.startsWith('--target-directory=') || (val.length > 2 && /^-[a-zA-Z]*t/u.test(val))) {
        hasExplicitTargetDir = true
        if (i === argIndex) return ['write']
      }
    }
    if (hasExplicitTargetDir) {
      if (argIndex === targetDirArgIdx) return ['write']
      return cmd === 'mv' ? ['read', 'delete'] : ['read']
    }
    let lastPositionalIdx = -1
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? ''
      if (val !== '' && !val.startsWith('-')) lastPositionalIdx = i
    }
    if (argIndex === lastPositionalIdx && lastPositionalIdx >= 0) return ['write']
    return cmd === 'mv' ? ['read', 'delete'] : ['read']
  }
  return ['read']
}

function evaluateCommandCredentialPath(
  candidate: string,
  action: FileAction,
  config: CommandPolicyConfig | undefined,
  fileRules: readonly FileAccessRule[],
  fileContext: FileEvaluationContext,
  currentCwd: string,
  rawSegment: string,
): CommandEvaluationResult | undefined {
  const fileEval = evaluateFileAccess(
    { rawPath: candidate, action, toolName: 'bash' },
    fileRules,
    { ...fileContext, baseDir: currentCwd },
  )
  const catDecision = pickCategoryDecision('credential-path-access', config, rawSegment)
  if (fileEval.effect !== 'allow') {
    // Hard file denials (e.g., ~/.ssh/id_rsa or DSMatrix managed state) must never be downgraded by category settings.
    return fileEval.effect === 'deny'
      ? {
          ...catDecision,
          effect: 'deny',
          onNonInteractive: 'deny',
          allowSessionRemember: false,
        }
      : catDecision
  }
  // Keep credential-path-access effective even when files.protectSensitiveRead is turned off.
  if (fileEval.ruleId === 'file.default-allow' && catDecision.effect !== 'allow') {
    const credEval = evaluateFileAccess(
      { rawPath: candidate, action, toolName: 'bash' },
      BUILTIN_CREDENTIAL_PATH_RULES,
      { ...fileContext, baseDir: currentCwd, boundary: undefined },
    )
    if (credEval.effect !== 'allow') {
      return catDecision
    }
  }
  return undefined
}

function pickCategoryDecision(
  category: CommandRiskCategory,
  config: CommandPolicyConfig | undefined,
  matchedSegment: string,
): CommandEvaluationResult {
  const configured = config?.categories?.[category] ?? DEFAULT_CATEGORY_EFFECTS[category]
  const label = CATEGORY_LABELS[category]
  const allowSessionRemember = configured.effect === 'prompt'
    && category !== 'destructive-fs'
    && category !== 'remote-pipe-exec'
  return {
    effect: configured.effect,
    category,
    ruleId: `command.${category}`,
    ruleNameZh: label.zh,
    ruleNameEn: label.en,
    matchedSegment,
    onNonInteractive: configured.onNonInteractive ?? 'deny',
    allowSessionRemember,
  }
}

function stricterResult(
  current: CommandEvaluationResult | undefined,
  candidate: CommandEvaluationResult,
): CommandEvaluationResult {
  if (current === undefined) return candidate
  return EFFECT_RANK[candidate.effect] > EFFECT_RANK[current.effect] ? candidate : current
}

function evaluateSingleLevel(
  command: string,
  config: CommandPolicyConfig | undefined,
  fileRules: readonly FileAccessRule[],
  fileContext: FileEvaluationContext,
  depth: number,
  initialCwd: string,
): CommandEvaluationResult | undefined {
  if (depth > MAX_RECURSION_DEPTH || command.trim() === '') return undefined
  const platform = fileContext.platform ?? process.platform
  const segments = tokenizeShellSegments(command, platform)
  let worst: CommandEvaluationResult | undefined
  let currentCwd = initialCwd
  let pipeHasRemoteFetcher = false
  let pipeHasBase64Decode = false
  let pipeOriginRaw = ''
  let pipeInputTargets: string[] = []

  for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
    const seg = segments[sIdx]
    if (seg === undefined) continue
    const { cmd, args, wrappers, embeddedCommands, chdir } = extractLeadingCommand(seg.tokens)
    let segmentCwd = currentCwd
    if (chdir !== undefined) {
      const chdirRes = evaluateCommandCredentialPath(chdir, 'read', config, fileRules, fileContext, currentCwd, seg.raw)
      if (chdirRes !== undefined) worst = stricterResult(worst, chdirRes)
      const resolvedChdir = resolvePathWithNonExistentTail(chdir, currentCwd, {
        platform,
        homeDir: fileContext.homeDir,
        clientHome: fileContext.clientHome,
      })
      if (resolvedChdir.ok) segmentCwd = resolvedChdir.resolved
    }
    const isInterpreter = SHELL_INTERPRETERS.has(cmd) || isPythonCommandName(cmd)

    // 1. Recurse into any command substitutions $(...) / `...` / <(...) including redirection targets
    const allSubstitutions: string[] = [
      ...seg.tokens.flatMap(tok => tok.substitutions),
      ...seg.redirectionSubstitutions,
    ]
    for (const sub of allSubstitutions) {
      const subResult = evaluateSingleLevel(sub, config, fileRules, fileContext, depth + 1, segmentCwd)
      if (subResult !== undefined) worst = stricterResult(worst, subResult)
      if (
        isInterpreter
        && /^\s*(?:curl|wget|iwr|invoke-webrequest|irm|invoke-restmethod)\b/iu.test(sub)
      ) {
        worst = stricterResult(worst, pickCategoryDecision('remote-pipe-exec', config, seg.raw))
      }
    }
    for (const embedded of embeddedCommands) {
      const nested = evaluateSingleLevel(embedded, config, fileRules, fileContext, depth + 1, segmentCwd)
      if (nested !== undefined) worst = stricterResult(worst, nested)
    }
    if (seg.hereStrings !== undefined && isInterpreter) {
      for (const hereStr of seg.hereStrings) {
        const nested = evaluateSingleLevel(hereStr, config, fileRules, fileContext, depth + 1, segmentCwd)
        if (nested !== undefined) worst = stricterResult(worst, nested)
      }
    }
    if (seg.unterminatedQuote === true && seg.raw.includes('\n')) {
      for (const line of seg.raw.split('\n').slice(1)) {
        const trimmedLine = line.trim()
        if (trimmedLine === '') continue
        const nested = evaluateSingleLevel(trimmedLine, config, fileRules, fileContext, depth + 1, segmentCwd)
        if (nested !== undefined) worst = stricterResult(worst, nested)
      }
    }

    // 2. Track `cd [flags] [dir]` across chained segments (bare `cd` switches to homeDir).
    if (cmd === 'cd') {
      let targetArg: string | undefined
      for (let aIdx = 0; aIdx < args.length; aIdx += 1) {
        const val = args[aIdx]?.value ?? ''
        if (val === '--') {
          targetArg = args[aIdx + 1]?.value
          break
        }
        if (val === '-L' || val === '-P' || val === '-e' || val === '-@') continue
        targetArg = val
        break
      }
      const nextRaw = targetArg ?? fileContext.homeDir
      const nextDir = resolvePathWithNonExistentTail(nextRaw, currentCwd, {
        platform,
        homeDir: fileContext.homeDir,
        clientHome: fileContext.clientHome,
      })
      if (nextDir.ok) currentCwd = nextDir.resolved
      if (seg.operatorAfter !== '|') {
        pipeHasRemoteFetcher = false
        pipeHasBase64Decode = false
        pipeOriginRaw = ''
        pipeInputTargets = []
      }
      continue
    }

    const incomingPipeTargets = pipeInputTargets
    // 3. Multi-stage pipe-to-interpreter detection: `curl ... | cat | sh/bash/iex/...` and `base64 -d | ... | sh`
    if (pipeHasRemoteFetcher && isInterpreter) {
      worst = stricterResult(worst, pickCategoryDecision('remote-pipe-exec', config, `${pipeOriginRaw} | ${seg.raw}`))
    }
    if (pipeHasBase64Decode && isInterpreter) {
      worst = stricterResult(worst, pickCategoryDecision('script-proxy-encoded', config, `${pipeOriginRaw} | ${seg.raw}`))
    }
    if (seg.operatorAfter === '|') {
      if (REMOTE_FETCHERS.has(cmd)) {
        pipeHasRemoteFetcher = true
        pipeOriginRaw = seg.raw
      }
      if (cmd === 'base64' && args.some(a => a.value === '-d' || a.value === '--decode' || a.value === '-D')) {
        pipeHasBase64Decode = true
        pipeOriginRaw = seg.raw
      }
      const nextPipeTargets = extractPipeTargetCandidates(cmd, args)
      pipeInputTargets = nextPipeTargets.length > 0
        ? nextPipeTargets
        : (isPassthroughPipeFilter(cmd, args) ? incomingPipeTargets : [])
    } else {
      pipeHasRemoteFetcher = false
      pipeHasBase64Decode = false
      pipeOriginRaw = ''
      pipeInputTargets = []
    }

    // 4. Unwrap embedded scripts (`bash -c`, `pwsh -Command`, `eval`, `xargs`, `find -exec`, `python -c`, `node -e`)
    if (cmd === 'xargs') {
      const xargsPlan = extractXargsPlan(args, incomingPipeTargets)
      if (xargsPlan !== undefined) {
        if (xargsPlan.hasImplicitDynamicDestructive) {
          worst = stricterResult(worst, pickCategoryDecision('destructive-fs', config, seg.raw))
        }
        for (const subCmd of xargsPlan.commands) {
          const nested = evaluateSingleLevel(subCmd, config, fileRules, fileContext, depth + 1, segmentCwd)
          if (nested !== undefined) worst = stricterResult(worst, nested)
        }
      }
    } else if (cmd === 'find') {
      const findPlan = extractFindPlans(args)
      if (findPlan.hasDelete) {
        if (findPlan.searchRoots.some(r => isDangerousRmTarget(r, segmentCwd, fileContext))) {
          worst = stricterResult(worst, pickCategoryDecision('destructive-fs', config, seg.raw))
        }
        for (const root of findPlan.searchRoots) {
          const delRes = evaluateCommandCredentialPath(root, 'delete', config, fileRules, fileContext, segmentCwd, seg.raw)
          if (delRes !== undefined) worst = stricterResult(worst, delRes)
        }
      }
      for (const execCmd of findPlan.execCommands) {
        const nested = evaluateSingleLevel(execCmd, config, fileRules, fileContext, depth + 1, segmentCwd)
        if (nested !== undefined) worst = stricterResult(worst, nested)
      }
    }
    const inlineLang = isPythonCommandName(cmd) ? 'python' : cmd === 'node' ? 'node' : undefined
    for (const script of extractEmbeddedScripts(cmd, args)) {
      const nested = evaluateSingleLevel(script, config, fileRules, fileContext, depth + 1, segmentCwd)
      if (nested !== undefined) worst = stricterResult(worst, nested)
      if (inlineLang !== undefined) {
        const inspected = inspectInlineScript(inlineLang, script)
        for (const subShell of inspected.embeddedShellCommands) {
          const subRes = evaluateSingleLevel(subShell, config, fileRules, fileContext, depth + 1, segmentCwd)
          if (subRes !== undefined) worst = stricterResult(worst, subRes)
        }
        for (const target of inspected.destructiveFsTargets) {
          if (isDangerousRmTarget(target, segmentCwd, fileContext)) {
            worst = stricterResult(worst, pickCategoryDecision('destructive-fs', config, seg.raw))
          }
          const delRes = evaluateCommandCredentialPath(target, 'delete', config, fileRules, fileContext, segmentCwd, seg.raw)
          if (delRes !== undefined) worst = stricterResult(worst, delRes)
        }
        for (const fileTarget of inspected.fileTargets) {
          for (const action of fileTarget.actions) {
            const credRes = evaluateCommandCredentialPath(fileTarget.path, action, config, fileRules, fileContext, segmentCwd, seg.raw)
            if (credRes !== undefined) worst = stricterResult(worst, credRes)
          }
        }
      }
    }

    // 5. Destructive filesystem checks
    if (cmd === 'rm') {
      const recursive = args.some(a => /^-[a-zA-Z]*[rR]/.test(a.value) || /^--?recurse$/iu.test(a.value) || /^--recursive$/iu.test(a.value))
      if (recursive) {
        const targets = args.filter(a => !a.value.startsWith('-'))
        if (targets.some(t => isDangerousRmTarget(t.value, segmentCwd, fileContext))) {
          worst = stricterResult(worst, pickCategoryDecision('destructive-fs', config, seg.raw))
        }
      }
    } else if (cmd === 'remove-item' || cmd === 'ri' || cmd === 'del' || cmd === 'rd' || cmd === 'rmdir') {
      const isCmdBuiltin = cmd === 'del' || cmd === 'rd' || cmd === 'rmdir'
      const recursive = args.some(a => /^-(?:recurse|r)$/iu.test(a.value) || /^\/s$/iu.test(a.value))
      const force = args.some(a => /^-(?:force|f)$/iu.test(a.value) || /^\/q$/iu.test(a.value))
      if (recursive && force) {
        const targets = args.filter(a => !a.value.startsWith('-') && !(isCmdBuiltin && platform === 'win32' && CMD_DELETE_SWITCH_RE.test(a.value)))
        if (targets.some(t => isDangerousRmTarget(t.value, segmentCwd, fileContext))) {
          worst = stricterResult(worst, pickCategoryDecision('destructive-fs', config, seg.raw))
        }
      }
    } else if (cmd === 'mkfs' || cmd.startsWith('mkfs.') || cmd === 'format' || cmd === 'diskpart') {
      worst = stricterResult(worst, pickCategoryDecision('destructive-fs', config, seg.raw))
    } else if (cmd === 'dd' && args.some(a => /^of=\/dev\//u.test(a.value))) {
      worst = stricterResult(worst, pickCategoryDecision('destructive-fs', config, seg.raw))
    } else if (cmd === 'git') {
      let gitIdx = 0
      while (gitIdx < args.length) {
        const v = args[gitIdx]?.value ?? ''
        if (v === '-C' || v === '-c' || v === '--git-dir' || v === '--work-tree' || v === '--namespace' || v === '--exec-path') {
          gitIdx += 2
          continue
        }
        if (v.startsWith('-')) {
          gitIdx += 1
          continue
        }
        break
      }
      if (args[gitIdx]?.value === 'clean') {
        const cleanArgs = args.slice(gitIdx + 1)
        const flags = cleanArgs.filter(a => a.value.startsWith('-')).map(a => a.value)
        const paths = cleanArgs.filter(a => !a.value.startsWith('-'))
        const hasForceDirIgnored = flags.some(f => /^-[a-zA-Z]*f/.test(f)) && flags.some(f => /^-[a-zA-Z]*d/.test(f)) && flags.some(f => /^-[a-zA-Z]*x/.test(f))
        if (hasForceDirIgnored && paths.length === 0) {
          worst = stricterResult(worst, pickCategoryDecision('destructive-fs', config, seg.raw))
        }
      }
    }

    // 6. Script proxy / encoded commands
    if (
      cmd === 'mshta'
      || cmd === 'cscript'
      || cmd === 'wscript'
      || cmd === 'rundll32'
      || cmd === 'certutil'
    ) {
      worst = stricterResult(worst, pickCategoryDecision('script-proxy-encoded', config, seg.raw))
    } else if ((cmd === 'powershell' || cmd === 'pwsh') && args.some(a => PWSH_ENCODED_FLAG_RE.test(a.value))) {
      worst = stricterResult(worst, pickCategoryDecision('script-proxy-encoded', config, seg.raw))
    } else if (cmd === 'osascript' && config?.optionalHardening?.osascript === true) {
      worst = stricterResult(worst, pickCategoryDecision('script-proxy-encoded', config, seg.raw))
    }

    // 7. Persistence & schedule commands
    if (cmd === 'crontab' || cmd === 'launchctl' || cmd === 'schtasks') {
      worst = stricterResult(worst, pickCategoryDecision('persistence-schedule', config, seg.raw))
    }
    for (const target of seg.redirectionTargets) {
      const norm = normalizePathForCompare(target, platform)
      const base = basename(norm)
      if (PERSISTENCE_FILES.has(base) || target.toLowerCase() === '$profile' || norm.includes('/.git/hooks/')) {
        worst = stricterResult(worst, pickCategoryDecision('persistence-schedule', config, seg.raw))
      }
    }
    if (cmd === 'tee' || cmd === 'cp' || cmd === 'mv' || cmd === 'chmod') {
      for (const a of args) {
        const norm = normalizePathForCompare(a.value, platform)
        const base = basename(norm)
        if (PERSISTENCE_FILES.has(base) || norm.includes('/.git/hooks/')) {
          worst = stricterResult(worst, pickCategoryDecision('persistence-schedule', config, seg.raw))
        }
      }
    }

    // 8. Privilege & system config commands (check both unwrapped command and stripped wrappers such as `sudo`)
    if (
      cmd === 'sudo'
      || cmd === 'su'
      || wrappers.includes('sudo')
      || wrappers.includes('su')
      || cmd === 'reg'
      || cmd === 'sc'
      || cmd === 'wmic'
    ) {
      worst = stricterResult(worst, pickCategoryDecision('privilege-system-config', config, seg.raw))
    } else if (cmd === 'wsl' && config?.optionalHardening?.wsl === true) {
      worst = stricterResult(worst, pickCategoryDecision('privilege-system-config', config, seg.raw))
    }

    // 9. Credential & custom file rule path check across command arguments & redirection targets
    // Note: git/docker/kubectl/npm are allowed when their CLI args do NOT explicitly carry a protected path.
    const hasCustomFileRules = fileRules.some(rule => rule.source !== 'builtin')
    const checkTargets: Array<{ candidate: string; actions: FileAction[] }> = [
      ...args.flatMap((tok, idx) => {
        if (isNonExecutingLiteralSlot(cmd, args, idx)) return []
        const actions = actionsForCommandArg(cmd, args, idx, tok.value)
        if ((cmd === 'cp' || cmd === 'mv') && tok.value.startsWith('--target-directory=')) {
          const dirVal = tok.value.slice('--target-directory='.length)
          return dirVal !== '' ? [{ candidate: dirVal, actions: ['write'] as FileAction[] }] : []
        }
        if ((cmd === 'cp' || cmd === 'mv') && tok.value.length > 2 && !tok.value.startsWith('--')) {
          const attachedT = /^-[a-zA-Z]*t(.+)$/u.exec(tok.value)
          if (attachedT !== null && attachedT[1] !== undefined) {
            return [{ candidate: attachedT[1], actions: ['write'] as FileAction[] }]
          }
        }
        return extractPathCandidatesFromToken(tok.value).map(candidate => ({ candidate, actions }))
      }),
      ...seg.redirectionTargets.map(candidate => ({ candidate, actions: ['write'] as FileAction[] })),
      ...seg.inputRedirectionTargets.map(candidate => ({ candidate, actions: ['read'] as FileAction[] })),
    ]
    for (const { candidate, actions } of checkTargets) {
      if (candidate === '' || candidate === '-' || candidate.startsWith('-') || /^https?:\/\//iu.test(candidate)) continue
      const looksLikePath = hasCustomFileRules
        || candidate.includes('/')
        || candidate.includes('\\')
        || candidate.startsWith('~')
        || candidate.startsWith('$HOME')
        || candidate.startsWith('${HOME}')
        || /^%USERPROFILE%/iu.test(candidate)
        || candidate.startsWith('.env')
        || candidate.startsWith('<clientHome>')
      if (!looksLikePath) continue
      for (const action of actions) {
        const credDecision = evaluateCommandCredentialPath(candidate, action, config, fileRules, fileContext, segmentCwd, seg.raw)
        if (credDecision !== undefined) {
          worst = stricterResult(worst, credDecision)
        }
      }
    }
    if ((cmd === 'ssh' || cmd === 'scp') && args.some(a => a.value === '-i')) {
      const idx = args.findIndex(a => a.value === '-i')
      const keyArg = args[idx + 1]?.value
      if (keyArg !== undefined) {
        const credDecision = evaluateCommandCredentialPath(keyArg, 'read', config, fileRules, fileContext, segmentCwd, seg.raw)
        if (credDecision !== undefined) {
          worst = stricterResult(worst, credDecision)
        }
      }
    }

    // 10. Custom command regex rules (skip verified non-executing literal-only invocations)
    for (const custom of config?.customRules ?? []) {
      if (custom.pattern.trim() === '') continue
      if (!validateSafeRegexPattern(custom.pattern, { flags: 'iu' }).ok) continue
      let re: RegExp | undefined
      try {
        re = new RegExp(custom.pattern, 'iu')
      } catch (_invalidCustomRegex) {
        // Ignore invalid custom command regex at runtime; validated at policy save time.
      }
      if (re !== undefined && re.test(seg.raw)) {
        worst = stricterResult(worst, {
          effect: custom.effect,
          category: 'custom',
          ruleId: custom.id,
          ruleNameZh: custom.name || custom.id,
          ruleNameEn: custom.name || custom.id,
          matchedSegment: seg.raw,
          onNonInteractive: custom.onNonInteractive ?? 'deny',
          allowSessionRemember: custom.effect === 'prompt',
        })
      }
    }
  }

  return worst
}

export function evaluateCommand(
  command: string,
  config: CommandPolicyConfig | undefined,
  fileRules: readonly FileAccessRule[],
  fileContext: FileEvaluationContext,
): CommandEvaluationResult {
  if (config?.enabled === false) {
    return {
      effect: 'allow',
      ruleId: 'command.disabled',
      ruleNameZh: '命令检查已关闭',
      ruleNameEn: 'Command Guard Disabled',
      onNonInteractive: 'allow',
      allowSessionRemember: false,
    }
  }
  const hit = evaluateSingleLevel(command, config, fileRules, fileContext, 0, fileContext.baseDir ?? fileContext.workspaceDir)
  if (hit === undefined || hit.effect === 'allow') {
    return {
      effect: 'allow',
      ruleId: 'command.allowed',
      ruleNameZh: '允许的命令执行',
      ruleNameEn: 'Allowed Command Execution',
      onNonInteractive: 'allow',
      allowSessionRemember: false,
    }
  }
  return hit
}

export function resolveCommandWorkingDir(baseDir: string, rawPath: string): string {
  return join(baseDir, rawPath)
}
