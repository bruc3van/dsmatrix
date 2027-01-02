import { basename } from 'node:path'

export interface InlineShellToken {
  readonly value: string
}

export interface XargsUnwrapPlan {
  readonly commands: string[]
  readonly hasImplicitDynamicDestructive: boolean
}

export interface FindUnwrapPlan {
  readonly searchRoots: string[]
  readonly hasDelete: boolean
  readonly execCommands: string[]
}

export interface InlineFileTarget {
  readonly path: string
  readonly actions: readonly ('read' | 'write')[]
}

export interface InlineScriptInspection {
  readonly embeddedShellCommands: string[]
  readonly destructiveFsTargets: string[]
  readonly fileTargets: InlineFileTarget[]
}

function quoteShellArgIfNeeded(value: string): string {
  if (value === '' || /[\s"'\\$`|;&<>()]/u.test(value)) {
    return `'${value.replace(/'/gu, "'\\''")}'`
  }
  return value
}

function normalizeCmdBasename(raw: string): string {
  const base = basename(raw.replace(/\\/gu, '/')).toLowerCase()
  return base.endsWith('.exe') || base.endsWith('.cmd') || base.endsWith('.bat')
    ? base.slice(0, -4)
    : base
}

export function decodeAnsiCSingleQuoted(command: string, startIndex: number): { value: string; endIndex: number; unterminated: boolean } {
  let out = ''
  let i = startIndex
  while (i < command.length && command[i] !== "'") {
    const c = command.charAt(i)
    if (c === '\\' && i + 1 < command.length) {
      const esc = command.charAt(i + 1)
      if (esc === 'x') {
        const hex = /^[0-9a-fA-F]{1,2}/u.exec(command.slice(i + 2))?.[0]
        if (hex !== undefined) { out += String.fromCharCode(Number.parseInt(hex, 16)); i += 2 + hex.length; continue }
      } else if (esc === 'u' || esc === 'U') {
        const hex = (esc === 'u' ? /^[0-9a-fA-F]{1,4}/u : /^[0-9a-fA-F]{1,8}/u).exec(command.slice(i + 2))?.[0]
        if (hex !== undefined) {
          const cp = Number.parseInt(hex, 16)
          out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd'
          i += 2 + hex.length
          continue
        }
      } else if (esc === 'c' && i + 2 < command.length) {
        const ctrlCh = command.charAt(i + 2)
        if (ctrlCh !== "'") {
          const code = ctrlCh.charCodeAt(0)
          out += String.fromCharCode(code === 0x3f ? 0x7f : code & 0x1f)
          i += ctrlCh === '\\' && command[i + 3] === '\\' ? 4 : 3
          continue
        }
      } else if (/[0-7]/u.test(esc)) {
        const oct = /^[0-7]{1,3}/u.exec(command.slice(i + 1))?.[0] ?? esc
        out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff)
        i += 1 + oct.length
        continue
      }
      const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', e: '\x1b', E: '\x1b', a: '\x07', "'": "'", '"': '"', '\\': '\\' }
      out += map[esc] ?? esc
      i += 2
      continue
    }
    out += c
    i += 1
  }
  const unterminated = i >= command.length
  return { value: out, endIndex: unterminated ? i : i + 1, unterminated }
}

export function isPythonCommandName(cmd: string): boolean {
  return /^python(?:\d+(?:\.\d+)?)?$/u.test(cmd)
}

function extractFindSearchRoots(args: readonly InlineShellToken[]): string[] {
  const roots: string[] = []
  let i = 0
  while (i < args.length) {
    const val = args[i]?.value ?? ''
    if (val === '--') {
      i += 1
      break
    }
    if (val === '-H' || val === '-L' || val === '-P' || val.startsWith('-O')) {
      i += 1
      continue
    }
    if (val === '-D') {
      i += 2
      continue
    }
    if (val === '-f') {
      const fRoot = args[i + 1]?.value
      if (fRoot !== undefined && fRoot !== '') roots.push(fRoot)
      i += 2
      continue
    }
    break
  }
  while (i < args.length) {
    const val = args[i]?.value ?? ''
    if (val === '' || val.startsWith('-') || val === '!' || val === '(' || val === ')' || val === ',') {
      break
    }
    roots.push(val)
    i += 1
  }
  return roots.length > 0 ? roots : ['.']
}

