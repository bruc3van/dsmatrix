/**
 * Shared lexical scanners and CSS predicates for UI design-guide static guards.
 * Avoids regex truncation on JSX arrow functions (`=>`), regex literals, and multi-line `h(...)` calls.
 */

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'delete', 'void', 'typeof',
  'in', 'instanceof', 'of', 'new', 'yield', 'await',
  'else', 'do', 'export', 'default',
])

const REGEX_PRECEDING_PUNCT = '=([{,;:?!&|^~+-*/%'

export function isHoverHoverMedia(prelude) {
  return /@media\b/.test(prelude)
    && /hover\s*:\s*hover/.test(prelude)
    && !/\bnot\s*\(\s*hover\s*:\s*hover\s*\)/.test(prelude)
}

export function hasOnePxNeutralBorder(strippedLine) {
  return /1px solid var\((?:--dsw-alias-(?:border-|settings-card-stroke)|--console-border\b|--choice-border\b)/.test(strippedLine)
    || /inset 0 0 0 1px var\((?:--dsw-alias-(?:border-|settings-card-stroke)|--console-border\b|--choice-border\b)/.test(strippedLine)
}

function advanceRegexLiteral(src, i) {
  let j = i + 1
  let inClass = false
  while (j < src.length) {
    const ch = src[j]
    if (ch === '\n' || ch === '\r') return i
    if (ch === '\\') {
      if (j + 1 >= src.length || src[j + 1] === '\n' || src[j + 1] === '\r') return i
      j += 2
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      j += 1
      continue
    }
    if (ch === '[') {
      inClass = true
      j += 1
      continue
    }
    if (ch === '/') {
      j += 1
      while (j < src.length && /[a-z]/i.test(src[j])) j += 1
      return j
    }
    j += 1
  }
  return i
}

function stepNormalToken(src, i, allowRegex, afterDot) {
  const ch = src[i]
  if (/\s/.test(ch)) return { next: i + 1, allowRegex, afterDot }
  if (/[A-Za-z_$]/.test(ch)) {
    let j = i + 1
    while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j += 1
    const word = src.slice(i, j)
    return {
      next: j,
      allowRegex: !afterDot && REGEX_PRECEDING_KEYWORDS.has(word),
      afterDot: false,
    }
  }
  if (/[0-9]/.test(ch)) {
    let j = i + 1
    while (j < src.length && /[0-9A-Za-z_.]/.test(src[j])) j += 1
    return { next: j, allowRegex: false, afterDot: false }
  }
  if (ch === '=' && src[i + 1] === '>') {
    return { next: i + 2, allowRegex: true, afterDot: false }
  }
  if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
    return { next: i + 2, allowRegex: false, afterDot: false }
  }
  if (ch === '<' && src[i + 1] === '/') {
    return { next: i + 2, allowRegex: false, afterDot: false }
  }
  if (ch === '.') {
    return { next: i + 1, allowRegex: false, afterDot: true }
  }
  if (REGEX_PRECEDING_PUNCT.includes(ch)) {
    return { next: i + 1, allowRegex: true, afterDot: false }
  }
  return { next: i + 1, allowRegex: false, afterDot: false }
}

function advanceNonCode(src, i, allowRegex) {
  const ch = src[i]
  const next = src[i + 1]
  if (ch === '/' && next === '/') {
    const nl = src.indexOf('\n', i + 2)
    return { end: nl === -1 ? src.length : nl + 1, kind: 'comment' }
  }
  if (ch === '/' && next === '*') {
    const end = src.indexOf('*/', i + 2)
    return { end: end === -1 ? src.length : end + 2, kind: 'comment' }
  }
  if (ch === '/' && allowRegex) {
    const regexEnd = advanceRegexLiteral(src, i)
    if (regexEnd > i) return { end: regexEnd, kind: 'regex' }
  }
  if (ch === "'" || ch === '"' || ch === '`') {
    const quote = ch
    let j = i + 1
    while (j < src.length) {
      if (src[j] === '\\') {
        j += 2
        continue
      }
      if (quote === '`' && src[j] === '$' && src[j + 1] === '{') {
        let depth = 1
        let innerAllowRegex = true
        let innerAfterDot = false
        j += 2
        while (j < src.length && depth > 0) {
          const inner = advanceNonCode(src, j, innerAllowRegex)
          if (inner.end > j) {
            if (inner.kind !== 'comment') {
              innerAllowRegex = false
              innerAfterDot = false
            }
            j = inner.end
            continue
          }
          if (src[j] === '{') {
            depth += 1
            innerAllowRegex = true
            innerAfterDot = false
            j += 1
            continue
          }
          if (src[j] === '}') {
            depth -= 1
            innerAllowRegex = false
            innerAfterDot = false
            j += 1
            continue
          }
          const stepped = stepNormalToken(src, j, innerAllowRegex, innerAfterDot)
          j = stepped.next
          innerAllowRegex = stepped.allowRegex
          innerAfterDot = stepped.afterDot
        }
        continue
      }
      if (src[j] === quote) return { end: j + 1, kind: 'string' }
      j += 1
    }
    return { end: src.length, kind: 'string' }
  }
  return { end: i, kind: null }
}

function skipWsAndComments(src, idx) {
  let k = idx
  while (k < src.length) {
    if (/\s/.test(src[k])) {
      k += 1
      continue
    }
    if (src[k] === '/' && src[k + 1] === '/') {
      const nl = src.indexOf('\n', k + 2)
      k = nl === -1 ? src.length : nl + 1
      continue
    }
    if (src[k] === '/' && src[k + 1] === '*') {
      const end = src.indexOf('*/', k + 2)
      k = end === -1 ? src.length : end + 2
      continue
    }
    break
  }
  return k
}

function lineNumberAt(src, offset) {
  let line = 1
  for (let i = 0; i < offset; i += 1) {
    if (src.charCodeAt(i) === 10) line += 1
  }
  return line
}

/**
 * Extracts lowercase HTML/JSX opening tags (`<tag ...>`) while respecting quoted strings,
 * regex literals, TypeScript generics, and balanced `{ ... }` expressions so `=>` inside attributes does not terminate early.
 */
export function scanJsxOpeningTags(src) {
  const tags = []
  let i = 0
  let allowRegex = true
  let afterDot = false
  while (i < src.length) {
    const skipped = advanceNonCode(src, i, allowRegex)
    if (skipped.end > i) {
      if (skipped.kind !== 'comment') {
        allowRegex = false
        afterDot = false
      }
      i = skipped.end
      continue
    }
    if (src[i] === '<') {
      const precededByGenericBase = i > 0 && /[A-Za-z0-9_$)\]]/.test(src[i - 1])
      const m = precededByGenericBase ? null : /^<([a-z][a-z0-9-]*)(?=[\s/>])/.exec(src.slice(i, i + 40))
      if (m !== null) {
        const tagName = m[1]
        const start = i
        let j = i + 1 + tagName.length
        let braceDepth = 0
        let foundEnd = false
        let invalidJsxAttrs = false
        let innerAllowRegex = true
        let innerAfterDot = false
        while (j < src.length) {
          const inner = advanceNonCode(src, j, braceDepth > 0 ? innerAllowRegex : false)
          if (inner.end > j) {
            if (braceDepth > 0 && inner.kind !== 'comment') {
              innerAllowRegex = false
              innerAfterDot = false
            }
            j = inner.end
            continue
          }
          const c = src[j]
          if (c === '{') {
            braceDepth += 1
            innerAllowRegex = true
            innerAfterDot = false
            j += 1
            continue
          }
          if (c === '}') {
            if (braceDepth > 0) braceDepth -= 1
            innerAllowRegex = false
            innerAfterDot = false
            j += 1
            continue
          }
          if (braceDepth === 0) {
            if (c === '>') {
              foundEnd = true
              j += 1
              break
            }
            if (c === '|' || c === ',' || c === ';' || c === '<') {
              invalidJsxAttrs = true
              break
            }
            j += 1
            continue
          }
          const stepped = stepNormalToken(src, j, innerAllowRegex, innerAfterDot)
          j = stepped.next
          innerAllowRegex = stepped.allowRegex
          innerAfterDot = stepped.afterDot
        }
        if (foundEnd && !invalidJsxAttrs) {
          const raw = src.slice(start, j)
          tags.push({
            tagName,
            raw,
            attrsText: src.slice(start + 1 + tagName.length, j - 1),
            line: lineNumberAt(src, start),
          })
          i = j
          allowRegex = false
          afterDot = false
          continue
        }
      }
    }
    const stepped = stepNormalToken(src, i, allowRegex, afterDot)
    i = stepped.next
    allowRegex = stepped.allowRegex
    afterDot = stepped.afterDot
  }
  return tags
}

