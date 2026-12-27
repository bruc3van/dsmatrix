// Smart configuration paste parser for curl, .env, JSON snippets, and plain text.
import { findPresetByUrl, presetText } from './presets.ts'

const STAND_IN = /^\$|^%\w+%$|^<.*>$|^\{\{.*\}\}$|^\[.*\]$|your[_-]?|api[_-]?key|x{6,}|\.\.\.|…/i
const URL_HOLE = /\{[^}]*\}|<[^>]*>|\$\{?\w+\}?|%\w+%/

export interface ParsedPastedConfig {
  source: 'curl' | 'json' | 'env' | 'text'
  name: string
  baseUrl: string
  apiKey: string
  placeholderKey: string
  models: string[]
  urlHole: string
}

function cleanPaste(text: unknown): string {
  return String(text ?? '')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/[\u00a0\u2000-\u200a\u202f\u3000]/g, ' ')
    .replace(/＝/g, '=')
    .replace(/：/g, ':')
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim()
}

function normalizeBaseUrl(raw: unknown): string {
  const trimmed = String(raw ?? '').trim().replace(/[),.;:'"`]+$/, '')
  if (trimmed === '') return ''
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : (/^[^\s/]+\.[^\s/]+|^localhost\b/i.test(trimmed) ? 'https://' + trimmed : '')
  if (!/^https?:\/\//i.test(withScheme)) return ''
  return withScheme
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|completions|responses|messages|models)$/i, '')
}

function siteName(url: string): string {
  const matched = findPresetByUrl(url)
  if (matched) return presetText(matched.preset.name)
  let host = ''
  try { host = new URL(url).hostname } catch { return '' }
  if (/^[\d.]+$|:|^localhost$/.test(host)) return host
  let parts = host.split('.')
  if (parts.length > 1) parts = parts.slice(0, -1)
  if (parts.length > 1 && /^(co|com|org|net|ac|gov|edu)$/.test(parts.at(-1) ?? '')) parts = parts.slice(0, -1)
  const word = parts.filter(part => !/^(www|api|open|openapi|gateway|llm|inference)$/.test(part)).pop() || parts.pop() || host
  return word.charAt(0).toUpperCase() + word.slice(1)
}

function tryJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch (_notJson) {
    // Non-JSON payload falls through to alternative candidates or line parsers.
    return undefined
  }
}