export function extractPipeTargetCandidates(cmd: string, args: readonly InlineShellToken[]): string[] {
  if (cmd === 'echo') {
    const out: string[] = []
    let parsingFlags = true
    for (const tok of args) {
      const val = tok.value
      if (parsingFlags && /^-[neE]+$/u.test(val)) continue
      parsingFlags = false
      for (const part of val.split(/[\s\0]+/u)) {
        if (part !== '') out.push(part)
      }
    }
    return out
  }
  if (cmd === 'printf') {
    const positional = args.filter(a => a.value !== '--').map(a => a.value)
    if (positional.length === 0) return []
    const first = positional[0] ?? ''
    const rest = positional.slice(1)
    const rawItems = rest.length > 0 && first.includes('%') ? rest : positional
    const out: string[] = []
    for (const item of rawItems) {
      const cleaned = item.replace(/\\n|\\r|\\0|\\t/gu, '\n')
      for (const part of cleaned.split(/[\s\0]+/u)) {
        if (part !== '' && !part.includes('%')) out.push(part)
      }
    }
    return out
  }
  if (cmd === 'ls') {
    const out: string[] = []
    let afterDash = false
    for (const tok of args) {
      const val = tok.value
      if (!afterDash && val === '--') {
        afterDash = true
        continue
      }
      if (!afterDash && val.startsWith('-')) continue
      if (val !== '') out.push(val)
    }
    return out
  }
  if (cmd === 'find') {
    return extractFindSearchRoots(args)
  }
  return []
}

const PASSTHROUGH_SIMPLE_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  head: new Set(['-n', '-c', '--lines', '--bytes']),
  tail: new Set(['-n', '-c', '-s', '--lines', '--bytes', '--sleep-interval']),
  sort: new Set(['-k', '-t', '-o', '-T', '-S', '--key', '--field-separator', '--output', '--temporary-directory', '--buffer-size']),
  uniq: new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']),
  cut: new Set(['-b', '-c', '-d', '-f', '--bytes', '--characters', '--delimiter', '--fields', '--output-delimiter']),
  fold: new Set(['-w', '--width']),
  fmt: new Set(['-w', '--width']),
  nl: new Set(['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w']),
  cat: new Set<string>(),
  rev: new Set<string>(),
  tac: new Set(['-s', '--separator']),
}

const PATTERN_FILTER_VALUE_FLAGS = new Set([
  '-e', '--regexp', '-f', '--file', '-m', '--max-count', '-A', '-B', '-C',
  '-F', '-v', '-g', '--glob', '-t', '--type', '-T', '--type-not',
])

export function isPassthroughPipeFilter(cmd: string, args: readonly InlineShellToken[]): boolean {
  if (cmd === 'tr' || cmd === 'tee') return true
  const simpleValueFlags = PASSTHROUGH_SIMPLE_VALUE_FLAGS[cmd]
  if (simpleValueFlags !== undefined) {
    let afterDash = false
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? ''
      if (!afterDash && val === '--') {
        afterDash = true
        continue
      }
      if (!afterDash && val.startsWith('-') && val !== '-') {
        if (simpleValueFlags.has(val)) i += 1
        continue
      }
      if (val !== '' && val !== '-') return false
    }
    return true
  }
  if (cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep' || cmd === 'rg' || cmd === 'sed' || cmd === 'awk') {
    let patternProvidedByFlag = false
    let positionalCount = 0
    let afterDash = false
    for (let i = 0; i < args.length; i += 1) {
      const val = args[i]?.value ?? ''
      if (!afterDash && val === '--') {
        afterDash = true
        continue
      }
      if (!afterDash && val.startsWith('-') && val !== '-') {
        if (val === '-e' || val === '--regexp' || val === '-f' || val === '--file') {
          patternProvidedByFlag = true
          i += 1
          continue
        }
        if (val.startsWith('--regexp=') || val.startsWith('--file=') || (val.startsWith('-e') && val.length > 2) || (val.startsWith('-f') && val.length > 2)) {
          patternProvidedByFlag = true
          continue
        }
        if (PATTERN_FILTER_VALUE_FLAGS.has(val)) i += 1
        continue
      }
      if (val !== '' && val !== '-') positionalCount += 1
    }
    return patternProvidedByFlag ? positionalCount === 0 : positionalCount <= 1
  }
  return false
}

const XARGS_LONG_VALUE_FLAGS = new Set([
  '--max-args', '--max-lines', '--max-procs', '--max-chars',
  '--delimiter', '--arg-file', '--process-slot-var',
])
const XARGS_SHORT_REQUIRED_VALUE_CHARS = new Set(['n', 'L', 'P', 's', 'd', 'E', 'a', 'R', 'S'])
const XARGS_SHORT_OPTIONAL_ATTACHED_CHARS = new Set(['e', 'l'])