/**
 * Returns true when `propsText` (the inner text of an object literal `{ ... }`)
 * defines a top-level property named `propName` (ignoring nested objects/callbacks).
 */
export function hasTopLevelObjectProp(propsText, propName) {
  let i = 0
  let braceDepth = 0
  let parenDepth = 0
  let bracketDepth = 0
  let atKeyPos = true
  let allowRegex = true
  let afterDot = false
  while (i < propsText.length) {
    const skipped = advanceNonCode(propsText, i, allowRegex)
    if (skipped.end > i) {
      if (skipped.kind === 'comment') {
        i = skipped.end
        continue
      }
      if (skipped.kind === 'string' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && atKeyPos) {
        const rawKey = propsText.slice(i + 1, skipped.end - 1)
        const k = skipWsAndComments(propsText, skipped.end)
        if (rawKey === propName && propsText[k] === ':') return true
        atKeyPos = false
      } else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && atKeyPos) {
        atKeyPos = false
      }
      allowRegex = false
      afterDot = false
      i = skipped.end
      continue
    }
    const ch = propsText[i]
    if (ch === '{') {
      braceDepth += 1
      atKeyPos = false
      allowRegex = true
      afterDot = false
      i += 1
      continue
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1
      allowRegex = false
      afterDot = false
      i += 1
      continue
    }
    if (ch === '(') {
      parenDepth += 1
      atKeyPos = false
      allowRegex = true
      afterDot = false
      i += 1
      continue
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1
      allowRegex = false
      afterDot = false
      i += 1
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      atKeyPos = false
      allowRegex = true
      afterDot = false
      i += 1
      continue
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth -= 1
      allowRegex = false
      afterDot = false
      i += 1
      continue
    }
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === ',') {
        atKeyPos = true
        allowRegex = true
        afterDot = false
        i += 1
        continue
      }
      if (atKeyPos && !/\s/.test(ch)) {
        const idMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(propsText.slice(i, i + 64))
        if (idMatch !== null) {
          const id = idMatch[0]
          const k = skipWsAndComments(propsText, i + id.length)
          const nextCh = k < propsText.length ? propsText[k] : ''
          if (id === propName && (nextCh === ':' || nextCh === ',' || nextCh === '}' || nextCh === '')) {
            return true
          }
          atKeyPos = false
          allowRegex = false
          afterDot = false
          i += id.length
          continue
        }
        atKeyPos = false
      }
    }
    const stepped = stepNormalToken(propsText, i, allowRegex, afterDot)
    i = stepped.next
    allowRegex = stepped.allowRegex
    afterDot = stepped.afterDot
  }
  return false
}

