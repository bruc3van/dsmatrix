/**
 * Cross-chunk streaming `?token=` / `&token=` redactor for desktop-host stdout/stderr.
 * At most seven characters remain buffered between chunks so newline-free logs stay bounded.
 */

const TOKEN_BOUNDARY_CHARS = /[\s&#"'<>)\]},;]/
const TOKEN_MARKER = /[?&]token=/i
const TOKEN_MARKER_PREFIX = /^[?&](?:t(?:o(?:k(?:e(?:n)?)?)?)?)?$/i

function isTokenBoundaryChar(ch: string): boolean {
  if (ch === '') return false
  return ch.charCodeAt(0) <= 0x1f || TOKEN_BOUNDARY_CHARS.test(ch)
}

function findTokenBoundary(text: string): number {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) <= 0x1f || TOKEN_BOUNDARY_CHARS.test(text.charAt(i))) return i
  }
  return -1
}

export interface HostOutputRedactor {
  write(chunk: string): string
  end(): string
}

const EXTRA_SECRET_RES: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu, '$1 [redacted]'],
  [/\b(?:sk|kb)-dsmatrix-[A-Za-z0-9._-]{4,}/gu, '[redacted]'],
  [/(["']?\b(?:Set-)?Cookie|X-DSMatrix-(?:Device-Proof|Runner-Lease)\b["']?\s*:\s*)(?!\[redacted\]|<REDACTED_SECRET>)(?:"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^\r\n"}]+)/giu, '$1[redacted]'],
  [/\b(dsh-(?:desktop-session|auth-[a-z0-9_-]*)=)[^&#\s"'<>)\]},;]+/giu, '$1[redacted]'],
  [/([a-z][a-z0-9+.-]*:\/\/)(?!\[redacted\]@)[^/\s@?#]+@/giu, '$1[redacted]@'],
]

function redactExtraSecrets(text: string): string {
  let out = text
  for (const [re, replacement] of EXTRA_SECRET_RES) {
    out = out.replace(re, replacement)
  }
  return out
}

export function createHostOutputRedactor(): HostOutputRedactor {
  let pending = ''
  let state: 'scan' | 'marker' | 'value' = 'scan'

  const flush = (final: boolean): string => {
    let output = ''
    for (;;) {
      if (state === 'value') {
        const end = findTokenBoundary(pending)
        if (end < 0) {
          pending = ''
          break
        }
        pending = pending.slice(end)
        state = 'scan'
        continue
      }
      if (state === 'marker') {
        if (pending.length < 8) {
          if (!final) break
          output += pending
          pending = ''
          break
        }
        if (isTokenBoundaryChar(pending.charAt(7))) {
          output += pending.slice(0, 7)
          pending = pending.slice(7)
          state = 'scan'
          continue
        }
        output += pending.slice(0, 7) + '[redacted]'
        pending = pending.slice(7)
        state = 'value'
        continue
      }
      const found = pending.search(TOKEN_MARKER)
      if (found >= 0) {
        output += pending.slice(0, found)
        pending = pending.slice(found)
        state = 'marker'
        continue
      }
      if (final) {
        output += pending
        pending = ''
        break
      }
      let held = 0
      for (let length = Math.min(pending.length, 6); length > 0; length -= 1) {
        if (TOKEN_MARKER_PREFIX.test(pending.slice(-length))) {
          held = length
          break
        }
      }
      output += pending.slice(0, pending.length - held)
      pending = pending.slice(pending.length - held)
      break
    }
    return redactExtraSecrets(output)
  }

  return {
    write(chunk: string): string {
      pending += chunk
      return flush(false)
    },
    end(): string {
      return flush(true)
    },
  }
}
