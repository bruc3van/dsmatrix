function isZeroWidthCodeUnit(code: number): boolean {
  return code === 0x00ad
    || code === 0x034f
    || (code >= 0x200b && code <= 0x200f)
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2060 && code <= 0x2064)
    || (code >= 0x2066 && code <= 0x2069)
    || code === 0xfeff
}

export function hasZeroWidthChars(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    if (isZeroWidthCodeUnit(input.charCodeAt(i))) return true
  }
  return false
}

export function stripZeroWidthWithMap(input: string): {
  readonly clean: string
  readonly toOrigIndex: Int32Array
} {
  const chars: string[] = []
  const indices: number[] = []
  for (let i = 0; i < input.length; i += 1) {
    if (isZeroWidthCodeUnit(input.charCodeAt(i))) continue
    chars.push(input.charAt(i))
    indices.push(i)
  }
  const toOrigIndex = new Int32Array(indices.length + 1)
  for (let i = 0; i < indices.length; i += 1) {
    toOrigIndex[i] = indices[i] ?? 0
  }
  toOrigIndex[indices.length] = input.length
  return {
    clean: chars.join(''),
    toOrigIndex,
  }
}

export function mapCleanSpanToOrig(
  toOrigIndex: Int32Array,
  cleanStart: number,
  cleanEnd: number,
  origLength: number,
): { readonly start: number; readonly end: number } {
  const start = toOrigIndex[cleanStart] ?? origLength
  const end = cleanEnd > cleanStart
    ? (toOrigIndex[cleanEnd - 1] ?? (origLength - 1)) + 1
    : start
  return { start, end }
}

const ADJACENT_SAME_UNBOUNDED_RE = /(?:(\\[wdsWDS])|\.|([A-Za-z0-9_]))(?:\+|\*|\{\d+,\})\??\1\2(?:\+|\*|\{\d+,\})/u

export function hasNestedQuantifier(pattern: string): boolean {
  let depth = 0
  const groupHasQuantifier: boolean[] = []
  const groupHasAlternation: boolean[] = []
  let inCharClass = false

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === '(') {
      depth += 1
      groupHasQuantifier.push(false)
      groupHasAlternation.push(false)
      continue
    }
    if (ch === ')') {
      const innerQuantified = groupHasQuantifier.pop() ?? false
      const innerAlternated = groupHasAlternation.pop() ?? false
      depth = Math.max(0, depth - 1)
      const next = pattern[i + 1]
      const outerQuantified = next === '+' || next === '*' || next === '{'
      if ((innerQuantified || innerAlternated) && outerQuantified) return true
      if (innerQuantified && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true
      }
      if (innerAlternated && groupHasAlternation.length > 0) {
        groupHasAlternation[groupHasAlternation.length - 1] = true
      }
      continue
    }
    if (ch === '|' && depth > 0) {
      groupHasAlternation[groupHasAlternation.length - 1] = true
      continue
    }
    if ((ch === '+' || ch === '*' || ch === '{' || ch === '?') && depth > 0) {
      const prev = pattern[i - 1]
      if (ch === '?' && (prev === '(' || prev === '+' || prev === '*' || prev === '}' || prev === '?')) {
        continue
      }
      groupHasQuantifier[groupHasQuantifier.length - 1] = true
    }
  }
  if (ADJACENT_SAME_UNBOUNDED_RE.test(pattern)) return true
  // Reject repeated `.*` / `.+` chains (e.g. `.*.*.*.*`) that cause polynomial backtracking on long lines.
  const dotStarCount = (pattern.match(/(?<!\\)\.[+*]/gu) ?? []).length
  if (dotStarCount >= 4) return true
  return false
}

export function buildDynamicBacktrackProbes(pattern: string): string[] {
  const literals: string[] = []
  let inCharClass = false
  for (let i = 0; i < pattern.length && literals.length < 3; i += 1) {
    const ch = pattern[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === ']') {
      inCharClass = false
      continue
    }
    if (!inCharClass && ch !== undefined && /^[A-Za-z0-9]$/u.test(ch) && !literals.includes(ch)) {
      literals.push(ch)
    }
  }
  const probes: string[] = []
  for (const ch of literals) {
    probes.push(ch.repeat(26) + '!')
  }
  const first = literals[0]
  const second = literals[1]
  if (first !== undefined && second !== undefined) {
    probes.push((first + second).repeat(14) + '!')
  }
  return probes
}