/**
 * Extracts `h('tag', { ... })` calls across single or multiple lines using balanced braces.
 */
export function scanConsoleHCalls(src) {
  const calls = []
  let i = 0
  let allowRegex = true
  let afterDot = false
  while (i < src.length) {
    const skipped = advanceNonCode(src, i, allowRegex)
    if (skipped.end > i) {
      if (skipped.kind !== 'comment') {
        allowRegex = false
        afterDot = false
      }
      i = skipped.end
      continue
    }
    if (src[i] === 'h' && !afterDot && (i === 0 || !/[$\w.]/.test(src[i - 1]))) {
      const head = /^h\(\s*(['"])([a-z][a-z0-9-]*)\1\s*,\s*\{/.exec(src.slice(i, i + 64))
      if (head !== null) {
        const tagName = head[2]
        const objStart = i + head[0].length - 1
        let j = objStart + 1
        let depth = 1
        let innerAllowRegex = true
        let innerAfterDot = false
        while (j < src.length && depth > 0) {
          const inner = advanceNonCode(src, j, innerAllowRegex)
          if (inner.end > j) {
            if (inner.kind !== 'comment') {
              innerAllowRegex = false
              innerAfterDot = false
            }
            j = inner.end
            continue
          }
          if (src[j] === '{') {
            depth += 1
            innerAllowRegex = true
            innerAfterDot = false
            j += 1
            continue
          }
          if (src[j] === '}') {
            depth -= 1
            innerAllowRegex = false
            innerAfterDot = false
            j += 1
            continue
          }
          const stepped = stepNormalToken(src, j, innerAllowRegex, innerAfterDot)
          j = stepped.next
          innerAllowRegex = stepped.allowRegex
          innerAfterDot = stepped.afterDot
        }
        if (depth === 0) {
          calls.push({
            tagName,
            propsText: src.slice(objStart + 1, j - 1),
            line: lineNumberAt(src, i),
          })
          i = j
          allowRegex = false
          afterDot = false
          continue
        }
      }
    }
    const stepped = stepNormalToken(src, i, allowRegex, afterDot)
    i = stepped.next
    allowRegex = stepped.allowRegex
    afterDot = stepped.afterDot
  }
  return calls
}
