// Standard mcpServers JSON parsing shared by the MCP library and profile editor.
import { t } from './i18n.ts'
import type { ManagedMcpServer } from './types.ts'

const MAX_MCP_JSON_CHARS = 256 * 1024
const TRAILING_COMMAS = /("(?:[^"\\]|\\[\s\S])*")|,\s*(?=[}\]]|$)/g
const KNOWN_HTTP_TYPES = new Set(['http', 'streamablehttp', 'streamable-http', 'streamable_http'])

export type McpJsonErrorCode = 'empty' | 'too-large' | 'invalid-json' | 'unsupported-transport' | 'no-server'

export interface ParsedMcpEntry {
  rawName: string
  name: string
  title: string
  description: string
  ignored: string[]
  config: ManagedMcpServer
}

export type ParseMcpJsonResult =
  | { ok: true; entries: ParsedMcpEntry[]; unsupported: string[] }
  | { ok: false; code: McpJsonErrorCode; unsupported: string[] }

export function mcpJsonErrorText(result: { code: McpJsonErrorCode }): string {
  if (result.code === 'empty') return t('请粘贴包含 MCP 服务器配置的 JSON 内容')
  if (result.code === 'too-large') return t('JSON 内容过长，请分段导入')
  if (result.code === 'invalid-json') return t('JSON 格式有误，请检查括号与引号后重试')
  if (result.code === 'unsupported-transport') return t('暂不支持该传输方式（例如旧版 SSE）。请使用 stdio 或 Streamable HTTP 配置。')
  return t('未在 JSON 中找到包含 url 或 command 的 MCP 服务器配置')
}

function slugId(raw: unknown): string {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return cleaned || 'mcp-server'
}

function tryJsonParse(candidate: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(candidate) }
  } catch (_parseAttemptFailed) {
    // Try next relaxed JSON candidate.
    return { ok: false }
  }
}

function parseJsonWithFallbacks(text: string): { ok: true; value: unknown } | { ok: false } {
  const stripped = text.trim().replace(/^```(?:json|jsonc)?\s*/i, '').replace(/\s*```$/, '').trim()
  const candidates = [stripped, '{' + stripped + '}']
  for (const candidate of [...candidates, ...candidates.map(value => value.replace(TRAILING_COMMAS, '$1'))]) {
    const attempt = tryJsonParse(candidate)
    if (attempt.ok) return attempt
  }
  return { ok: false }
}

function normalizePairs(raw: unknown): { pairs: Record<string, string> | undefined; complete: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { pairs: undefined, complete: false }
  const out: Record<string, string> = {}
  let complete = true
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim()
    if (key === '') { complete = false; continue }
    if (typeof v === 'string') out[key] = v
    else if (typeof v === 'number' || typeof v === 'boolean') out[key] = String(v)
    else complete = false
  }
  return { pairs: Object.keys(out).length > 0 ? out : undefined, complete }
}