function parseCurl(text: string): ParsedPastedConfig | null {
  let s = cleanPaste(text)
  const head = /^curl(?:\.exe)?(?=\s)/i.exec(s)
  if (!head) return null
  const cmd = /\^[ \t]*\r?\n/.test(s)
  const ps = /`[ \t]*\r?\n/.test(s) || /^curl\.exe/i.test(s)
  s = s.slice(head[0].length).replace(/(?:\\|\^|`)[ \t]*\r?\n/g, ' ')

  const words: string[] = []
  let w: string | null = null
  for (let i = 0; i < s.length;) {
    const c = s[i] ?? ''
    if (/\s/.test(c)) { if (w !== null) words.push(w); w = null; i += 1; continue }
    w ??= ''
    if (c === "'") {
      let j = i + 1
      for (;;) {
        const k = s.indexOf("'", j)
        if (k < 0) { w += s.slice(j); i = s.length; break }
        if (ps && s[k + 1] === "'") { w += s.slice(j, k) + "'"; j = k + 2; continue }
        w += s.slice(j, k); i = k + 1; break
      }
    } else if (c === '"') {
      for (i += 1; i < s.length && s[i] !== '"'; i += 1) {
        const esc = (s[i] === '\\' && /["\\$`]/.test(s[i + 1] ?? '')) || (ps && s[i] === '`')
        if (esc) i += 1
        w += s[i] ?? ''
      }
      i += 1
    } else if ((c === '\\' && !cmd && !ps) || (c === '^' && cmd)) {
      w += s[i + 1] ?? ''
      i += 2
    } else {
      w += c
      i += 1
    }
  }
  if (w !== null) words.push(w)

  const valued = /^(-[HdXuoAeFbcmT]|--(header|data|data-raw|data-binary|data-ascii|data-urlencode|json|request|url|user|output|user-agent|referer|form|cookie|max-time|connect-timeout|proxy|upload-file|retry|cert|key|cacert))$/
  let url = ''
  let body = ''
  const headers: string[] = []
  for (let i = 0; i < words.length; i += 1) {
    const x = words[i] ?? ''
    let opt = x
    let val: string | null = null
    if (/^-[Hd]./.test(x)) { opt = x.slice(0, 2); val = x.slice(2) }
    else if (valued.test(x)) { val = words[i + 1] ?? ''; i += 1 }
    else if (x.startsWith('-')) continue
    else { if (!url) url = x; continue }
    if (opt === '-H' || opt === '--header') headers.push(val)
    else if (opt === '--url') url = val
    else if (/^(-d|--data(-raw|-binary|-ascii)?|--json)$/.test(opt) && !val.startsWith('@')) body = val
  }

  const baseUrl = normalizeBaseUrl(url)
  let apiKey = ''
  let placeholderKey = ''
  for (const header of headers) {
    const m = /^\s*(authorization|x-api-key|api-key)\s*:\s*(.*?)\s*$/i.exec(header)
    if (!m) continue
    const headerName = m[1] ?? ''
    const headerVal = m[2] ?? ''
    const v = headerName.toLowerCase() === 'authorization' ? headerVal.replace(/^bearer\s+/i, '') : headerVal
    if (!v) continue
    if (STAND_IN.test(v)) placeholderKey = v
    else apiKey = v
    break
  }
  const models: string[] = []
  for (const b of [body, body.replace(/\\"/g, '"')]) {
    const parsed = tryJsonParse(b)
    if (parsed !== undefined) {
      const model = parsed !== null && typeof parsed === 'object' ? (parsed as { model?: unknown }).model : undefined
      if (typeof model === 'string' && model.trim()) models.push(model.trim())
      break
    }
  }
  if (!baseUrl && !apiKey && !placeholderKey) return null
  return {
    source: 'curl',
    name: baseUrl ? siteName(baseUrl) : '',
    baseUrl,
    apiKey,
    placeholderKey,
    models,
    urlHole: (URL_HOLE.exec(baseUrl) ?? [''])[0] ?? '',
  }
}

interface OpenCodeEntry {
  name?: unknown
  options: { baseURL: string; apiKey?: unknown }
  models?: unknown
}

function isOpenCodeEntry(v: unknown): v is OpenCodeEntry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const opts = (v as { options?: unknown }).options
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return false
  const baseURL = (opts as { baseURL?: unknown }).baseURL
  return typeof baseURL === 'string' && baseURL.trim() !== ''
}

function parseOpenCodeJson(json: Record<string, unknown>): ParsedPastedConfig | null {
  const provider = json.provider
  const block: Record<string, unknown> = provider && typeof provider === 'object' && !Array.isArray(provider)
    ? provider as Record<string, unknown>
    : isOpenCodeEntry(json)
      ? { '': json }
      : json
  const hit = Object.entries(block).find(([, v]) => isOpenCodeEntry(v))
  if (!hit || !isOpenCodeEntry(hit[1])) return null
  const entry = hit[1]
  const baseUrl = normalizeBaseUrl(entry.options.baseURL)
  const rawKey = typeof entry.options.apiKey === 'string' ? entry.options.apiKey.trim() : ''
  let apiKey = ''
  let placeholderKey = ''
  if (rawKey) {
    if (STAND_IN.test(rawKey) || /^\{(env|file):/.test(rawKey)) placeholderKey = rawKey
    else apiKey = rawKey
  }
  const models: string[] = []
  const list: Array<[string, unknown]> = Array.isArray(entry.models)
    ? entry.models.map((item): [string, unknown] => [typeof item === 'string' ? item : '', item])
    : Object.entries(entry.models && typeof entry.models === 'object' ? entry.models as Record<string, unknown> : {})
  for (const [k, m] of list) {
    const modelId = m !== null && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string'
      ? (m as { id: string }).id.trim()
      : ''
    const id = String(modelId || k).trim()
    if (id && !models.includes(id)) models.push(id)
  }
  return {
    source: 'json',
    name: (typeof entry.name === 'string' && entry.name.trim()) || siteName(baseUrl),
    baseUrl,
    apiKey,
    placeholderKey,
    models,
    urlHole: (URL_HOLE.exec(baseUrl) ?? [''])[0] ?? '',
  }
}

function parsePlain(body: string): ParsedPastedConfig | null {
  if (body.length > 6000) return null
  const urlMatch = /https?:\/\/[^\s"'<>，。；、]+/i.exec(body)
  if (!urlMatch) return null
  const baseUrl = normalizeBaseUrl(urlMatch[0])
  if (!baseUrl) return null
  const rest = body.slice(0, urlMatch.index) + ' ' + body.slice(urlMatch.index + urlMatch[0].length)
  const labelled = /(?:api[_-]?key|key|token|secret|密钥|令牌|秘钥)\s*[:：=]?\s*["'`]?([A-Za-z0-9][\w.\-~+/=]{11,})/i.exec(rest)
  let rawKey = labelled?.[1] ?? ''
  if (!rawKey) {
    for (const word of rest.split(/[\s"'`,，;；|]+/)) {
      const cleaned = word.replace(/^[^\w]+|[^\w=]+$/g, '')
      if ((/^(sk|ak|pk|rk|cr|ms|tp|fk|key)[-_]/i.test(cleaned) && cleaned.length >= 12)
        || (/^[A-Za-z0-9][\w.-]{31,}$/.test(cleaned) && /\d/.test(cleaned) && /[a-z]/i.test(cleaned))) {
        rawKey = cleaned
        break
      }
    }
  }
  let apiKey = ''
  let placeholderKey = ''
  if (rawKey) {
    if (STAND_IN.test(rawKey)) placeholderKey = rawKey
    else apiKey = rawKey
  }
  const modelMatch = /(?:model|模型)\s*[:：=]\s*["'`]?([A-Za-z0-9._:/@-]{2,80})/i.exec(rest)
  return {
    source: 'text',
    name: siteName(baseUrl),
    baseUrl,
    apiKey,
    placeholderKey,
    models: modelMatch?.[1] ? [modelMatch[1]] : [],
    urlHole: (URL_HOLE.exec(baseUrl) ?? [''])[0] ?? '',
  }
}

function parseEnvOrJson(text: string): ParsedPastedConfig | null {
  const body = cleanPaste(text)
  let json: Record<string, unknown> | null = null
  for (const candidate of [body, '{' + body + '}']) {
    const parsed = tryJsonParse(candidate.replace(/,\s*([}\]])/g, '$1').replace(/,\s*$/, ''))
    if (parsed !== undefined && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>
      break
    }
  }
  if (json) {
    const oc = parseOpenCodeJson(json)
    if (oc) return oc
  }
  const vars: Record<string, string> = {}
  const put = (k: string, v: unknown) => {
    if (typeof v === 'string' && v.trim() && !(k in vars)) vars[k] = v.trim()
  }
  if (json) {
    const walk = (obj: unknown, depth: number) => {
      if (!obj || typeof obj !== 'object' || depth > 3) return
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') put(k, v)
        else walk(v, depth + 1)
      }
    }
    walk(json, 0)
  } else {
    for (let line of body.split(/\r\n?|\n/)) {
      line = line.replace(/^(\s*set\s+)"([^"]*)"\s*$/i, '$1$2')
      const many = [...line.matchAll(/(?:\b(?:export|set|setx)\s+|\$env:)?\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^\s"';&]+)/gi)]
      if (many.length > 1) {
        for (const match of many) {
          const k = match[1] ?? ''
          const v = match[2] ?? ''
          if (k) put(k, v.replace(/^(["'])(.*)\1$/, '$2'))
        }
        continue
      }
      const m = /^\s*(?:export\s+|set\s+|setx\s+|env\s+|\$env:)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?:=|:|\s)\s*(.*?)\s*[;,]?\s*$/i.exec(line)
      if (!m) continue
      const key = m[1] ?? ''
      const rawVal = m[2] ?? ''
      const quoted = /^(["'])(.*)\1$/.exec(rawVal)
      put(key, quoted ? (quoted[2] ?? '') : rawVal.replace(/\s+#.*$/, ''))
    }
  }

  const baseRe = /^(?:(\w+?)_)?(?:BASE_URL|API_BASE|API_URL|API_BASE_URL|BASEURL|BASE|ENDPOINT|URL|HOST|API_HOST)$/i
  const keyRe = /^(?:(\w+?)_)?(?:AUTH_TOKEN|API_KEY|API_TOKEN|ACCESS_TOKEN|KEY|TOKEN|SECRET_KEY|APIKEY)$/i
  const modelRe = /^(?:(\w+?)_)?MODEL$/i
  const nameRe = /^(?:DISPLAY_?NAME|PROVIDER_?NAME|NAME)$/i

  let baseUrl = ''
  let apiKey = ''
  let placeholderKey = ''
  let name = ''
  const models: string[] = []
  let matchedVars = 0

  for (const [k, v] of Object.entries(vars)) {
    let m: RegExpExecArray | null
    if ((m = baseRe.exec(k)) && !/PROXY$/i.test(k)) {
      const normalized = normalizeBaseUrl(v)
      if (!normalized) continue
      matchedVars += 1
      if (!baseUrl || /^OPENAI$/i.test(m[1] ?? '')) baseUrl = normalized
    } else if ((m = keyRe.exec(k)) && !/^(GITHUB|GH|NPM|AWS|HF|HUGGINGFACE|SLACK|DISCORD)$/i.test(m[1] ?? '')) {
      matchedVars += 1
      if (!apiKey && !placeholderKey) {
        if (STAND_IN.test(v)) placeholderKey = v
        else apiKey = v
      }
    } else if (modelRe.test(k) && v && !models.includes(v)) {
      models.push(v)
    } else if (nameRe.test(k) && !name) {
      name = v
    }
  }

  if (!baseUrl) {
    const plain = parsePlain(body)
    if (plain) return plain
  }
  if (matchedVars === 0 || (!baseUrl && !apiKey && !placeholderKey)) return null
  return {
    source: json ? 'json' : 'env',
    name: name || (baseUrl ? siteName(baseUrl) : ''),
    baseUrl,
    apiKey,
    placeholderKey,
    models,
    urlHole: (URL_HOLE.exec(baseUrl) ?? [''])[0] ?? '',
  }
}

const MAX_PASTE_CHARS = 256 * 1024

export function parsePastedConfig(text: unknown): ParsedPastedConfig | null {
  const raw = String(text ?? '')
  if (raw.length > MAX_PASTE_CHARS) return null
  const cleaned = cleanPaste(raw)
  if (!cleaned) return null
  return parseCurl(cleaned) ?? parseEnvOrJson(cleaned)
}