const XARGS_DESTRUCTIVE_CMDS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'remove-item', 'ri', 'del', 'rd'])
const WRAPPER_ENV_LONG_VALUE_FLAGS = new Set(['--unset', '--chdir', '--split-string'])
const WRAPPER_ENV_SHORT_VALUE_CHARS = new Set(['u', 'C', 'S'])
const WRAPPER_SUDO_VALUE_FLAGS = new Set([
  '-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir',
  '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type',
  '-T', '--command-timeout', '-U', '--other-user',
])

function isSimpleEnvAssignment(tok: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tok)
}

function advanceEnvFlagCluster(token: string, nextToken: string | undefined): { consume: 1 | 2; chdir?: string; split?: string } {
  for (let j = 1; j < token.length; j += 1) {
    const ch = token.charAt(j)
    if (!WRAPPER_ENV_SHORT_VALUE_CHARS.has(ch)) continue
    const attached = token.slice(j + 1)
    const val = attached !== '' ? attached : nextToken
    const consume: 1 | 2 = attached !== '' ? 1 : 2
    if (ch === 'C') return val !== undefined && val !== '' ? { consume, chdir: val } : { consume }
    if (ch === 'S') return val !== undefined ? { consume, split: val } : { consume }
    return { consume }
  }
  return { consume: 1 }
}

