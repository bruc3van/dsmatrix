import type { CompiledDlpEngine } from '@dsmatrix/security-policy'

export interface ContentBlock {
  type: string
  text?: string
  [key: string]: unknown
}

export interface DlpScanStats {
  changed: boolean
  matchCount: number
  blocked: boolean
  hasHighConfidence: boolean
  hitRuleId?: string
  hitRuleName?: string
  hmacFingerprint?: string
}

export function redactContentBlocks(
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

export function deepRedactStrings(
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

export function scanObjectForDlp(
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

export function redactMultilineTexts(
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

export function mergeDlpStats(target: DlpScanStats, incoming: DlpScanStats): void {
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