function normalizeOne(rawName: unknown, raw: unknown): ParsedMcpEntry | 'unsupported-transport' | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const url = typeof record.url === 'string' && record.url.trim() !== '' ? record.url.trim()
    : typeof record.serverUrl === 'string' && record.serverUrl.trim() !== '' ? record.serverUrl.trim() : ''
  const command = typeof record.command === 'string' && record.command.trim() !== '' ? record.command.trim() : ''
  if (url === '' && command === '') return null

  const rawType = typeof record.transport === 'string' && record.transport.trim() !== '' ? record.transport.trim().toLowerCase()
    : typeof record.type === 'string' ? record.type.trim().toLowerCase() : ''
  const explicitHttp = KNOWN_HTTP_TYPES.has(rawType)
  if (rawType !== '' && rawType !== 'stdio' && !explicitHttp) return 'unsupported-transport'

  const useHttp = explicitHttp || (rawType === '' && command === '')
  if (useHttp ? url === '' : command === '') return null

  const displayName = String(rawName || record.name || '').trim()
  const name = slugId(displayName || 'mcp')
  const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : (displayName || name)
  const description = typeof record.description === 'string' ? record.description.trim() : ''

  const ignored = new Set(Object.keys(record))
  for (const key of ['name', 'title', 'description', 'type', 'transport', 'enabled']) ignored.delete(key)

  if (useHttp) {
    ignored.delete(typeof record.url === 'string' && record.url.trim() !== '' ? 'url' : 'serverUrl')
    const { pairs: headers, complete } = normalizePairs(record.headers)
    if (record.headers === undefined || complete) ignored.delete('headers')
    return {
      rawName: displayName || name,
      name,
      title,
      description,
      ignored: [...ignored],
      config: { name, transport: 'streamable-http', url, ...(headers ? { headers } : {}), enabled: record.enabled !== false },
    }
  }

  ignored.delete('command')
  const rawArgs = record.args
  const args = Array.isArray(rawArgs) ? rawArgs.filter((item): item is string => typeof item === 'string') : undefined
  if (rawArgs === undefined || (Array.isArray(rawArgs) && args !== undefined && args.length === rawArgs.length)) ignored.delete('args')
  const { pairs: env, complete: envComplete } = normalizePairs(record.env)
  if (record.env === undefined || envComplete) ignored.delete('env')
  const cwd = typeof record.cwd === 'string' && record.cwd.trim() !== '' ? record.cwd.trim() : undefined
  if (record.cwd === undefined || typeof record.cwd === 'string') ignored.delete('cwd')
  return {
    rawName: displayName || name,
    name,
    title,
    description,
    ignored: [...ignored],
    config: {
      name,
      transport: 'stdio',
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      enabled: record.enabled !== false,
    },
  }
}

function uniqueMcpIds(items: ParsedMcpEntry[]): ParsedMcpEntry[] {
  const used = new Set<string>()
  for (const item of items) {
    const base = item.name
    let name = base
    for (let n = 2; used.has(name); n += 1) name = (base.slice(0, 28) + '-' + String(n)).slice(0, 32)
    if (name !== base) {
      item.name = name
      item.config.name = name
    }
    used.add(name)
  }
  return items
}

export function parseMcpJsonDetailed(text: unknown): ParseMcpJsonResult {
  const raw = String(text ?? '')
  if (raw.length > MAX_MCP_JSON_CHARS) return { ok: false, code: 'too-large', unsupported: [] }
  if (raw.trim() === '') return { ok: false, code: 'empty', unsupported: [] }

  const decoded = parseJsonWithFallbacks(raw)
  if (!decoded.ok) return { ok: false, code: 'invalid-json', unsupported: [] }
  const json = decoded.value
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, code: 'no-server', unsupported: [] }
  const obj = json as Record<string, unknown>

  const entries: ParsedMcpEntry[] = []
  const unsupported: string[] = []
  const collect = (rawName: unknown, value: unknown): boolean => {
    const parsed = normalizeOne(rawName, value)
    if (parsed === null) return false
    if (parsed === 'unsupported-transport') unsupported.push(String(rawName || 'default'))
    else entries.push(parsed)
    return true
  }

  const container = obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
    ? obj.mcpServers as Record<string, unknown>
    : obj.servers && typeof obj.servers === 'object' && !Array.isArray(obj.servers)
      ? obj.servers as Record<string, unknown>
      : null
  if (container) {
    for (const [k, v] of Object.entries(container)) collect(k, v)
  } else if (!collect(obj.name, obj)) {
    for (const [k, v] of Object.entries(obj)) collect(k, v)
  }

  if (entries.length > 0) return { ok: true, entries: uniqueMcpIds(entries), unsupported }
  if (unsupported.length > 0) return { ok: false, code: 'unsupported-transport', unsupported }
  return { ok: false, code: 'no-server', unsupported: [] }
}

export function parseMcpJson(text: unknown): ParsedMcpEntry[] | null {
  const result = parseMcpJsonDetailed(text)
  return result.ok ? result.entries : null
}