function unwrapSubcommandTokens(tokens: readonly string[]): { readonly cmd: string; readonly args: string[] } {
  let idx = 0
  while (idx < tokens.length) {
    while (idx < tokens.length && isSimpleEnvAssignment(tokens[idx] ?? '')) idx += 1
    const firstRaw = tokens[idx]
    if (firstRaw === undefined) return { cmd: '', args: [] }
    const first = normalizeCmdBasename(firstRaw)
    if (first === 'env') {
      idx += 1
      let pendingSplit: string | undefined
      while (idx < tokens.length) {
        const val = tokens[idx] ?? ''
        if (val === '--') { idx += 1; break }
        if (WRAPPER_ENV_LONG_VALUE_FLAGS.has(val)) {
          if (val === '--split-string') pendingSplit = tokens[idx + 1]
          idx += 2
          continue
        }
        if (val.startsWith('--split-string=')) {
          pendingSplit = val.slice('--split-string='.length)
          idx += 1
          continue
        }
        if (val.startsWith('-') && !val.startsWith('--') && val.length > 1) {
          const step = advanceEnvFlagCluster(val, tokens[idx + 1])
          if (step.split !== undefined) pendingSplit = step.split
          idx += step.consume
          continue
        }
        if (val.startsWith('-') || isSimpleEnvAssignment(val)) { idx += 1; continue }
        break
      }
      if (pendingSplit !== undefined) {
        const splitTokens = pendingSplit.trim().split(/\s+/u).filter(Boolean)
        return unwrapSubcommandTokens([...splitTokens, ...tokens.slice(idx)])
      }
      continue
    }
    if (first === 'command' || first === 'nohup' || first === 'time' || first === 'builtin' || first === 'setsid') {
      idx += 1
      while (idx < tokens.length) {
        const val = tokens[idx] ?? ''
        if (val === '--') { idx += 1; break }
        if (val.startsWith('-')) { idx += 1; continue }
        break
      }
      continue
    }
    if (first === 'exec') {
      idx += 1
      while (idx < tokens.length) {
        const val = tokens[idx] ?? ''
        if (val === '--') { idx += 1; break }
        if (val === '-a') { idx += 2; continue }
        if (val.startsWith('-')) { idx += 1; continue }
        break
      }
      continue
    }
    if (first === 'timeout') {
      idx += 1
      let sawDuration = false
      while (idx < tokens.length) {
        const val = tokens[idx] ?? ''
        if (val === '--') { idx += 1; if (!sawDuration) idx += 1; break }
        if (val === '-s' || val === '--signal' || val === '-k' || val === '--kill-after') { idx += 2; continue }
        if (val.startsWith('-')) { idx += 1; continue }
        if (!sawDuration) { sawDuration = true; idx += 1; continue }
        break
      }
      continue
    }
    if (first === 'nice' || first === 'ionice' || first === 'stdbuf') {
      idx += 1
      while (idx < tokens.length) {
        const val = tokens[idx] ?? ''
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
      idx += 1
      while (idx < tokens.length) {
        const val = tokens[idx] ?? ''
        if (val === '--') { idx += 1; break }
        if (WRAPPER_SUDO_VALUE_FLAGS.has(val)) { idx += 2; continue }
        if (val.startsWith('-') || isSimpleEnvAssignment(val)) { idx += 1; continue }
        break
      }
      continue
    }
    return { cmd: first, args: tokens.slice(idx + 1) }
  }
  return { cmd: '', args: [] }
}

export function extractXargsPlan(
  args: readonly InlineShellToken[],
  pipeCandidates: readonly string[],
): XargsUnwrapPlan | undefined {
  let i = 0
  let replaceToken: string | undefined
  while (i < args.length) {
    const flag = args[i]?.value
    if (flag === undefined) break
    if (flag === '--') {
      i += 1
      break
    }
    if (!flag.startsWith('-') || flag === '-') break
    if (flag === '--replace') {
      replaceToken = '{}'
      i += 1
      continue
    }
    if (flag.startsWith('--replace=')) {
      replaceToken = flag.slice('--replace='.length) || '{}'
      i += 1
      continue
    }
    if (XARGS_LONG_VALUE_FLAGS.has(flag)) {
      i += 2
      continue
    }
    if (flag.startsWith('--')) {
      i += 1
      continue
    }
    // Parse POSIX/GNU short flag clusters left-to-right so attached args (e.g. -0en, -0in, -0da, -0n1I%)
    // never misclassify or consume the following command token.
    let consumedNext = false
    for (let j = 1; j < flag.length; j += 1) {
      const ch = flag.charAt(j)
      if (ch === 'I' || ch === 'J') {
        const attached = flag.slice(j + 1)
        if (attached !== '') {
          replaceToken = attached
        } else {
          replaceToken = args[i + 1]?.value ?? '{}'
          consumedNext = true
        }
        break
      }
      if (ch === 'i') {
        const attached = flag.slice(j + 1)
        replaceToken = attached !== '' ? attached : '{}'
        break
      }
      if (XARGS_SHORT_OPTIONAL_ATTACHED_CHARS.has(ch)) {
        break
      }
      if (XARGS_SHORT_REQUIRED_VALUE_CHARS.has(ch)) {
        if (j === flag.length - 1) consumedNext = true
        break
      }
    }
    i += consumedNext ? 2 : 1
  }
  if (i >= args.length) return undefined

  const subTokens = args.slice(i).map(t => t.value)
  const unwrapped = unwrapSubcommandTokens(subTokens)
  const subCmd = unwrapped.cmd
  const subArgs = unwrapped.args
  const commands: string[] = []

  if (replaceToken !== undefined && pipeCandidates.length > 0) {
    for (const cand of pipeCandidates) {
      const replaced = subTokens.map(tok =>
        tok.includes(replaceToken)
          ? quoteShellArgIfNeeded(tok.replaceAll(replaceToken, cand))
          : quoteShellArgIfNeeded(tok),
      )
      commands.push(replaced.join(' '))
    }
  } else if (pipeCandidates.length > 0) {
    commands.push([...subTokens, ...pipeCandidates].map(quoteShellArgIfNeeded).join(' '))
  } else {
    commands.push(subTokens.map(quoteShellArgIfNeeded).join(' '))
  }

  let hasImplicitDynamicDestructive = false
  if (pipeCandidates.length === 0 && XARGS_DESTRUCTIVE_CMDS.has(subCmd)) {
    const isRecursiveRm = subCmd === 'rm'
      ? subArgs.some(a => /^-[a-zA-Z]*[rR]/u.test(a) || /^--?recurse$/iu.test(a) || /^--recursive$/iu.test(a))
      : subCmd === 'remove-item' || subCmd === 'ri' || subCmd === 'del' || subCmd === 'rd' || subCmd === 'rmdir'
        ? subArgs.some(a => /^-(?:recurse|r)$/iu.test(a) || /^\/s$/iu.test(a))
        : false
    if (isRecursiveRm) {
      if (replaceToken === undefined || subArgs.some(a => a.includes(replaceToken))) {
        hasImplicitDynamicDestructive = true
      }
    }
  }

  return { commands, hasImplicitDynamicDestructive }
}

export function extractFindPlans(args: readonly InlineShellToken[]): FindUnwrapPlan {
  const searchRoots = extractFindSearchRoots(args)
  let hasDelete = false
  const execCommands: string[] = []

  for (let i = 0; i < args.length; i += 1) {
    const val = args[i]?.value ?? ''
    if (val === '-delete') {
      hasDelete = true
      continue
    }
    if (val === '-exec' || val === '-execdir' || val === '-ok' || val === '-okdir') {
      const body: string[] = []
      let j = i + 1
      while (j < args.length) {
        const cur = args[j]?.value ?? ''
        if (cur === ';' || cur === '+') break
        body.push(cur)
        j += 1
      }
      i = j
      if (body.length === 0) continue
      const hasPlaceholder = body.some(tok => tok.includes('{}'))
      if (hasPlaceholder) {
        for (const root of searchRoots) {
          execCommands.push(
            body.map(tok => quoteShellArgIfNeeded(tok.includes('{}') ? tok.replaceAll('{}', root) : tok)).join(' '),
          )
        }
      } else {
        execCommands.push(body.map(quoteShellArgIfNeeded).join(' '))
      }
    }
  }

  return { searchRoots, hasDelete, execCommands }
}

interface CallMatchSlice {
  readonly matched: string
  readonly args: string
  readonly afterParen: string
}

function extractCallMatches(source: string, callRe: RegExp): CallMatchSlice[] {
  const slices: CallMatchSlice[] = []
  callRe.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = callRe.exec(source)) !== null) {
    const openParenIdx = m.index + m[0].length - 1
    let depth = 1
    let i = openParenIdx + 1
    let quote: string | null = null
    let escaped = false
    while (i < source.length && depth > 0) {
      const ch = source.charAt(i)
      if (escaped) {
        escaped = false
        i += 1
        continue
      }
      if (quote !== null) {
        if (ch === '\\') {
          escaped = true
          i += 1
          continue
        }
        if (quote.length === 3 && source.startsWith(quote, i)) {
          quote = null
          i += 3
          continue
        }
        if (quote.length === 1 && ch === quote) {
          quote = null
        }
        i += 1
        continue
      }
      if (source.startsWith("'''", i) || source.startsWith('"""', i)) {
        quote = source.slice(i, i + 3)
        i += 3
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch
        i += 1
        continue
      }
      if (ch === '(') depth += 1
      else if (ch === ')') depth -= 1
      i += 1
    }
    const endIdx = depth === 0 ? i - 1 : source.length
    slices.push({
      matched: m[0],
      args: source.slice(openParenIdx + 1, endIdx),
      afterParen: depth === 0 ? source.slice(i) : '',
    })
  }
  return slices
}

function parseLeadingQuotedString(raw: string): { readonly value: string; readonly rest: string } | undefined {
  const trimmed = raw.trimStart()
  const prefixMatch = /^[rRbBuUfF]{0,2}('''|"""|['"`])/u.exec(trimmed)
  if (prefixMatch === null) return undefined
  const quote = prefixMatch[1] ?? "'"
  let i = prefixMatch[0].length
  let out = ''
  let escaped = false
  while (i < trimmed.length) {
    const ch = trimmed.charAt(i)
    if (escaped) {
      out += ch === 'n' ? '\n' : ch === 't' ? '\t' : ch
      escaped = false
      i += 1
      continue
    }
    if (ch === '\\') {
      escaped = true
      i += 1
      continue
    }
    if (quote.length === 3 && trimmed.startsWith(quote, i)) {
      return { value: out, rest: trimmed.slice(i + 3) }
    }
    if (quote.length === 1 && ch === quote) {
      return { value: out, rest: trimmed.slice(i + 1) }
    }
    out += ch
    i += 1
  }
  return undefined
}

function parseLeadingStringArray(raw: string): { readonly items: string[]; readonly rest: string } | undefined {
  const trimmed = raw.trimStart()
  if (!trimmed.startsWith('[')) return undefined
  let cursor = trimmed.slice(1)
  const items: string[] = []
  while (cursor.length > 0) {
    cursor = cursor.trimStart()
    if (cursor.startsWith(']')) {
      return { items, rest: cursor.slice(1) }
    }
    const str = parseLeadingQuotedString(cursor)
    if (str === undefined) return undefined
    items.push(str.value)
    cursor = str.rest.trimStart()
    if (cursor.startsWith(',')) {
      cursor = cursor.slice(1)
      continue
    }
    if (cursor.startsWith(']')) {
      return { items, rest: cursor.slice(1) }
    }
    return undefined
  }
  return undefined
}

function extractFirstPathExprWithRest(rawArgs: string): { readonly value: string; readonly rest: string } | undefined {
  const trimmed = rawArgs.trimStart()
  const homeMatch = /^(?:os\.path\.expanduser\(\s*['"]~['"]\s*\)|os\.homedir\(\s*\)|Path\.home\(\s*\))/u.exec(trimmed)
  if (homeMatch !== null) {
    return { value: '~', rest: trimmed.slice(homeMatch[0].length) }
  }
  return parseLeadingQuotedString(trimmed)
}

function extractFirstPathExpr(rawArgs: string): string | undefined {
  return extractFirstPathExprWithRest(rawArgs)?.value
}

function inferPythonOpenActions(restAfterFirstArg: string): readonly ('read' | 'write')[] {
  const trimmed = restAfterFirstArg.trimStart()
  if (!trimmed.startsWith(',')) return ['read']
  const afterComma = trimmed.slice(1).trimStart()
  const modeKw = /\bmode\s*=\s*/u.exec(afterComma)
  if (modeKw !== null) {
    const modeStr = parseLeadingQuotedString(afterComma.slice(modeKw.index + modeKw[0].length))
    if (modeStr !== undefined && /^[rbtU]+$/u.test(modeStr.value)) return ['read']
    return ['read', 'write']
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/u.test(afterComma)) {
    return ['read']
  }
  const secondStr = parseLeadingQuotedString(afterComma)
  if (secondStr !== undefined && /^[rbtU]+$/u.test(secondStr.value)) return ['read']
  return ['read', 'write']
}

function inferNodeOpenActions(restAfterFirstArg: string): readonly ('read' | 'write')[] {
  const trimmed = restAfterFirstArg.trimStart()
  if (!trimmed.startsWith(',')) return ['read']
  const afterComma = trimmed.slice(1).trimStart()
  const secondStr = parseLeadingQuotedString(afterComma)
  if (secondStr !== undefined && (secondStr.value === 'r' || secondStr.value === 'rs')) return ['read']
  return ['read', 'write']
}

function looksLikeInlinePath(value: string): boolean {
  return value.includes('/')
    || value.includes('\\')
    || value.startsWith('~')
    || value.includes('.env')
}

const PY_SHELL_CALL_RE = /\b(?:os\.(?:system|popen)|subprocess\.(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput))\s*\(/gu
const PY_DESTRUCTIVE_CALL_RE = /\b(?:shutil\.rmtree|os\.(?:remove|unlink|rmdir))\s*\(/gu
const PY_FILE_OPEN_RE = /\b(?:open|Path)\s*\(/gu
const PY_COPY_MOVE_RE = /\b(?:shutil\.(?:copy|copy2|copyfile|copytree|move)|os\.(?:rename|replace))\s*\(/gu

const NODE_SHELL_CALL_RE = /\b(?:exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(/gu
const NODE_DESTRUCTIVE_CALL_RE = /(?:(?:\b[A-Za-z_$][\w$]*(?:\.promises)?|\))\s*\.\s*|\b)(?:rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync)\s*\(/gu
const NODE_FILE_READ_RE = /(?:(?:\b[A-Za-z_$][\w$]*(?:\.promises)?|\))\s*\.\s*|\b)(?:readFile|readFileSync|createReadStream)\s*\(/gu
const NODE_FILE_WRITE_RE = /(?:(?:\b[A-Za-z_$][\w$]*(?:\.promises)?|\))\s*\.\s*|\b)(?:writeFile|writeFileSync|appendFile|appendFileSync|truncate|truncateSync|createWriteStream)\s*\(/gu
const NODE_FILE_OPEN_RE = /(?:(?:\b[A-Za-z_$][\w$]*(?:\.promises)?|\))\s*\.\s*|\b)(?:open|openSync)\s*\(/gu
const NODE_COPY_MOVE_RE = /(?:(?:\b[A-Za-z_$][\w$]*(?:\.promises)?|\))\s*\.\s*|\b)(?:copyFile|copyFileSync|cp|cpSync|rename|renameSync)\s*\(/gu

export function inspectInlineScript(lang: 'python' | 'node', script: string): InlineScriptInspection {
  const embeddedShellCommands: string[] = []
  const destructiveFsTargets: string[] = []
  const fileTargets: InlineFileTarget[] = []

  const shellCallRe = lang === 'python' ? PY_SHELL_CALL_RE : NODE_SHELL_CALL_RE
  for (const call of extractCallMatches(script, shellCallRe)) {
    const argSlice = call.args
    const arr = parseLeadingStringArray(argSlice)
    if (arr !== undefined && arr.items.length > 0) {
      embeddedShellCommands.push(arr.items.map(quoteShellArgIfNeeded).join(' '))
      continue
    }
    const str = parseLeadingQuotedString(argSlice)
    if (str !== undefined && str.value.trim() !== '') {
      const afterComma = str.rest.trimStart()
      if (afterComma.startsWith(',')) {
        const secondArr = parseLeadingStringArray(afterComma.slice(1))
        if (secondArr !== undefined && secondArr.items.length > 0) {
          embeddedShellCommands.push([str.value, ...secondArr.items].map(quoteShellArgIfNeeded).join(' '))
          continue
        }
      }
      embeddedShellCommands.push(str.value)
    }
  }

  const destructiveRe = lang === 'python' ? PY_DESTRUCTIVE_CALL_RE : NODE_DESTRUCTIVE_CALL_RE
  for (const call of extractCallMatches(script, destructiveRe)) {
    const target = extractFirstPathExpr(call.args)
    if (target !== undefined && target.trim() !== '') {
      destructiveFsTargets.push(target.trim())
    }
  }

  if (lang === 'python') {
    for (const call of extractCallMatches(script, PY_FILE_OPEN_RE)) {
      const parsed = extractFirstPathExprWithRest(call.args)
      if (parsed === undefined || !looksLikeInlinePath(parsed.value)) continue
      const target = parsed.value.trim()
      if (call.matched.trimStart().startsWith('Path')) {
        const afterChained = call.afterParen.replace(/^(?:\s*\.\s*(?:expanduser|resolve|absolute)\s*\(\s*\))+/u, '')
        const methodMatch = /^\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(afterChained)
        const method = methodMatch?.[1]
        if (method === 'unlink' || method === 'rmdir') {
          destructiveFsTargets.push(target)
        } else if (method === 'write_text' || method === 'write_bytes' || method === 'touch') {
          fileTargets.push({ path: target, actions: ['write'] })
        } else if (method === 'read_text' || method === 'read_bytes') {
          fileTargets.push({ path: target, actions: ['read'] })
        } else if (method === 'open') {
          const openCall = extractCallMatches(afterChained, /^\s*\.open\s*\(/gu)[0]
          const openArgs = openCall?.args.trim() ?? ''
          const actions = openArgs === '' ? ['read'] as const : inferPythonOpenActions(`,${openArgs}`)
          fileTargets.push({ path: target, actions })
        } else {
          fileTargets.push({ path: target, actions: ['read', 'write'] })
        }
      } else {
        fileTargets.push({ path: target, actions: inferPythonOpenActions(parsed.rest) })
      }
    }
    for (const call of extractCallMatches(script, PY_COPY_MOVE_RE)) {
      const first = extractFirstPathExprWithRest(call.args)
      const isMove = /\.(?:move|rename|replace)\s*\(/u.test(call.matched)
      if (first !== undefined && looksLikeInlinePath(first.value)) {
        fileTargets.push({ path: first.value.trim(), actions: isMove ? ['read', 'write'] : ['read'] })
        if (isMove) destructiveFsTargets.push(first.value.trim())
      }
      const afterComma = first?.rest.trimStart()
      if (afterComma !== undefined && afterComma.startsWith(',')) {
        const second = extractFirstPathExpr(afterComma.slice(1))
        if (second !== undefined && looksLikeInlinePath(second)) {
          fileTargets.push({ path: second.trim(), actions: ['write'] })
        }
      }
    }
  } else {
    for (const call of extractCallMatches(script, NODE_FILE_READ_RE)) {
      const target = extractFirstPathExpr(call.args)
      if (target !== undefined && looksLikeInlinePath(target)) {
        fileTargets.push({ path: target.trim(), actions: ['read'] })
      }
    }
    for (const call of extractCallMatches(script, NODE_FILE_WRITE_RE)) {
      const target = extractFirstPathExpr(call.args)
      if (target !== undefined && looksLikeInlinePath(target)) {
        fileTargets.push({ path: target.trim(), actions: ['write'] })
      }
    }
    for (const call of extractCallMatches(script, NODE_FILE_OPEN_RE)) {
      const parsed = extractFirstPathExprWithRest(call.args)
      if (parsed !== undefined && looksLikeInlinePath(parsed.value)) {
        fileTargets.push({ path: parsed.value.trim(), actions: inferNodeOpenActions(parsed.rest) })
      }
    }
    for (const call of extractCallMatches(script, NODE_COPY_MOVE_RE)) {
      const first = extractFirstPathExprWithRest(call.args)
      const isMove = /\brename(?:Sync)?\s*\(/u.test(call.matched)
      if (first !== undefined && looksLikeInlinePath(first.value)) {
        fileTargets.push({ path: first.value.trim(), actions: isMove ? ['read', 'write'] : ['read'] })
        if (isMove) destructiveFsTargets.push(first.value.trim())
      }
      const afterComma = first?.rest.trimStart()
      if (afterComma !== undefined && afterComma.startsWith(',')) {
        const second = extractFirstPathExpr(afterComma.slice(1))
        if (second !== undefined && looksLikeInlinePath(second)) {
          fileTargets.push({ path: second.trim(), actions: ['write'] })
        }
      }
    }
  }

  return { embeddedShellCommands, destructiveFsTargets, fileTargets }
}

function isShortFlagContaining(token: string, flagChar: string): boolean {
  return token.startsWith('-') && !token.startsWith('--') && /^-[a-zA-Z]+$/u.test(token) && token.includes(flagChar)
}

export function extractEmbeddedScripts(cmd: string, args: readonly InlineShellToken[]): string[] {
  const scripts: string[] = []
  if (cmd === 'sh' || cmd === 'bash' || cmd === 'zsh' || cmd === 'dash') {
    let sawCFlag = false
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i]?.value
      if (v === undefined) break
      if (v === '--') {
        const nextScript = args[i + 1]?.value
        if (sawCFlag && nextScript !== undefined) scripts.push(nextScript)
        break
      }
      if (v === '-o' || v === '+o' || v === '-O' || v === '+O') {
        i += 1
        continue
      }
      if (!sawCFlag && isShortFlagContaining(v, 'c')) {
        sawCFlag = true
        continue
      }
      if (sawCFlag && !v.startsWith('-') && !v.startsWith('+')) {
        scripts.push(v)
        break
      }
    }
  } else if (cmd === 'su') {
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i]?.value
      if (v === undefined) break
      if (v === '--') break
      if (v === '--command' && args[i + 1] !== undefined) {
        const scriptArg = args[i + 1]
        if (scriptArg !== undefined) scripts.push(scriptArg.value)
        break
      }
      if (v.startsWith('--command=')) {
        scripts.push(v.slice('--command='.length))
        break
      }
      if (!v.startsWith('--')) {
        const attachedSuC = /^-[a-zA-Z]*c([\s\S]*)$/u.exec(v)
        if (attachedSuC !== null) {
          const inlineRest = attachedSuC[1] ?? ''
          const script = inlineRest !== '' ? inlineRest : args[i + 1]?.value
          if (script !== undefined) scripts.push(script)
          break
        }
      }
    }
  } else if (cmd === 'pwsh' || cmd === 'powershell') {
    for (let i = 0; i < args.length; i += 1) {
      const lower = (args[i]?.value ?? '').toLowerCase()
      if (/^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/iu.test(lower) && args[i + 1] !== undefined) {
        scripts.push(args.slice(i + 1).map(t => t.value).join(' '))
        break
      }
    }
  } else if (cmd === 'cmd') {
    for (let i = 0; i < args.length; i += 1) {
      const rawArg = args[i]?.value ?? ''
      const lower = rawArg.toLowerCase()
      if ((lower === '/c' || lower === '/k') && args[i + 1] !== undefined) {
        scripts.push(args.slice(i + 1).map(t => t.value).join(' '))
        break
      }
      const attachedCmd = /^\/[ck]([\s\S]+)$/iu.exec(rawArg)
      if (attachedCmd !== null) {
        const tail = [attachedCmd[1] ?? '', ...args.slice(i + 1).map(t => t.value)].join(' ').trim()
        if (tail !== '') scripts.push(tail)
        break
      }
    }
  } else if (cmd === 'eval') {
    if (args.length > 0) scripts.push(args.map(t => t.value).join(' '))
  } else if (isPythonCommandName(cmd)) {
    const pyValueFlags = new Set(['-X', '-W', '--check-hash-based-pycs'])
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i]?.value
      if (v === undefined || v === '--') break
      if (pyValueFlags.has(v)) {
        i += 1
        continue
      }
      const combinedC = /^-[bBdEhiIOqRsSuvVx]*c([\s\S]*)$/u.exec(v)
      if (combinedC !== null) {
        const inlineRest = combinedC[1] ?? ''
        const script = inlineRest !== '' ? inlineRest : args[i + 1]?.value
        if (script !== undefined) scripts.push(script)
        break
      }
      if (!v.startsWith('-')) break
    }
  } else if (cmd === 'node') {
    const nodeValueFlags = new Set([
      '-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C',
      '--env-file', '--env-file-if-exists', '--input-type', '--max-old-space-size',
      '--dns-result-order', '--inspect-brk', '--title', '--redirect-warnings',
      '--openssl-config', '--icu-data-dir', '--diagnostic-dir', '--report-dir',
      '--cpu-prof-dir', '--heap-prof-dir', '--test-reporter', '--watch-path',
    ])
    for (let i = 0; i < args.length; i += 1) {
      const v = args[i]?.value
      if (v === undefined || v === '--') break
      if (nodeValueFlags.has(v)) {
        i += 1
        continue
      }
      if (v === '--eval' || v === '--print') {
        const script = args[i + 1]?.value
        if (script !== undefined) scripts.push(script)
        break
      }
      if (v.startsWith('--eval=') || v.startsWith('--print=')) {
        scripts.push(v.slice(v.indexOf('=') + 1))
        break
      }
      if (!v.startsWith('--')) {
        const combinedNodeEp = /^-[a-zA-Z]*[ep]([\s\S]*)$/u.exec(v)
        if (combinedNodeEp !== null) {
          const inlineRest = combinedNodeEp[1] ?? ''
          const script = inlineRest !== '' ? inlineRest : args[i + 1]?.value
          if (script !== undefined) scripts.push(script)
          break
        }
      }
      if (!v.startsWith('-')) break
    }
  }
  return scripts
}
