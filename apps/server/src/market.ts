/**
 * The organisation's market: plugins IT has reviewed, and a library of skills.
 *
 * Plugins are picked from public plugin indexes (or entered by hand for an
 * internal package), each pinned to one version, and served back to the
 * organisation's clients as a plugin index in the official format 1, so the
 * Discover page lists them first. A blocked package name is added to every
 * person's `plugins.blocked`, which removes it from their profile.
 *
 * Skills are stored here as files and delivered in each person's desired
 * state: those for everyone always, and the optional ones a person chose in
 * the client.
 *
 * The index carries no signature (the official reader has none): what it
 * lists is a recommendation. What a device must or must not run stays in the
 * signed desired state.
 * @module @dsmatrix/server/market
 */

import { createHmac } from 'node:crypto'
import { canonicalJson, detectSecretFindings, isScriptPath, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, validateProfileSpec, validateSafeLogoSvg, type ManagedMcpServer, type ManagedSkill } from '@dsmatrix/protocol'
import { parseStoredIdentityHeaders, validateIdentityHeaders, type McpIdentityHeader } from './attributes.ts'
import type { ServerConfig } from './config.ts'
import { newId, randomToken, safeEqual, sha256, type Sealer } from './crypto.ts'
import { retryTransaction, type Db } from './db.ts'
import { cancelResponseBody, HttpError } from './http.ts'
import { safeOutboundFetch } from './outbound-guard.ts'
import type { User } from './store.ts'
import { parsePluginTarball } from './tarball.ts'

export const SKILL_TOKEN_CREDENTIAL_REF = 'DSMATRIX_SKILL_TOKEN'
export const SKILL_TOKEN_PREFIX = 'sk-dsmatrix-skill-'
export const SKILL_DEVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS = 24 * 60 * 60 * 1000

export const SKILL_DISTRIBUTIONS = ['everyone', 'optional', 'profile'] as const
export type SkillDistribution = typeof SKILL_DISTRIBUTIONS[number]
export const SKILL_CONFLICT_POLICIES = ['skip', 'overwrite'] as const
export type SkillConflictPolicy = typeof SKILL_CONFLICT_POLICIES[number]
export const MAX_BATCH_SKILLS = 100
export const MCP_DISTRIBUTIONS = ['everyone', 'optional', 'profile'] as const
export type McpDistribution = typeof MCP_DISTRIBUTIONS[number]

export interface BatchSkillItemInput {
  id: string
  title: string
  description?: string | null
  distribution?: SkillDistribution
  overwrite?: boolean
  files: Record<string, string>
}

export interface ValidatedBatchSkillItem {
  id: string
  title: string
  description: string | null
  distribution: SkillDistribution
  overwrite: boolean
  files: Record<string, string>
}

export interface BatchSkillImportResult {
  created: string[]
  updated: string[]
  skipped: string[]
}

/** Literal text, or translations keyed by language with an English fallback (the official LocalizedText). */
export type LocalizedText = string | Record<string, string>

/** Placeholder used by the console for MCP env and header values. */

export type MarketSource =
  | { type: 'npm'; registry?: string }
  | { type: 'git'; url: string; commit: string; path?: string }
  | { type: 'hosted'; sha256: string; integrity: string; sizeBytes: number; externalDependencies: string[] }

export interface MarketVersion {
  version: string
  publishTimestamp: number
  source: MarketSource
  engines: { dsh?: string }
}

/** Display fields of one plugin, as an index lists them. */
export interface PluginEntry {
  title?: LocalizedText
  description?: LocalizedText
  icon?: string
  author?: string
  homepage?: string
  repository?: { url: string; directory?: string }
  category?: { id: string; title: LocalizedText }
  keywords?: string[]
}

export interface CompanyPlugin extends PluginEntry {
  name: string
  status: 'approved' | 'blocked'
  version?: MarketVersion
  sourceId: string | null
  featured: boolean
  note: string | null
  reviewedBy: string | null
  reviewedAt: number
}

export interface SourceSummary {
  id: string
  url: string
  title: LocalizedText | null
  pluginCount: number
  fetchedAt: number | null
  error: string | null
}

export interface LibrarySkill {
  id: string
  title: string
  description: string | null
  distribution: SkillDistribution
  version: number
  files: Record<string, string>
  subscribers: number
  createdBy: string | null
  createdAt: number
  updatedAt: number
}

export interface SkillMeta {
  id: string
  title: string
  description: string | null
  distribution: SkillDistribution
  version: number
  fileNames: string[]
  filesSha256: string
  subscribers: number
  createdBy: string | null
  createdAt: number
  updatedAt: number
}

export const SKILL_SUBMISSION_STATUSES = ['pending', 'approved', 'rejected'] as const
export type SkillSubmissionStatus = typeof SKILL_SUBMISSION_STATUSES[number]

export interface SkillSubmissionRecord {
  id: string
  userId: string
  skillId: string
  title: string
  description: string | null
  files: Record<string, string>
  note: string | null
  status: SkillSubmissionStatus
  reviewNote: string | null
  reviewedBy: string | null
  createdAt: number
  reviewedAt: number | null
}

export interface SkillSubmissionSummary {
  id: string
  userId: string
  skillId: string
  title: string
  description: string | null
  fileCount: number
  scriptCount: number
  fileNames: string[]
  note: string | null
  status: SkillSubmissionStatus
  reviewNote: string | null
  reviewedBy: string | null
  createdAt: number
  reviewedAt: number | null
}

export interface LibraryMcp {
  id: string
  title: string
  description: string | null
  distribution: McpDistribution
  version: number
  config: ManagedMcpServer
  proxy: boolean
  identityHeaders: McpIdentityHeader[]
  subscribers: number
  createdBy: string | null
  createdAt: number
  updatedAt: number
}

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

export function isValidPackageName(name: string): boolean {
  return PACKAGE_NAME.test(name) && name.length <= 214
}
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/
const COMMIT = /^[0-9a-f]{40}$/
const DIRECTORY = /^[\w.@+-]+(?:\/[\w.@+-]+)*$/
const ICON_DATA = /^data:(image\/(?:svg\+xml|png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/
const LANGUAGE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/
const MAX_SOURCE_BYTES = 16 * 1024 * 1024
const COMPANY_LABEL = 'recommended'

// ---------- reading index documents ----------

function text(value: unknown, max = 2000): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : undefined
}

/** Keep a LocalizedText only in a shape the official validator accepts. */
export function localized(value: unknown, max = 2000): LocalizedText | undefined {
  const literal = text(value, max)
  if (literal !== undefined) return literal
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [language, item] of Object.entries(value)) {
    const translated = text(item, max)
    if (LANGUAGE.test(language) && translated !== undefined) out[language] = translated
  }
  return out['en'] === undefined ? undefined : out
}

function absoluteUrl(value: unknown, protocols: string[], base?: string): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  try {
    const url = base === undefined ? new URL(value) : new URL(value, base)
    if (!protocols.includes(url.protocol) || url.username !== '' || url.password !== '') return undefined
    return url.href
  } catch {
    return undefined
  }
}

/** A page or repository URL: http(s), no credentials, query or fragment. */
function pageUrl(value: unknown): string | undefined {
  const url = absoluteUrl(value, ['https:', 'http:'])
  if (url === undefined) return undefined
  const parsed = new URL(url)
  return parsed.search === '' && parsed.hash === '' ? url : undefined
}

function icon(value: unknown, indexUrl: string): string | undefined {
  if (typeof value !== 'string') return undefined
  const data = ICON_DATA.exec(value)
  if (data !== null) {
    const mime = data[1] ?? ''
    const raw = Buffer.from(data[2] ?? '', 'base64')
    if (raw.length === 0 || raw.length > 32 * 1024) return undefined
    if (mime === 'image/svg+xml') {
      try {
        let safeSvg = validateSafeLogoSvg(raw.toString('utf8'), 'plugin.icon')
        if (safeSvg.startsWith('data:image/')) return safeSvg
        const openEnd = safeSvg.indexOf('>')
        if (openEnd >= 0 && !/\bxmlns\s*=/.test(safeSvg.slice(0, openEnd + 1))) {
          safeSvg = safeSvg.replace(/^<svg(?=[\s>])/i, '<svg xmlns="http://www.w3.org/2000/svg"')
        }
        return 'data:image/svg+xml;base64,' + Buffer.from(safeSvg, 'utf8').toString('base64')
      } catch (_unsafeSvg) {
        // Fail closed when an external index supplies a disallowed or malformed SVG icon.
        return undefined
      }
    }
    return value
  }
  // Relative references resolve against the index they came from; only https survives the move to another index.
  return absoluteUrl(value, ['https:'], indexUrl)
}

function comparePrerelease(a: string, b: string): number {
  const leftParts = a.split('.')
  const rightParts = b.split('.')
  const limit = Math.min(leftParts.length, rightParts.length)
  for (let index = 0; index < limit; index += 1) {
    const leftPart = leftParts[index] ?? ''
    const rightPart = rightParts[index] ?? ''
    if (leftPart === rightPart) continue
    const leftNum = /^\d+$/.test(leftPart)
    const rightNum = /^\d+$/.test(rightPart)
    if (leftNum && rightNum) return Number(leftPart) - Number(rightPart)
    if (leftNum !== rightNum) return leftNum ? -1 : 1
    return leftPart < rightPart ? -1 : 1
  }
  return leftParts.length - rightParts.length
}

export function compareSemver(a: string, b: string): number {
  const left = SEMVER.exec(a)
  const right = SEMVER.exec(b)
  if (left === null || right === null) return a.localeCompare(b)
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(left[index]) - Number(right[index])
    if (difference !== 0) return difference
  }
  if (left[4] === undefined || right[4] === undefined) return left[4] === undefined ? (right[4] === undefined ? 0 : 1) : -1
  return comparePrerelease(left[4], right[4])
}

function marketSource(value: unknown): MarketSource | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const source = value as Record<string, unknown>
  if (source['type'] === 'npm') {
    if (source['registry'] === undefined) return { type: 'npm' }
    const registry = absoluteUrl(source['registry'], ['https:', 'http:'])
    return registry === undefined ? undefined : { type: 'npm', registry }
  }
  if (source['type'] === 'git') {
    const url = pageUrl(source['url'])
    const commit = typeof source['commit'] === 'string' ? source['commit'] : ''
    if (url === undefined || !url.startsWith('https:') || !COMMIT.test(commit)) return undefined
    const path = source['path']
    if (path !== undefined && (typeof path !== 'string' || !DIRECTORY.test(path) || path.split('/').some(part => part === '.' || part === '..'))) return undefined
    return { type: 'git', url: url.replace(/\/$/, ''), commit, ...typeof path === 'string' && { path } }
  }
  return undefined
}

export function marketVersion(value: unknown): MarketVersion | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const entry = value as Record<string, unknown>
  const version = typeof entry['version'] === 'string' && SEMVER.test(entry['version']) ? entry['version'] : undefined
  const published = entry['publishTimestamp']
  const source = marketSource(entry['source'])
  if (version === undefined || source === undefined || typeof published !== 'number' || !Number.isInteger(published) || published < 0 || published >= 1e11) return undefined
  const engines = entry['engines'] as Record<string, unknown> | undefined
  const dsh = text(engines?.['dsh'], 200)
  return { version, publishTimestamp: published, source, engines: dsh === undefined ? {} : { dsh } }
}

interface SourcePlugin extends PluginEntry {
  name: string
  versions: MarketVersion[]
  search: string
}

interface SourceDocument { title: LocalizedText; plugins: Map<string, SourcePlugin> }

function plainText(value: LocalizedText | undefined): string {
  return value === undefined ? '' : typeof value === 'string' ? value : Object.values(value).join(' ')
}

/** Every plugin of a fetched index that is usable here; malformed entries are skipped, not fatal. */
export function readSourceDocument(raw: unknown, indexUrl: string): SourceDocument {
  if (raw === null || typeof raw !== 'object' || (raw as Record<string, unknown>)['format'] !== 1) throw new HttpError(422, 'invalid_index', 'not a format 1 plugin index')
  const doc = raw as Record<string, unknown>
  if (!Array.isArray(doc['plugins'])) throw new HttpError(422, 'invalid_index', 'the index lists no plugins')
  const categories = ((doc['metadata'] as Record<string, unknown> | undefined)?.['categories'] ?? {}) as Record<string, { title?: unknown } | undefined>
  const plugins = new Map<string, SourcePlugin>()
  for (const item of doc['plugins'] as unknown[]) {
    if (item === null || typeof item !== 'object') continue
    const plugin = item as Record<string, unknown>
    const name = typeof plugin['name'] === 'string' && PACKAGE_NAME.test(plugin['name']) && plugin['name'].length <= 214 ? plugin['name'] : undefined
    if (name === undefined || plugins.has(name)) continue
    const versions = (Array.isArray(plugin['versions']) ? plugin['versions'] : []).map(marketVersion).filter((entry): entry is MarketVersion => entry !== undefined)
    if (versions.length === 0) continue
    versions.sort((a, b) => compareSemver(b.version, a.version))
    const metadata = (plugin['metadata'] ?? {}) as Record<string, unknown>
    const categoryId = text(metadata['category'], 100)
    const categoryTitle = categoryId === undefined ? undefined : localized(categories[categoryId]?.title, 200)
    const repository = plugin['repository'] as Record<string, unknown> | undefined
    const repositoryUrl = pageUrl(repository?.['url'])
    const directory = repository?.['directory']
    const entry: SourcePlugin = { name, versions, search: '' }
    const title = localized(plugin['title'], 200)
    const description = localized(plugin['description'])
    const author = text(plugin['author'], 200)
    const homepage = pageUrl(plugin['homepage'])
    const image = icon(plugin['icon'], indexUrl)
    if (title !== undefined) entry.title = title
    if (description !== undefined) entry.description = description
    if (author !== undefined) entry.author = author
    if (homepage !== undefined) entry.homepage = homepage
    if (image !== undefined) entry.icon = image
    if (repositoryUrl !== undefined) entry.repository = { url: repositoryUrl, ...typeof directory === 'string' && DIRECTORY.test(directory) && { directory } }
    if (categoryId !== undefined && categoryTitle !== undefined) entry.category = { id: categoryId, title: categoryTitle }
    const keywords = Array.isArray(metadata['keywords']) ? metadata['keywords'].filter((word): word is string => typeof word === 'string' && word.length <= 100).slice(0, 40) : []
    if (keywords.length > 0) entry.keywords = keywords
    entry.search = [name, plainText(title), plainText(description), author ?? '', plainText(categoryTitle), ...keywords].join(' ').toLowerCase()
    plugins.set(name, entry)
  }
  return { title: localized(doc['title'], 200) ?? indexUrl, plugins }
}

// ---------- the market ----------

interface PluginRow {
  name: string; status: string; entry: string; version: string | null; version_entry: string | null; source_id: string | null
  featured: number; note: string | null; reviewed_by: string | null; reviewed_at: number
}

interface SkillRow {
  id: string; title: string; description: string | null; distribution: string; files: string; version: number
  files_sha256?: string | null; file_names?: string | null
  created_by: string | null; created_at: number; updated_at: number
}

interface SkillMetaRow {
  id: string; title: string; description: string | null; distribution: string; version: number
  files_sha256: string | null; file_names: string | null
  created_by: string | null; created_at: number; updated_at: number
}

interface McpRow {
  id: string; title: string; description: string | null; distribution: string; config: string; version: number
  proxy: number; identity_headers?: string | null; created_by: string | null; created_at: number; updated_at: number
}

function toPlugin(row: PluginRow): CompanyPlugin {
  const entry = JSON.parse(row.entry) as PluginEntry
  return {
    ...entry,
    name: row.name,
    status: row.status === 'blocked' ? 'blocked' : 'approved',
    ...row.version_entry !== null && { version: JSON.parse(row.version_entry) as MarketVersion },
    sourceId: row.source_id,
    featured: row.featured === 1,
    note: row.note,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
  }
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > max) throw new HttpError(400, 'invalid_' + field)
  return value.trim() === '' ? null : value.trim()
}

const MARKET_TOKEN_ROTATE_MS = 24 * 60 * 60 * 1000
const MARKET_TOKEN_GRACE_BUCKETS = 7

export interface MarketOptions {
  now?: () => number
  tokenRotateMs?: number
  tokenGraceBuckets?: number
  storeCacheVersion?: () => number
}

export function createMarket(db: Db, tenantId: string, config: ServerConfig, fetchImpl: typeof fetch, sealer: Sealer, options: MarketOptions = {}) {
  const nowFn = options.now ?? Date.now
  const rotateMs = options.tokenRotateMs ?? MARKET_TOKEN_ROTATE_MS
  const graceBuckets = options.tokenGraceBuckets ?? MARKET_TOKEN_GRACE_BUCKETS
  const storeCacheVersion = options.storeCacheVersion
  let syncedStoreVersion = storeCacheVersion?.() ?? 0
  // MCP env/header values routinely carry bearer tokens. Keep the whole entry
  // sealed at rest; the prefix leaves pre-encryption rows readable once so they
  // can be resealed without a destructive migration.
  const SEALED_CONFIG = 'sealed:'
  const sealMcpConfig = (serialised: string): string => SEALED_CONFIG + sealer.seal(serialised)
  const openMcpConfig = (stored: string): string => stored.startsWith(SEALED_CONFIG) ? sealer.open(stored.slice(SEALED_CONFIG.length)) : stored

  /** Re-seal rows written before MCP configuration was encrypted. Idempotent and safe to run at every start. */
  async function sealMcpConfigsAtRest(): Promise<void> {
    const rows = await db.all<{ id: string; config: string }>('SELECT id, config FROM market_mcps WHERE tenant_id = $1', [tenantId])
    for (const row of rows) {
      if (row.config.startsWith(SEALED_CONFIG)) continue
      await db.run('UPDATE market_mcps SET config = $1 WHERE tenant_id = $2 AND id = $3 AND config = $4', [sealMcpConfig(row.config), tenantId, row.id, row.config])
    }
  }

  /** Parsed source documents, keyed by source id and fetch time. */
  const parsed = new Map<string, { fetchedAt: number; doc: SourceDocument }>()

  // ---------- sources ----------

  async function sources(): Promise<SourceSummary[]> {
    const rows = await db.all<{ id: string; url: string; title: string | null; plugin_count: number; fetched_at: number | null; error: string | null }>(
      'SELECT id, url, title, plugin_count, fetched_at, error FROM market_sources WHERE tenant_id = $1 ORDER BY created_at', [tenantId])
    return rows.map(row => ({ id: row.id, url: row.url, title: row.title === null ? null : JSON.parse(row.title) as LocalizedText, pluginCount: row.plugin_count, fetchedAt: row.fetched_at, error: row.error }))
  }

  async function download(url: string): Promise<{ raw: string; doc: SourceDocument }> {
    let response: Response
    try {
      response = await safeOutboundFetch(
        url,
        {
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        },
        {
          allowedProtocols: ['https:', 'http:'],
          allowPrivateEndpoints: config.allowPrivateEndpoints === true,
        },
        fetchImpl,
      )
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'index_unreachable', error instanceof Error ? error.message : String(error))
    }
    if (!response.ok) {
      await cancelResponseBody(response)
      throw new HttpError(502, 'index_unreachable', 'HTTP ' + String(response.status))
    }
    const chunks: Buffer[] = []
    let bytes = 0
    try {
      for await (const chunk of response.body ?? []) {
        bytes += chunk.byteLength
        if (bytes > MAX_SOURCE_BYTES) {
          await cancelResponseBody(response)
          throw new HttpError(422, 'invalid_index', 'larger than 16 MB')
        }
        chunks.push(Buffer.from(chunk))
      }
    } catch (error) {
      await cancelResponseBody(response)
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'index_unreachable', error instanceof Error ? error.message : String(error))
    }
    const text = Buffer.concat(chunks, bytes).toString('utf8')
    let raw: unknown
    try { raw = JSON.parse(text) } catch { throw new HttpError(422, 'invalid_index', 'not JSON') }
    return { raw: text, doc: readSourceDocument(raw, url) }
  }

  async function addSource(input: Record<string, unknown>): Promise<SourceSummary> {
    const url = pageUrl(input['url']) ?? absoluteUrl(input['url'], ['https:', 'http:'])
    if (url === undefined) throw new HttpError(400, 'invalid_url')
    if ((await sources()).some(source => source.url === url)) throw new HttpError(409, 'source_exists')
    const { raw, doc } = await download(url)
    const id = newId('src')
    const now = Date.now()
    await db.run('INSERT INTO market_sources (id, tenant_id, url, title, plugin_count, document, fetched_at, error, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $7)',
      [id, tenantId, url, JSON.stringify(doc.title), doc.plugins.size, raw, now])
    parsed.set(id, { fetchedAt: now, doc })
    return { id, url, title: doc.title, pluginCount: doc.plugins.size, fetchedAt: now, error: null }
  }

  async function refreshSource(id: string): Promise<SourceSummary> {
    const row = await db.get<{ url: string }>('SELECT url FROM market_sources WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (row === undefined) throw new HttpError(404, 'source_not_found')
    try {
      const { raw, doc } = await download(row.url)
      const now = Date.now()
      await db.run('UPDATE market_sources SET title = $1, plugin_count = $2, document = $3, fetched_at = $4, error = NULL WHERE tenant_id = $5 AND id = $6',
        [JSON.stringify(doc.title), doc.plugins.size, raw, now, tenantId, id])
      parsed.set(id, { fetchedAt: now, doc })
    } catch (error) {
      // Keep the last good copy; record why this read failed.
      await db.run('UPDATE market_sources SET error = $1 WHERE tenant_id = $2 AND id = $3', [error instanceof Error ? error.message.slice(0, 300) : String(error), tenantId, id])
    }
    const summary = (await sources()).find(source => source.id === id)
    if (summary === undefined) throw new HttpError(404, 'source_not_found')
    return summary
  }

  async function deleteSource(id: string): Promise<void> {
    await db.run('DELETE FROM market_sources WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    // Approved plugins keep working: the catalog holds its own copy of each entry.
    await db.run('UPDATE market_plugins SET source_id = NULL WHERE tenant_id = $1 AND source_id = $2', [tenantId, id])
    parsed.delete(id)
  }

  async function sourceDocument(id: string): Promise<SourceDocument> {
    syncStoreCacheVersion()
    const row = await db.get<{ url: string; document: string | null; fetched_at: number | null }>(
      'SELECT url, document, fetched_at FROM market_sources WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (row === undefined) throw new HttpError(404, 'source_not_found')
    const cached = parsed.get(id)
    if (cached !== undefined && cached.fetchedAt === row.fetched_at) return cached.doc
    if (row.document === null) throw new HttpError(409, 'source_not_fetched')
    const doc = readSourceDocument(JSON.parse(row.document), row.url)
    parsed.set(id, { fetchedAt: row.fetched_at ?? 0, doc })
    return doc
  }

  /** One page of a source's plugins, with what the organisation decided about each. */
  async function browse(id: string, query: string, offset: number, limit: number) {
    const doc = await sourceDocument(id)
    const words = query.toLowerCase().split(/\s+/).filter(word => word !== '')
    const matches = [...doc.plugins.values()].filter(plugin => words.every(word => plugin.search.includes(word)))
    const decided = new Map((await db.all<{ name: string; status: string; version: string | null }>(
      'SELECT name, status, version FROM market_plugins WHERE tenant_id = $1', [tenantId])).map(row => [row.name, row]))
    return {
      total: matches.length,
      entries: matches.slice(offset, offset + limit).map(({ search: _search, ...plugin }) => ({
        ...plugin,
        versions: plugin.versions.slice(0, 20),
        company: decided.get(plugin.name) === undefined ? null : { status: decided.get(plugin.name)?.status, version: decided.get(plugin.name)?.version },
      })),
    }
  }

  // ---------- catalog ----------

  async function plugins(): Promise<CompanyPlugin[]> {
    const rows = await db.all<PluginRow>('SELECT * FROM market_plugins WHERE tenant_id = $1 ORDER BY reviewed_at DESC', [tenantId])
    return rows.map(toPlugin)
  }

  async function plugin(name: string): Promise<CompanyPlugin | undefined> {
    const row = await db.get<PluginRow>('SELECT * FROM market_plugins WHERE tenant_id = $1 AND name = $2', [tenantId, name])
    return row === undefined ? undefined : toPlugin(row)
  }

  async function write(name: string, values: { status: 'approved' | 'blocked'; entry: PluginEntry; version: MarketVersion | null; sourceId: string | null; featured: boolean; note: string | null; actor: string }): Promise<CompanyPlugin> {
    await retryTransaction(db, async (tx) => {
      await tx.run('DELETE FROM market_plugins WHERE tenant_id = $1 AND name = $2', [tenantId, name])
      await tx.run('INSERT INTO market_plugins (tenant_id, name, status, entry, version, version_entry, source_id, featured, note, reviewed_by, reviewed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)', [
        tenantId, name, values.status, JSON.stringify(values.entry), values.version?.version ?? null, values.version === null ? null : JSON.stringify(values.version),
        values.sourceId, values.featured ? 1 : 0, values.note, values.actor, Date.now(),
      ])
      if (values.version?.source.type !== 'hosted') {
        await tx.run('DELETE FROM market_package_blobs WHERE tenant_id = $1 AND name = $2', [tenantId, name])
        await tx.run('DELETE FROM market_packages WHERE tenant_id = $1 AND name = $2', [tenantId, name])
      }
    })
    const saved = await plugin(name)
    if (saved === undefined) throw new Error('plugin vanished after saving')
    invalidateCatalogCaches()
    return saved
  }

  /**
   * Approve one version: picked from a source (`sourceId`, `name`, `version`),
   * or entered by hand for a package no index lists (`source`).
   */
  async function approve(input: Record<string, unknown>, actor: string): Promise<CompanyPlugin> {
    const name = typeof input['name'] === 'string' ? input['name'].trim() : ''
    if (!PACKAGE_NAME.test(name) || name.length > 214) throw new HttpError(400, 'invalid_plugin_name')
    const note = optionalText(input['note'], 'note', 1000)
    const previous = await plugin(name)
    const featured = typeof input['featured'] === 'boolean' ? input['featured'] : previous?.featured ?? false
    if (typeof input['sourceId'] === 'string') {
      const doc = await sourceDocument(input['sourceId'])
      const listed = doc.plugins.get(name)
      if (listed === undefined) throw new HttpError(404, 'plugin_not_in_source')
      const version = listed.versions.find(entry => entry.version === input['version'])
      if (version === undefined) throw new HttpError(404, 'version_not_in_source')
      const { search: _search, versions: _versions, name: _name, ...entry } = listed
      return write(name, { status: 'approved', entry, version, sourceId: input['sourceId'], featured, note, actor })
    }
    const version = marketVersion({ version: input['version'], publishTimestamp: Math.floor(Date.now() / 1000), source: input['source'], engines: input['engines'] ?? {} })
    if (version === undefined) throw new HttpError(400, 'invalid_plugin_version', 'an exact version and an npm or pinned Git source are required')
    const entry: PluginEntry = previous === undefined ? {} : (({ name: _n, status: _s, version: _v, sourceId: _i, featured: _f, note: _o, reviewedBy: _b, reviewedAt: _a, ...rest }) => rest)(previous)
    const title = optionalText(input['title'], 'title', 200)
    const description = optionalText(input['description'], 'description', 2000)
    const homepage = input['homepage'] === undefined || input['homepage'] === '' ? undefined : pageUrl(input['homepage'])
    if (input['homepage'] !== undefined && input['homepage'] !== '' && homepage === undefined) throw new HttpError(400, 'invalid_homepage')
    if (title !== null) entry.title = title
    if (description !== null) entry.description = description
    if (homepage !== undefined) entry.homepage = homepage
    return write(name, { status: 'approved', entry, version, sourceId: null, featured, note, actor })
  }

  async function update(name: string, input: Record<string, unknown>, actor: string): Promise<CompanyPlugin> {
    const current = await plugin(name)
    if (current === undefined) throw new HttpError(404, 'plugin_not_found')
    const { name: _n, status, version, sourceId, featured, note, reviewedBy: _b, reviewedAt: _a, ...entry } = current
    return write(name, {
      status, entry, version: version ?? null, sourceId,
      featured: typeof input['featured'] === 'boolean' ? input['featured'] : featured,
      note: input['note'] === undefined ? note : optionalText(input['note'], 'note', 1000),
      actor,
    })
  }

  async function block(input: Record<string, unknown>, actor: string): Promise<CompanyPlugin> {
    const name = typeof input['name'] === 'string' ? input['name'].trim() : ''
    if (!PACKAGE_NAME.test(name) || name.length > 214) throw new HttpError(400, 'invalid_plugin_name')
    const previous = await plugin(name)
    const entry: PluginEntry = previous === undefined ? {} : (({ name: _n, status: _s, version: _v, sourceId: _i, featured: _f, note: _o, reviewedBy: _b, reviewedAt: _a, ...rest }) => rest)(previous)
    return write(name, { status: 'blocked', entry, version: null, sourceId: previous?.sourceId ?? null, featured: false, note: optionalText(input['note'], 'note', 1000), actor })
  }

  async function remove(name: string): Promise<void> {
    const removed = await retryTransaction(db, async (tx) => {
      const count = await tx.run('DELETE FROM market_plugins WHERE tenant_id = $1 AND name = $2', [tenantId, name])
      await tx.run('DELETE FROM market_package_blobs WHERE tenant_id = $1 AND name = $2', [tenantId, name])
      await tx.run('DELETE FROM market_packages WHERE tenant_id = $1 AND name = $2', [tenantId, name])
      return count
    })
    if (removed === 0) throw new HttpError(404, 'plugin_not_found')
    invalidateCatalogCaches()
  }

  /** Inspect and store an uploaded `.tgz` plugin package, then publish it in the organisation market. */
  async function uploadPackage(
    raw: Buffer,
    input: { title?: unknown; description?: unknown; note?: unknown; featured?: unknown; expectedName?: string },
    actor: string,
  ): Promise<{
    plugin: CompanyPlugin
    package: { name: string; version: string; filename: string; sizeBytes: number; sha256: string; integrity: string; externalDependencies: string[]; replaced: boolean }
  }> {
    const maxDecompressedBytes = Math.max(128 * 1024 * 1024, config.marketPackageMaxBytes * 4)
    const parsedPkg = await parsePluginTarball(raw, maxDecompressedBytes)
    if (input.expectedName !== undefined && input.expectedName !== parsedPkg.name) {
      throw new HttpError(400, 'package_name_mismatch')
    }
    const previous = await plugin(parsedPkg.name)
    const previousEntry: PluginEntry = previous === undefined
      ? {}
      : (({ name: _n, status: _s, version: _v, sourceId: _i, featured: _f, note: _o, reviewedBy: _b, reviewedAt: _a, ...rest }) => rest)(previous)
    const entry: PluginEntry = { ...previousEntry }
    if (parsedPkg.title !== undefined) entry.title = parsedPkg.title
    if (parsedPkg.description !== undefined) entry.description = parsedPkg.description
    if (parsedPkg.icon !== undefined) entry.icon = parsedPkg.icon
    if (parsedPkg.author !== undefined) entry.author = parsedPkg.author
    if (parsedPkg.homepage !== undefined) entry.homepage = parsedPkg.homepage
    if (parsedPkg.repository !== undefined) entry.repository = parsedPkg.repository
    if (parsedPkg.keywords !== undefined) entry.keywords = parsedPkg.keywords
    const titleOverride = optionalText(input.title, 'title', 200)
    const descriptionOverride = optionalText(input.description, 'description', 2000)
    if (titleOverride !== null) entry.title = titleOverride
    if (descriptionOverride !== null) entry.description = descriptionOverride

    const note = input.note === undefined ? (previous?.note ?? null) : optionalText(input.note, 'note', 1000)
    const featured = typeof input.featured === 'boolean' ? input.featured : previous?.featured ?? false
    const now = Date.now()
    const version: MarketVersion = {
      version: parsedPkg.version,
      publishTimestamp: Math.floor(now / 1000),
      source: {
        type: 'hosted',
        sha256: parsedPkg.sha256,
        integrity: parsedPkg.integrity,
        sizeBytes: parsedPkg.sizeBytes,
        externalDependencies: parsedPkg.externalDependencies,
      },
      engines: parsedPkg.engines,
    }
    const tarballB64 = raw.toString('base64')
    const manifestJson = JSON.stringify(parsedPkg.manifest)
    const externalDepsJson = JSON.stringify(parsedPkg.externalDependencies)

    const replaced = await retryTransaction(db, async (tx) => {
      const existing = await tx.get<{ version: string }>(
        'SELECT version FROM market_packages WHERE tenant_id = $1 AND name = $2 AND version = $3',
        [tenantId, parsedPkg.name, parsedPkg.version],
      )
      await tx.run('DELETE FROM market_package_blobs WHERE tenant_id = $1 AND name = $2 AND version = $3', [tenantId, parsedPkg.name, parsedPkg.version])
      await tx.run('DELETE FROM market_packages WHERE tenant_id = $1 AND name = $2 AND version = $3', [tenantId, parsedPkg.name, parsedPkg.version])
      await tx.run(
        `INSERT INTO market_packages (tenant_id, name, version, filename, size_bytes, sha1, sha256, integrity, manifest, external_deps, uploaded_by, uploaded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          tenantId, parsedPkg.name, parsedPkg.version, parsedPkg.filename, parsedPkg.sizeBytes,
          parsedPkg.sha1, parsedPkg.sha256, parsedPkg.integrity, manifestJson, externalDepsJson, actor, now,
        ],
      )
      await tx.run(
        'INSERT INTO market_package_blobs (tenant_id, name, version, tarball_b64) VALUES ($1, $2, $3, $4)',
        [tenantId, parsedPkg.name, parsedPkg.version, tarballB64],
      )
      await tx.run('DELETE FROM market_plugins WHERE tenant_id = $1 AND name = $2', [tenantId, parsedPkg.name])
      await tx.run(
        'INSERT INTO market_plugins (tenant_id, name, status, entry, version, version_entry, source_id, featured, note, reviewed_by, reviewed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [tenantId, parsedPkg.name, 'approved', JSON.stringify(entry), version.version, JSON.stringify(version), null, featured ? 1 : 0, note, actor, now],
      )
      return existing !== undefined
    })

    const saved = await plugin(parsedPkg.name)
    if (saved === undefined) throw new Error('plugin vanished after uploading')
    invalidateCatalogCaches()
    return {
      plugin: saved,
      package: {
        name: parsedPkg.name,
        version: parsedPkg.version,
        filename: parsedPkg.filename,
        sizeBytes: parsedPkg.sizeBytes,
        sha256: parsedPkg.sha256,
        integrity: parsedPkg.integrity,
        externalDependencies: parsedPkg.externalDependencies,
        replaced,
      },
    }
  }

  // ---------- the organisation's index ----------

  function tokenBucket(at = nowFn()): number {
    return Math.floor(at / rotateMs)
  }

  function signBucket(userId: string, bucket: number): string {
    return createHmac('sha256', config.secret)
      .update('market-index-v2\n' + tenantId + '\n' + userId + '\n' + String(bucket))
      .digest('base64url')
      .slice(0, 32)
  }

  function token(userId: string, bucket = tokenBucket()): string {
    return userId + '.' + bucket.toString(36) + '.' + signBucket(userId, bucket)
  }

  /** The person behind a short-lived rotating index token, if it is genuine and within the grace window. */
  function tokenUser(value: string): string | undefined {
    const sigAt = value.lastIndexOf('.')
    if (sigAt <= 0) return undefined
    const bucketAt = value.lastIndexOf('.', sigAt - 1)
    if (bucketAt <= 0) return undefined
    const userId = value.slice(0, bucketAt)
    const bucketStr = value.slice(bucketAt + 1, sigAt)
    if (!/^[0-9a-z]+$/.test(bucketStr)) return undefined
    const bucket = Number.parseInt(bucketStr, 36)
    if (!Number.isSafeInteger(bucket) || bucket < 0 || bucket.toString(36) !== bucketStr) return undefined
    const current = tokenBucket()
    if (bucket < current - graceBuckets || bucket > current + 1) return undefined
    return safeEqual(token(userId, bucket), value) ? userId : undefined
  }

  function indexUrl(userId: string): string {
    return config.publicUrl.replace(/\/$/, '') + '/v1/market/' + token(userId) + '/index.json'
  }

  function registryUrl(userId: string): string {
    return config.publicUrl.replace(/\/$/, '') + '/v1/market/' + token(userId) + '/registry/'
  }

  async function packument(name: string, registryBaseUrl: string): Promise<
    | { status: 'ok'; document: Record<string, unknown> }
    | { status: 'blocked' }
    | { status: 'not_found' }
  > {
    if (!isValidPackageName(name)) return { status: 'not_found' }
    const listed = await plugin(name)
    if (listed?.status === 'blocked') return { status: 'blocked' }
    if (listed?.status !== 'approved' || listed.version?.source.type !== 'hosted') return { status: 'not_found' }
    const rows = await db.all<{
      version: string; filename: string; sha1: string; integrity: string; manifest: string; uploaded_at: number
    }>(
      'SELECT version, filename, sha1, integrity, manifest, uploaded_at FROM market_packages WHERE tenant_id = $1 AND name = $2 ORDER BY uploaded_at ASC',
      [tenantId, name],
    )
    if (rows.length === 0) return { status: 'not_found' }
    const sorted = [...rows].sort((a, b) => compareSemver(b.version, a.version))
    const approvedHostedVersion = rows.find(row => row.version === listed.version?.version)?.version
    const latest = approvedHostedVersion ?? sorted[0]?.version ?? ''
    const base = registryBaseUrl.endsWith('/') ? registryBaseUrl : registryBaseUrl + '/'
    const versions: Record<string, Record<string, unknown>> = {}
    const time: Record<string, string> = {}
    let modified = 0
    for (const row of rows) {
      const manifest = JSON.parse(row.manifest) as Record<string, unknown>
      versions[row.version] = {
        ...manifest,
        dist: {
          integrity: row.integrity,
          shasum: row.sha1,
          tarball: base + name + '/-/' + row.filename,
        },
      }
      time[row.version] = new Date(row.uploaded_at).toISOString()
      if (row.uploaded_at > modified) modified = row.uploaded_at
    }
    time['modified'] = new Date(modified).toISOString()
    return {
      status: 'ok',
      document: {
        name,
        'dist-tags': { latest },
        modified: time['modified'],
        time,
        versions,
      },
    }
  }

  async function tarballMeta(name: string, filename: string): Promise<
    | { status: 'ok'; version: string; sha256: string; sizeBytes: number; filename: string }
    | { status: 'blocked' }
    | { status: 'not_found' }
  > {
    if (!isValidPackageName(name)) return { status: 'not_found' }
    const listed = await plugin(name)
    if (listed?.status === 'blocked') return { status: 'blocked' }
    if (listed?.status !== 'approved' || listed.version?.source.type !== 'hosted') return { status: 'not_found' }
    const meta = await db.get<{ version: string; filename: string; sha256: string; size_bytes: number }>(
      'SELECT version, filename, sha256, size_bytes FROM market_packages WHERE tenant_id = $1 AND name = $2 AND filename = $3',
      [tenantId, name, filename],
    )
    if (meta === undefined) return { status: 'not_found' }
    return {
      status: 'ok',
      version: meta.version,
      sha256: meta.sha256,
      sizeBytes: Number(meta.size_bytes),
      filename: meta.filename,
    }
  }

  const tarballInFlight = new Map<string, Promise<Buffer | undefined>>()
  const mcpRowCache = new Map<string, { at: number; value: LibraryMcp | undefined }>()
  let mcpCacheGeneration = 0
  const MCP_CACHE_TTL_MS = 2_000
  const MAX_MCP_CACHE = 1_000

  function invalidateMcpCache(id?: string): void {
    mcpCacheGeneration += 1
    if (id === undefined) mcpRowCache.clear()
    else mcpRowCache.delete(id)
  }

  function syncStoreCacheVersion(): void {
    if (storeCacheVersion === undefined) return
    const current = storeCacheVersion()
    if (current !== syncedStoreVersion) {
      syncedStoreVersion = current
      invalidateMcpCache()
      parsed.clear()
      invalidateCatalogCaches()
    }
  }

  async function tarballBlob(name: string, version: string): Promise<Buffer | undefined> {
    const key = name + '\0' + version
    const running = tarballInFlight.get(key)
    if (running !== undefined) return running
    const task = (async (): Promise<Buffer | undefined> => {
      const blob = await db.get<{ tarball_b64: string }>(
        'SELECT tarball_b64 FROM market_package_blobs WHERE tenant_id = $1 AND name = $2 AND version = $3',
        [tenantId, name, version],
      )
      return blob === undefined ? undefined : Buffer.from(blob.tarball_b64, 'base64')
    })()
    tarballInFlight.set(key, task)
    try {
      return await task
    } finally {
      tarballInFlight.delete(key)
    }
  }

  /** A format 1 plugin index of the approved plugins, recommended ones first. */
  async function index(organization: string, hostedRegistryUrl?: string): Promise<Record<string, unknown>> {
    const approved = (await plugins()).filter(item => item.status === 'approved' && item.version !== undefined)
    approved.sort((a, b) => Number(b.featured) - Number(a.featured) || b.reviewedAt - a.reviewedAt)
    const categories: Record<string, { title: LocalizedText }> = {}
    for (const item of approved) if (item.category !== undefined) categories[item.category.id] = { title: item.category.title }
    const serializeVersion = (version: MarketVersion): MarketVersion => {
      if (version.source.type !== 'hosted') return version
      return {
        ...version,
        source: { type: 'npm', ...hostedRegistryUrl !== undefined && { registry: hostedRegistryUrl } },
      }
    }
    return {
      format: 1,
      title: { en: organization + ' plugins', zh: organization + ' 精选插件' },
      description: { en: 'Plugins reviewed and approved by ' + organization + '.', zh: organization + ' 审核通过的插件。' },
      metadata: {
        categories,
        labels: { [COMPANY_LABEL]: { title: { en: 'Recommended', zh: '公司推荐' } } },
        sortKeys: {},
      },
      plugins: approved.map(item => ({
        name: item.name,
        ...item.title !== undefined && { title: item.title },
        ...item.description !== undefined && { description: item.description },
        ...item.icon !== undefined && { icon: item.icon },
        ...item.author !== undefined && { author: item.author },
        ...item.homepage !== undefined && { homepage: item.homepage },
        ...item.repository !== undefined && { repository: item.repository },
        metadata: {
          ...item.category !== undefined && { category: item.category.id },
          keywords: item.keywords ?? [],
          labels: item.featured ? [COMPANY_LABEL] : [],
          sortKeys: {},
        },
        versions: item.version === undefined ? [] : [serializeVersion(item.version)],
      })),
    }
  }

  // ---------- skills ----------

  function toSkill(row: SkillRow, subscribers: number): LibrarySkill {
    const distribution: SkillDistribution = row.distribution === 'optional' ? 'optional' : row.distribution === 'profile' ? 'profile' : 'everyone'
    return {
      id: row.id, title: row.title, description: row.description,
      distribution,
      version: row.version, files: JSON.parse(row.files) as Record<string, string>, subscribers,
      createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  async function skills(): Promise<LibrarySkill[]> {
    const rows = await db.all<SkillRow>('SELECT * FROM market_skills WHERE tenant_id = $1 ORDER BY title', [tenantId])
    const counts = new Map((await db.all<{ skill_id: string; n: number }>(
      'SELECT skill_id, COUNT(*) AS n FROM skill_subscriptions WHERE tenant_id = $1 GROUP BY skill_id', [tenantId])).map(row => [row.skill_id, Number(row.n)]))
    return rows.map(row => toSkill(row, counts.get(row.id) ?? 0))
  }

  async function skillMetas(): Promise<SkillMeta[]> {
    const [rows, countRows] = await Promise.all([
      db.all<SkillMetaRow>(
        'SELECT id, title, description, distribution, version, files_sha256, file_names, created_by, created_at, updated_at FROM market_skills WHERE tenant_id = $1 ORDER BY title',
        [tenantId],
      ),
      db.all<{ skill_id: string; n: number }>(
        'SELECT skill_id, COUNT(*) AS n FROM skill_subscriptions WHERE tenant_id = $1 GROUP BY skill_id',
        [tenantId],
      ),
    ])
    const counts = new Map(countRows.map(row => [row.skill_id, Number(row.n)]))
    const missing = rows.filter(row => row.files_sha256 === null || row.file_names === null).map(row => row.id)
    const backfilled = new Map<string, { filesSha256: string; fileNames: string[] }>()
    if (missing.length > 0) {
      for (const id of missing) {
        const raw = await db.get<{ files: string }>('SELECT files FROM market_skills WHERE tenant_id = $1 AND id = $2', [tenantId, id])
        if (raw === undefined) continue
        const parsed = JSON.parse(raw.files) as Record<string, string>
        const fileNames = Object.keys(parsed).sort()
        const filesSha256 = sha256(canonicalJson(parsed))
        backfilled.set(id, { filesSha256, fileNames })
        await db.run(
          'UPDATE market_skills SET files_sha256 = $1, file_names = $2 WHERE tenant_id = $3 AND id = $4 AND (files_sha256 IS NULL OR file_names IS NULL)',
          [filesSha256, JSON.stringify(fileNames), tenantId, id],
        )
      }
    }
    return rows.map((row) => {
      const distribution: SkillDistribution = row.distribution === 'optional' ? 'optional' : row.distribution === 'profile' ? 'profile' : 'everyone'
      const bf = backfilled.get(row.id)
      let fileNames: string[] = []
      if (bf !== undefined) fileNames = bf.fileNames
      else if (row.file_names !== null) {
        try { fileNames = JSON.parse(row.file_names) as string[] } catch { fileNames = [] }
      }
      return {
        id: row.id,
        title: row.title,
        description: row.description,
        distribution,
        version: row.version,
        fileNames,
        filesSha256: bf?.filesSha256 ?? row.files_sha256 ?? '',
        subscribers: counts.get(row.id) ?? 0,
        createdBy: row.created_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }
    })
  }

  async function skill(id: string): Promise<LibrarySkill | undefined> {
    const [row, countRow] = await Promise.all([
      db.get<SkillRow>('SELECT * FROM market_skills WHERE tenant_id = $1 AND id = $2', [tenantId, id]),
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM skill_subscriptions WHERE tenant_id = $1 AND skill_id = $2', [tenantId, id]),
    ])
    return row === undefined ? undefined : toSkill(row, Number(countRow?.n ?? 0))
  }

  function skillValues(id: string, input: Record<string, unknown>): { title: string; distribution: SkillDistribution; files: Record<string, string>; description: string | null } {
    const title = typeof input['title'] === 'string' && input['title'].trim() !== '' && input['title'].length <= 120 ? input['title'].trim() : undefined
    if (title === undefined) throw new HttpError(400, 'invalid_title')
    const distribution = input['distribution']
    if (!(SKILL_DISTRIBUTIONS as readonly unknown[]).includes(distribution)) throw new HttpError(400, 'invalid_distribution')
    const checked = validateProfileSpec({ skills: [{ name: id, files: input['files'] }] })
    if (!checked.ok) throw new HttpError(400, 'invalid_skill', checked.path.replace('$.skills[0]', 'skill') + ' ' + checked.reason)
    return {
      title,
      distribution: distribution as SkillDistribution,
      files: checked.value.skills?.[0]?.files ?? {},
      description: optionalText(input['description'], 'description', 500),
    }
  }

  async function createSkill(id: string, input: Record<string, unknown>, actor: string): Promise<boolean> {
    const values = skillValues(id, input)
    const now = Date.now()
    const filesSha256 = sha256(canonicalJson(values.files))
    const fileNames = JSON.stringify(Object.keys(values.files).sort())
    const inserted = await db.run('INSERT INTO market_skills (tenant_id, id, title, description, distribution, files, files_sha256, file_names, version, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $10) ON CONFLICT (tenant_id, id) DO NOTHING',
      [tenantId, id, values.title, values.description, values.distribution, JSON.stringify(values.files), filesSha256, fileNames, actor, now])
    if (inserted > 0) invalidateCatalogCaches()
    return inserted > 0
  }

  async function saveSkillInTx(
    tx: Db,
    id: string,
    values: { title: string; distribution: SkillDistribution; files: Record<string, string>; description: string | null },
    actor: string,
    now: number,
  ): Promise<{ created: boolean; filesChanged: boolean }> {
    const serialised = JSON.stringify(values.files)
    const filesSha256 = sha256(canonicalJson(values.files))
    const fileNames = JSON.stringify(Object.keys(values.files).sort())
    const current = await tx.get<SkillRow>('SELECT * FROM market_skills WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    const changed = current === undefined || current.files !== serialised
    if (current === undefined) {
      await tx.run('INSERT INTO market_skills (tenant_id, id, title, description, distribution, files, files_sha256, file_names, version, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $10)',
        [tenantId, id, values.title, values.description, values.distribution, serialised, filesSha256, fileNames, actor, now])
    } else {
      await tx.run('UPDATE market_skills SET title = $1, description = $2, distribution = $3, files = $4, files_sha256 = $5, file_names = $6, version = $7, updated_at = $8 WHERE tenant_id = $9 AND id = $10',
        [values.title, values.description, values.distribution, serialised, filesSha256, fileNames, current.version + (changed ? 1 : 0), now, tenantId, id])
      if (!(current.distribution === 'optional' && values.distribution === 'optional')) {
        await tx.run('DELETE FROM skill_subscriptions WHERE tenant_id = $1 AND skill_id = $2', [tenantId, id])
      }
    }
    return { created: current === undefined, filesChanged: changed }
  }

  async function saveSkill(id: string, input: Record<string, unknown>, actor: string): Promise<{ skill: LibrarySkill; created: boolean; filesChanged: boolean }> {
    const values = skillValues(id, input)
    const now = Date.now()
    const { created, filesChanged } = await retryTransaction(db, tx => saveSkillInTx(tx, id, values, actor, now))
    invalidateCatalogCaches()
    const saved = await skill(id)
    if (saved === undefined) throw new Error('skill vanished after saving')
    return { skill: saved, created, filesChanged }
  }

  function validateSkillBatch(input: Record<string, unknown>): {
    defaultDistribution?: SkillDistribution
    onConflict: SkillConflictPolicy
    items: ValidatedBatchSkillItem[]
  } {
    const rawSkills = input['skills']
    if (!Array.isArray(rawSkills) || rawSkills.length === 0 || rawSkills.length > MAX_BATCH_SKILLS) {
      throw new HttpError(400, 'invalid_skill_batch', 'skills must be a non-empty array of at most ' + String(MAX_BATCH_SKILLS) + ' items')
    }
    const rawConflict = input['onConflict']
    const onConflict: SkillConflictPolicy = rawConflict === undefined
      ? 'skip'
      : (SKILL_CONFLICT_POLICIES as readonly unknown[]).includes(rawConflict)
        ? rawConflict as SkillConflictPolicy
        : (() => { throw new HttpError(400, 'invalid_conflict_policy', 'onConflict must be skip or overwrite') })()
    let defaultDistribution: SkillDistribution | undefined
    if (input['distribution'] !== undefined) {
      if (!(SKILL_DISTRIBUTIONS as readonly unknown[]).includes(input['distribution'])) {
        throw new HttpError(400, 'invalid_distribution')
      }
      defaultDistribution = input['distribution'] as SkillDistribution
    }
    const seenIds = new Set<string>()
    const items: ValidatedBatchSkillItem[] = []
    for (let index = 0; index < rawSkills.length; index += 1) {
      const rawItem = rawSkills[index]
      if (rawItem === null || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        throw new HttpError(400, 'invalid_skill_batch', 'skills[' + String(index) + '] must be an object')
      }
      const entry = rawItem as Record<string, unknown>
      const id = typeof entry['id'] === 'string' ? entry['id'].trim() : ''
      if (id === '') {
        throw new HttpError(400, 'invalid_skill', 'skills[' + String(index) + '].id must be a non-empty string')
      }
      if (seenIds.has(id)) {
        throw new HttpError(400, 'duplicate_skill_id', 'duplicate skill id: ' + id)
      }
      seenIds.add(id)
      const rawOverwrite = entry['overwrite']
      if (rawOverwrite !== undefined && typeof rawOverwrite !== 'boolean') {
        throw new HttpError(400, 'invalid_conflict_policy', 'skills[' + String(index) + '].overwrite must be a boolean')
      }
      const overwrite = rawOverwrite === undefined ? onConflict === 'overwrite' : rawOverwrite
      const distribution = entry['distribution'] ?? defaultDistribution
      try {
        const values = skillValues(id, {
          title: entry['title'],
          description: entry['description'],
          distribution,
          files: entry['files'],
        })
        items.push({ id, ...values, overwrite })
      } catch (error) {
        if (error instanceof HttpError) {
          throw new HttpError(error.status, error.code, 'skills[' + String(index) + '] (' + id + '): ' + error.message, error.detail)
        }
        throw error
      }
    }
    return {
      ...defaultDistribution !== undefined && { defaultDistribution },
      onConflict,
      items,
    }
  }

  async function importSkillBatchInTx(tx: Db, items: readonly ValidatedBatchSkillItem[], actor: string): Promise<BatchSkillImportResult> {
    const now = Date.now()
    const created: string[] = []
    const updated: string[] = []
    const skipped: string[] = []
    for (const item of items) {
      const existing = await tx.get<{ id: string }>('SELECT id FROM market_skills WHERE tenant_id = $1 AND id = $2', [tenantId, item.id])
      if (existing !== undefined && !item.overwrite) {
        skipped.push(item.id)
        continue
      }
      const saved = await saveSkillInTx(tx, item.id, {
        title: item.title,
        description: item.description,
        distribution: item.distribution,
        files: item.files,
      }, actor, now)
      if (saved.created) created.push(item.id)
      else updated.push(item.id)
    }
    if (created.length > 0 || updated.length > 0) {
      tx.onCommit?.(() => { invalidateCatalogCaches() })
    }
    return { created, updated, skipped }
  }

  async function deleteSkill(id: string): Promise<void> {
    const removed = await db.run('DELETE FROM market_skills WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (removed === 0) throw new HttpError(404, 'skill_not_found')
    await db.run('DELETE FROM skill_subscriptions WHERE tenant_id = $1 AND skill_id = $2', [tenantId, id])
    invalidateCatalogCaches()
  }

  async function subscribed(userId: string): Promise<Set<string>> {
    return new Set((await db.all<{ skill_id: string }>('SELECT skill_id FROM skill_subscriptions WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])).map(row => row.skill_id))
  }

  /** What the client's skill list shows one person, including profile-bound skills they actually receive. */
  async function skillsForClient(userId: string, profileSkills?: Map<string, string[]>) {
    const [mine, metas] = await Promise.all([subscribed(userId), skillMetas()])
    return metas
      .filter(item => item.distribution !== 'profile' || (profileSkills?.has(item.id) ?? false))
      .map(item => {
        const sourceProfiles = profileSkills?.get(item.id)
        const enforcedByProfile = sourceProfiles !== undefined && sourceProfiles.length > 0
        return {
          id: item.id, title: item.title, ...item.description !== null && { description: item.description },
          distribution: item.distribution === 'optional'
            ? (enforcedByProfile ? 'profile' as const : 'optional' as const)
            : item.distribution === 'profile'
              ? 'profile' as const
              : 'everyone' as const,
          ...enforcedByProfile && { sourceProfiles },
          version: item.version, updatedAt: new Date(item.updatedAt).toISOString(),
          installed: item.distribution === 'everyone' || item.distribution === 'profile' || enforcedByProfile || mine.has(item.id),
        }
      })
  }

  interface SubmissionRow {
    id: string; user_id: string; skill_id: string; title: string; description: string | null
    files: string; note: string | null; status: string; review_note: string | null
    reviewed_by: string | null; created_at: number; reviewed_at: number | null
  }

  function toSubmission(row: SubmissionRow): SkillSubmissionRecord {
    const status: SkillSubmissionStatus = row.status === 'approved' || row.status === 'rejected' ? row.status : 'pending'
    return {
      id: row.id,
      userId: row.user_id,
      skillId: row.skill_id,
      title: row.title,
      description: row.description,
      files: JSON.parse(row.files) as Record<string, string>,
      note: row.note,
      status,
      reviewNote: row.review_note,
      reviewedBy: row.reviewed_by,
      createdAt: Number(row.created_at),
      reviewedAt: row.reviewed_at === null ? null : Number(row.reviewed_at),
    }
  }

  const MAX_PENDING_SUBMISSIONS_PER_USER = 10
  const MAX_PENDING_SUBMISSIONS_PER_TENANT = 100

  const inflightSkillTokens = new Map<string, Promise<{ token: string; tokenHash: string; createdAt: number }>>()

  async function ensureSkillDeviceToken(deviceId: string, userId: string): Promise<{ token: string; tokenHash: string; createdAt: number }> {
    const inflightKey = deviceId + '\0' + userId
    const pending = inflightSkillTokens.get(inflightKey)
    if (pending !== undefined) return pending
    const task = (async () => {
      const existing = await db.get<{ token_sealed: string; token_hash: string; created_at: number; user_id: string; expires_at: number | null }>(
        'SELECT token_sealed, token_hash, created_at, user_id, expires_at FROM skill_device_tokens WHERE tenant_id = $1 AND device_id = $2',
        [tenantId, deviceId],
      )
      const now = Date.now()
      if (existing !== undefined && existing.user_id === userId && existing.expires_at !== null && Number(existing.expires_at) - now > SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS) {
        return { token: sealer.open(existing.token_sealed), tokenHash: existing.token_hash, createdAt: Number(existing.created_at) }
      }
      const token = SKILL_TOKEN_PREFIX + randomToken(32)
      const tokenHash = sha256(token)
      await db.run(
        `INSERT INTO skill_device_tokens (tenant_id, device_id, user_id, token_hash, token_sealed, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id, device_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           token_hash = EXCLUDED.token_hash,
           token_sealed = EXCLUDED.token_sealed,
           created_at = EXCLUDED.created_at,
           expires_at = EXCLUDED.expires_at`,
        [tenantId, deviceId, userId, tokenHash, sealer.seal(token), now, now + SKILL_DEVICE_TOKEN_TTL_MS],
      )
      const winner = await db.get<{ token_sealed: string; token_hash: string; created_at: number }>(
        'SELECT token_sealed, token_hash, created_at FROM skill_device_tokens WHERE tenant_id = $1 AND device_id = $2',
        [tenantId, deviceId],
      )
      if (winner === undefined) return { token, tokenHash, createdAt: now }
      return { token: sealer.open(winner.token_sealed), tokenHash: winner.token_hash, createdAt: Number(winner.created_at) }
    })()
    inflightSkillTokens.set(inflightKey, task)
    try {
      return await task
    } finally {
      inflightSkillTokens.delete(inflightKey)
    }
  }

  async function authenticateSkillToken(rawToken: string | undefined): Promise<{ deviceId: string; userId: string } | undefined> {
    if (rawToken === undefined || !rawToken.startsWith(SKILL_TOKEN_PREFIX)) return undefined
    const row = await db.get<{ device_id: string; user_id: string; expires_at: number | null; device_status: string | null; user_status: string | null }>(
      `SELECT t.device_id, t.user_id, t.expires_at, d.status AS device_status, u.status AS user_status
       FROM skill_device_tokens t
       LEFT JOIN devices d ON d.tenant_id = t.tenant_id AND d.id = t.device_id
       LEFT JOIN users u ON u.tenant_id = t.tenant_id AND u.id = t.user_id
       WHERE t.tenant_id = $1 AND t.token_hash = $2`,
      [tenantId, sha256(rawToken)],
    )
    if (row === undefined || row.device_status !== 'active' || row.user_status !== 'active') return undefined
    if (row.expires_at !== null && Number(row.expires_at) < Date.now()) return undefined
    return { deviceId: row.device_id, userId: row.user_id }
  }

  async function revokeSkillDeviceToken(deviceId: string): Promise<void> {
    await db.run('DELETE FROM skill_device_tokens WHERE tenant_id = $1 AND device_id = $2', [tenantId, deviceId])
  }

  async function revokeUserSkillTokens(userId: string): Promise<void> {
    await db.run('DELETE FROM skill_device_tokens WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
  }

  async function revokeOtherUserSkillTokens(userId: string, keepDeviceId: string): Promise<void> {
    await db.run('DELETE FROM skill_device_tokens WHERE tenant_id = $1 AND user_id = $2 AND device_id <> $3', [tenantId, userId, keepDeviceId])
  }

  async function submitSkill(userId: string, input: Record<string, unknown>): Promise<SkillSubmissionRecord> {
    const rawId = typeof input['skillId'] === 'string' ? input['skillId'].trim() : ''
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(rawId)) {
      throw new HttpError(400, 'invalid_skill', 'skillId must be lowercase letters, digits, ., _ or -')
    }
    const values = skillValues(rawId, { ...input, distribution: 'optional' })
    if (Object.keys(values.files).length > MAX_SKILL_FILES) {
      throw new HttpError(400, 'invalid_skill', `skill must contain at most ${String(MAX_SKILL_FILES)} files`)
    }
    for (const [filePath, fileContent] of Object.entries(values.files)) {
      if (Buffer.byteLength(fileContent, 'utf8') > MAX_SKILL_FILE_BYTES) {
        throw new HttpError(400, 'invalid_skill', `skill file ${filePath} exceeds ${String(MAX_SKILL_FILE_BYTES)} bytes`)
      }
    }
    const secretFindings = detectSecretFindings(values.files)
    if (secretFindings.length > 0) {
      const flagged = secretFindings.slice(0, 5).map(item => `${item.path} (${item.reason})`).join(', ')
      throw new HttpError(400, 'sensitive_skill_file', `Skill submission rejected due to sensitive files or hardcoded credentials: ${flagged}`, {
        findings: secretFindings,
      })
    }
    const note = optionalText(input['note'], 'note', 500)
    const id = newId('sub')
    const now = Date.now()
    await retryTransaction(db, async (tx) => {
      const userCount = Number((await tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM skill_submissions WHERE tenant_id = $1 AND user_id = $2 AND status = 'pending'", [tenantId, userId]))?.n ?? 0)
      if (userCount >= MAX_PENDING_SUBMISSIONS_PER_USER) {
        throw new HttpError(429, 'too_many_pending_submissions', 'Too many pending skill submissions for this account.')
      }
      const tenantCount = Number((await tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM skill_submissions WHERE tenant_id = $1 AND status = 'pending'", [tenantId]))?.n ?? 0)
      if (tenantCount >= MAX_PENDING_SUBMISSIONS_PER_TENANT) {
        throw new HttpError(429, 'too_many_pending_submissions', 'Too many pending skill submissions waiting for review.')
      }
      await tx.run(
        'INSERT INTO skill_submissions (id, tenant_id, user_id, skill_id, title, description, files, note, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [id, tenantId, userId, rawId, values.title, values.description, JSON.stringify(values.files), note, 'pending', now],
      )
    })
    const saved = await skillSubmission(id)
    if (saved === undefined) throw new Error('skill submission vanished after insert')
    return saved
  }

  async function skillSubmission(id: string): Promise<SkillSubmissionRecord | undefined> {
    const row = await db.get<SubmissionRow>('SELECT * FROM skill_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    return row === undefined ? undefined : toSubmission(row)
  }

  async function mySkillSubmissions(userId: string): Promise<SkillSubmissionRecord[]> {
    const rows = await db.all<SubmissionRow>(
      'SELECT * FROM skill_submissions WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 50',
      [tenantId, userId],
    )
    return rows.map(toSubmission)
  }

  function toSubmissionSummary(row: SubmissionRow): SkillSubmissionSummary {
    const status: SkillSubmissionStatus = row.status === 'approved' || row.status === 'rejected' ? row.status : 'pending'
    let fileNames: string[] = []
    try {
      const parsed = JSON.parse(row.files) as Record<string, unknown>
      fileNames = Object.keys(parsed).sort((a, b) => a.localeCompare(b))
    } catch {
      fileNames = []
    }
    const scriptCount = fileNames.filter(name => isScriptPath(name)).length
    return {
      id: row.id,
      userId: row.user_id,
      skillId: row.skill_id,
      title: row.title,
      description: row.description,
      fileCount: fileNames.length,
      scriptCount,
      fileNames,
      note: row.note,
      status,
      reviewNote: row.review_note,
      reviewedBy: row.reviewed_by,
      createdAt: Number(row.created_at),
      reviewedAt: row.reviewed_at === null ? null : Number(row.reviewed_at),
    }
  }

  async function listSkillSubmissions(status?: SkillSubmissionStatus): Promise<SkillSubmissionRecord[]> {
    const rows = status === undefined
      ? await db.all<SubmissionRow>('SELECT * FROM skill_submissions WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 200', [tenantId])
      : await db.all<SubmissionRow>('SELECT * FROM skill_submissions WHERE tenant_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT 200', [tenantId, status])
    return rows.map(toSubmission)
  }

  async function listSkillSubmissionSummaries(status?: SkillSubmissionStatus): Promise<SkillSubmissionSummary[]> {
    const rows = status === undefined
      ? await db.all<SubmissionRow>('SELECT * FROM skill_submissions WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 200', [tenantId])
      : await db.all<SubmissionRow>('SELECT * FROM skill_submissions WHERE tenant_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT 200', [tenantId, status])
    return rows.map(toSubmissionSummary)
  }

  async function approveSkillSubmission(
    id: string,
    actor: string,
    options: { distribution?: SkillDistribution; reviewNote?: string | null; title?: string; description?: string | null; overwrite?: boolean } = {},
  ): Promise<{ submission: SkillSubmissionRecord; skill: LibrarySkill }> {
    const current = await skillSubmission(id)
    if (current === undefined) throw new HttpError(404, 'submission_not_found')
    if (current.status !== 'pending') throw new HttpError(409, 'submission_already_reviewed')
    const distribution: SkillDistribution = options.distribution !== undefined && (SKILL_DISTRIBUTIONS as readonly string[]).includes(options.distribution)
      ? options.distribution
      : 'optional'
    const title = options.title !== undefined && options.title.trim() !== '' ? options.title.trim() : current.title
    const description = options.description !== undefined ? options.description : current.description
    const reviewNote = optionalText(options.reviewNote, 'reviewNote', 500)
    const values = skillValues(current.skillId, { title, description, distribution, files: current.files })
    const serialised = JSON.stringify(values.files)
    const filesSha256 = sha256(canonicalJson(values.files))
    const fileNames = JSON.stringify(Object.keys(values.files).sort())
    const now = Date.now()
    await retryTransaction(db, async (tx) => {
      const updated = await tx.run(
        "UPDATE skill_submissions SET status = 'approved', review_note = $1, reviewed_by = $2, reviewed_at = $3 WHERE tenant_id = $4 AND id = $5 AND status = 'pending'",
        [reviewNote, actor, now, tenantId, id],
      )
      if (updated === 0) throw new HttpError(409, 'submission_already_reviewed')
      const existing = await tx.get<SkillRow>('SELECT * FROM market_skills WHERE tenant_id = $1 AND id = $2', [tenantId, current.skillId])
      if (existing !== undefined && options.overwrite !== true) {
        throw new HttpError(409, 'skill_already_exists', 'A skill with this ID already exists; confirm overwrite to replace it.')
      }
      if (existing === undefined) {
        await tx.run('INSERT INTO market_skills (tenant_id, id, title, description, distribution, files, files_sha256, file_names, version, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $10)',
          [tenantId, current.skillId, values.title, values.description, values.distribution, serialised, filesSha256, fileNames, actor, now])
      } else {
        const changed = existing.files !== serialised
        await tx.run('UPDATE market_skills SET title = $1, description = $2, distribution = $3, files = $4, files_sha256 = $5, file_names = $6, version = $7, updated_at = $8 WHERE tenant_id = $9 AND id = $10',
          [values.title, values.description, values.distribution, serialised, filesSha256, fileNames, existing.version + (changed ? 1 : 0), now, tenantId, current.skillId])
        if (!(existing.distribution === 'optional' && values.distribution === 'optional')) {
          await tx.run('DELETE FROM skill_subscriptions WHERE tenant_id = $1 AND skill_id = $2', [tenantId, current.skillId])
        }
      }
    })
    invalidateCatalogCaches()
    const [next, published] = await Promise.all([skillSubmission(id), skill(current.skillId)])
    if (next === undefined || published === undefined) throw new Error('skill submission vanished after approve')
    return { submission: next, skill: published }
  }

  async function rejectSkillSubmission(id: string, actor: string, reviewNoteInput?: unknown): Promise<SkillSubmissionRecord> {
    const current = await skillSubmission(id)
    if (current === undefined) throw new HttpError(404, 'submission_not_found')
    if (current.status !== 'pending') throw new HttpError(409, 'submission_already_reviewed')
    const reviewNote = optionalText(reviewNoteInput, 'reviewNote', 500)
    const now = Date.now()
    const updated = await db.run(
      "UPDATE skill_submissions SET status = 'rejected', review_note = $1, reviewed_by = $2, reviewed_at = $3 WHERE tenant_id = $4 AND id = $5 AND status = 'pending'",
      [reviewNote, actor, now, tenantId, id],
    )
    if (updated === 0) throw new HttpError(409, 'submission_already_reviewed')
    const next = await skillSubmission(id)
    if (next === undefined) throw new Error('skill submission vanished after reject')
    return next
  }

  async function withdrawSkillSubmission(id: string, userId: string): Promise<SkillSubmissionRecord> {
    const current = await skillSubmission(id)
    if (current === undefined) throw new HttpError(404, 'submission_not_found')
    if (current.userId !== userId) throw new HttpError(403, 'forbidden', 'Only the submitter can withdraw this submission.')
    if (current.status !== 'pending') throw new HttpError(409, 'submission_already_reviewed')
    const deleted = await db.run(
      "DELETE FROM skill_submissions WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'pending'",
      [tenantId, id, userId],
    )
    if (deleted === 0) throw new HttpError(409, 'submission_already_reviewed')
    return current
  }

  /** Whether the call changed anything. */
  async function subscribe(userId: string, id: string, on: boolean): Promise<boolean> {
    const target = await db.get<{ distribution: string }>('SELECT distribution FROM market_skills WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (target === undefined) throw new HttpError(404, 'skill_not_found')
    if (target.distribution !== 'optional') throw new HttpError(409, 'skill_not_optional')
    const has = (await subscribed(userId)).has(id)
    if (has === on) return false
    if (on) await db.run('INSERT INTO skill_subscriptions (tenant_id, user_id, skill_id, created_at) VALUES ($1, $2, $3, $4)', [tenantId, userId, id, Date.now()])
    else await db.run('DELETE FROM skill_subscriptions WHERE tenant_id = $1 AND user_id = $2 AND skill_id = $3', [tenantId, userId, id])
    return true
  }

  async function subscribers(id: string): Promise<string[]> {
    return (await db.all<{ user_id: string }>('SELECT user_id FROM skill_subscriptions WHERE tenant_id = $1 AND skill_id = $2 ORDER BY created_at', [tenantId, id])).map(row => row.user_id)
  }

  // ---------- mcp ----------

  function toMcp(row: McpRow, count: number): LibraryMcp {
    const distribution: McpDistribution = row.distribution === 'optional' ? 'optional' : row.distribution === 'profile' ? 'profile' : 'everyone'
    return {
      id: row.id, title: row.title, description: row.description,
      distribution,
      version: row.version, config: JSON.parse(openMcpConfig(row.config)) as ManagedMcpServer, proxy: Number(row.proxy) === 1,
      identityHeaders: parseStoredIdentityHeaders(row.identity_headers),
      subscribers: count, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  async function mcps(): Promise<LibraryMcp[]> {
    const rows = await db.all<McpRow>('SELECT * FROM market_mcps WHERE tenant_id = $1 ORDER BY title', [tenantId])
    const counts = new Map((await db.all<{ mcp_id: string; n: number }>(
      'SELECT mcp_id, COUNT(*) AS n FROM mcp_subscriptions WHERE tenant_id = $1 GROUP BY mcp_id', [tenantId])).map(row => [row.mcp_id, Number(row.n)]))
    return rows.map(row => toMcp(row, counts.get(row.id) ?? 0))
  }

  async function mcp(id: string): Promise<LibraryMcp | undefined> {
    const [row, countRow] = await Promise.all([
      db.get<McpRow>('SELECT * FROM market_mcps WHERE tenant_id = $1 AND id = $2', [tenantId, id]),
      db.get<{ n: number }>('SELECT COUNT(*) AS n FROM mcp_subscriptions WHERE tenant_id = $1 AND mcp_id = $2', [tenantId, id]),
    ])
    return row === undefined ? undefined : toMcp(row, Number(countRow?.n ?? 0))
  }

  async function mcpForProxy(id: string): Promise<LibraryMcp | undefined> {
    const now = Date.now()
    syncStoreCacheVersion()
    const cached = mcpRowCache.get(id)
    if (cached !== undefined && now - cached.at < MCP_CACHE_TTL_MS) return cached.value
    const gen = mcpCacheGeneration
    const ver = storeCacheVersion?.()
    const row = await db.get<McpRow>('SELECT * FROM market_mcps WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    const value = row === undefined ? undefined : toMcp(row, 0)
    if (mcpCacheGeneration === gen && storeCacheVersion?.() === ver) {
      if (mcpRowCache.size >= MAX_MCP_CACHE && !mcpRowCache.has(id)) {
        const oldest = mcpRowCache.keys().next().value
        if (oldest !== undefined) mcpRowCache.delete(oldest)
      }
      mcpRowCache.set(id, { at: now, value })
    }
    return value
  }

  async function saveMcp(
    id: string,
    input: Record<string, unknown>,
    actor: string,
    options?: { createOnly?: boolean },
  ): Promise<{ mcp: LibraryMcp; created: boolean; configChanged: boolean }> {
    const title = typeof input['title'] === 'string' && input['title'].trim() !== '' && input['title'].length <= 120 ? input['title'].trim() : undefined
    if (title === undefined) throw new HttpError(400, 'invalid_title')
    const distribution = input['distribution']
    if (!(MCP_DISTRIBUTIONS as readonly unknown[]).includes(distribution)) throw new HttpError(400, 'invalid_distribution')
    const rawConfig = input['config'] !== null && typeof input['config'] === 'object' && !Array.isArray(input['config'])
      ? input['config'] as Record<string, unknown>
      : {}
    const checked = validateProfileSpec({ mcp: [{ ...rawConfig, name: id }] })
    if (!checked.ok) throw new HttpError(400, 'invalid_mcp', checked.path.replace('$.mcp[0]', 'mcp') + ' ' + checked.reason)
    const serverConfig = checked.value.mcp?.[0]
    if (serverConfig === undefined) throw new HttpError(400, 'invalid_mcp')
    const description = optionalText(input['description'], 'description', 500)
    const now = Date.now()
    const serialised = JSON.stringify(serverConfig)
    const storedConfig = sealMcpConfig(serialised)
    const createOnly = options?.createOnly === true
    const { created, configChanged } = await retryTransaction(db, async (tx) => {
      const current = await tx.get<McpRow>('SELECT * FROM market_mcps WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (createOnly && current !== undefined) {
        throw new HttpError(409, 'mcp_already_exists')
      }
      const proxy = typeof input['proxy'] === 'boolean'
        ? input['proxy']
        : serverConfig.transport === 'stdio'
          ? false
          : current !== undefined
            ? Number(current.proxy) === 1
            : false
      if (serverConfig.transport === 'streamable-http' && typeof serverConfig.url === 'string') {
        const parsedMcpUrl = new URL(serverConfig.url)
        if (parsedMcpUrl.username !== '' || parsedMcpUrl.password !== '') {
          throw new HttpError(400, 'invalid_mcp', 'mcp.url must not embed credentials')
        }
      }
      if (proxy) {
        if (serverConfig.transport !== 'streamable-http') {
          throw new HttpError(400, 'mcp_proxy_requires_http', 'Gateway proxy is only supported for streamable-http MCP servers')
        }
        if (config.gateway.kind !== 'direct') {
          throw new HttpError(400, 'mcp_proxy_requires_direct_gateway', 'Gateway proxy requires the built-in gateway (DSMATRIX_GATEWAY=direct)')
        }
      }
      const existingIdentityHeaders = current === undefined ? [] : parseStoredIdentityHeaders(current.identity_headers)
      const nextIdentityHeaders = input['identityHeaders'] !== undefined
        ? validateIdentityHeaders(input['identityHeaders'])
        : (proxy ? existingIdentityHeaders : [])
      if (!proxy && input['identityHeaders'] !== undefined && nextIdentityHeaders.length > 0) {
        throw new HttpError(400, 'mcp_identity_headers_require_proxy', 'Identity header forwarding is only supported when gateway proxy is enabled')
      }
      const storedIdentityHeaders = JSON.stringify(proxy ? nextIdentityHeaders : [])
      const cfgChanged = current === undefined || openMcpConfig(current.config) !== serialised
      const proxyChanged = current === undefined || (Number(current.proxy) === 1) !== proxy
      const identityHeadersChanged = current === undefined || JSON.stringify(existingIdentityHeaders) !== storedIdentityHeaders
      if (current === undefined) {
        if (createOnly) {
          const inserted = await tx.run(
            'INSERT INTO market_mcps (tenant_id, id, title, description, distribution, config, proxy, identity_headers, version, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $10) ON CONFLICT (tenant_id, id) DO NOTHING',
            [tenantId, id, title, description, distribution as string, storedConfig, proxy ? 1 : 0, storedIdentityHeaders, actor, now],
          )
          if (inserted === 0) throw new HttpError(409, 'mcp_already_exists')
        } else {
          await tx.run(
            'INSERT INTO market_mcps (tenant_id, id, title, description, distribution, config, proxy, identity_headers, version, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $10)',
            [tenantId, id, title, description, distribution as string, storedConfig, proxy ? 1 : 0, storedIdentityHeaders, actor, now],
          )
        }
      } else {
        await tx.run('UPDATE market_mcps SET title = $1, description = $2, distribution = $3, config = $4, proxy = $5, identity_headers = $6, version = $7, updated_at = $8 WHERE tenant_id = $9 AND id = $10',
          [title, description, distribution as string, storedConfig, proxy ? 1 : 0, storedIdentityHeaders, current.version + (cfgChanged || proxyChanged || identityHeadersChanged ? 1 : 0), now, tenantId, id])
        if (!(current.distribution === 'optional' && distribution === 'optional')) {
          await tx.run('DELETE FROM mcp_subscriptions WHERE tenant_id = $1 AND mcp_id = $2', [tenantId, id])
        }
      }
      return { created: current === undefined, configChanged: cfgChanged }
    })
    invalidateMcpCache(id)
    invalidateCatalogCaches()
    const saved = await mcp(id)
    if (saved === undefined) throw new Error('mcp vanished after saving')
    return { mcp: saved, created, configChanged }
  }

  async function deleteMcp(id: string): Promise<void> {
    const removed = await db.run('DELETE FROM market_mcps WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    invalidateMcpCache(id)
    invalidateCatalogCaches()
    if (removed === 0) throw new HttpError(404, 'mcp_not_found')
    await db.run('DELETE FROM mcp_subscriptions WHERE tenant_id = $1 AND mcp_id = $2', [tenantId, id])
    await db.run("DELETE FROM quotas WHERE tenant_id = $1 AND target_type = 'mcp' AND target_id = $2", [tenantId, id])
  }

  async function subscribedMcps(userId: string): Promise<Set<string>> {
    return new Set((await db.all<{ mcp_id: string }>('SELECT mcp_id FROM mcp_subscriptions WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])).map(row => row.mcp_id))
  }

  async function isSubscribedMcp(userId: string, mcpId: string): Promise<boolean> {
    const row = await db.get<{ ok: number }>('SELECT 1 AS ok FROM mcp_subscriptions WHERE tenant_id = $1 AND user_id = $2 AND mcp_id = $3', [tenantId, userId, mcpId])
    return row !== undefined
  }

  async function mcpsForClient(userId: string, profileMcps?: Map<string, string[]>) {
    const mine = await subscribedMcps(userId)
    return (await mcps())
      .filter(item => item.config.enabled !== false)
      .filter(item => item.distribution !== 'profile' || (profileMcps?.has(item.id) ?? false))
      .map(item => {
        const sourceProfiles = profileMcps?.get(item.id)
        const enforcedByProfile = sourceProfiles !== undefined && sourceProfiles.length > 0
        return {
          id: item.id, title: item.title, ...item.description !== null && { description: item.description },
          transport: item.config.transport,
          distribution: item.distribution === 'optional'
            ? (enforcedByProfile ? 'profile' as const : 'optional' as const)
            : item.distribution === 'profile'
              ? 'profile' as const
              : 'everyone' as const,
          ...enforcedByProfile && { sourceProfiles },
          version: item.version,
          updatedAt: new Date(item.updatedAt).toISOString(),
          installed: item.distribution === 'everyone' || item.distribution === 'profile' || enforcedByProfile || mine.has(item.id),
        }
      })
  }

  async function subscribeMcp(userId: string, id: string, on: boolean): Promise<boolean> {
    const target = await db.get<{ distribution: string; config: string }>('SELECT distribution, config FROM market_mcps WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (target === undefined) throw new HttpError(404, 'mcp_not_found')
    if (target.distribution !== 'optional') throw new HttpError(409, 'mcp_not_optional')
    const cfg = JSON.parse(openMcpConfig(target.config)) as ManagedMcpServer
    if (on && cfg.enabled === false) throw new HttpError(409, 'mcp_disabled')
    const has = (await subscribedMcps(userId)).has(id)
    if (has === on) return false
    if (on) await db.run('INSERT INTO mcp_subscriptions (tenant_id, user_id, mcp_id, created_at) VALUES ($1, $2, $3, $4)', [tenantId, userId, id, Date.now()])
    else await db.run('DELETE FROM mcp_subscriptions WHERE tenant_id = $1 AND user_id = $2 AND mcp_id = $3', [tenantId, userId, id])
    return true
  }

  async function mcpSubscribers(id: string): Promise<string[]> {
    return (await db.all<{ user_id: string }>('SELECT user_id FROM mcp_subscriptions WHERE tenant_id = $1 AND mcp_id = $2 ORDER BY created_at', [tenantId, id])).map(row => row.user_id)
  }

  type LibrarySnapshot = { all: CompanyPlugin[]; allSkills: LibrarySkill[]; mcpLibrary: LibraryMcp[]; hostedVersions: Map<string, Set<string>> }
  type PluginCatalogSnapshot = { all: CompanyPlugin[]; hostedVersions: Map<string, Set<string>> }
  let libraryCache: { key: string; snapshot: Promise<LibrarySnapshot> } | undefined
  let pluginCatalogCache: { key: string; snapshot: Promise<PluginCatalogSnapshot> } | undefined

  function invalidateCatalogCaches(): void {
    libraryCache = undefined
    pluginCatalogCache = undefined
  }

  async function hostedPackageVersions(): Promise<Map<string, Set<string>>> {
    const rows = await db.all<{ name: string; version: string }>(
      'SELECT name, version FROM market_packages WHERE tenant_id = $1',
      [tenantId],
    )
    const map = new Map<string, Set<string>>()
    for (const row of rows) {
      let set = map.get(row.name)
      if (set === undefined) {
        set = new Set<string>()
        map.set(row.name, set)
      }
      set.add(row.version)
    }
    return map
  }

  async function hostedVersions(): Promise<Record<string, string[]>> {
    const map = await hostedPackageVersions()
    const out: Record<string, string[]> = {}
    for (const [name, versions] of map) {
      out[name] = [...versions].sort((a, b) => compareSemver(b, a))
    }
    return out
  }

  async function pluginCatalog(cacheKey?: string): Promise<PluginCatalogSnapshot> {
    syncStoreCacheVersion()
    if (cacheKey !== undefined && pluginCatalogCache?.key === cacheKey) return pluginCatalogCache.snapshot
    const snapshot = Promise.all([plugins(), hostedPackageVersions()])
      .then(([all, hostedVersions]) => ({ all, hostedVersions }))
    if (cacheKey !== undefined) {
      pluginCatalogCache = { key: cacheKey, snapshot }
      snapshot.catch(() => {
        if (pluginCatalogCache?.key === cacheKey && pluginCatalogCache.snapshot === snapshot) pluginCatalogCache = undefined
      })
    }
    return snapshot
  }

  async function librarySnapshot(cacheKey: string | undefined): Promise<LibrarySnapshot> {
    syncStoreCacheVersion()
    if (cacheKey !== undefined && libraryCache?.key === cacheKey) return libraryCache.snapshot
    const snapshot = Promise.all([plugins(), skills(), mcps(), hostedPackageVersions()])
      .then(([all, allSkills, mcpLibrary, hostedVersions]) => ({ all, allSkills, mcpLibrary, hostedVersions }))
    if (cacheKey !== undefined) {
      libraryCache = { key: cacheKey, snapshot }
      snapshot.catch(() => {
        if (libraryCache?.key === cacheKey && libraryCache.snapshot === snapshot) libraryCache = undefined
      })
    }
    return snapshot
  }

  /** The market's part of one person's desired state. */
  async function forPerson(person: User, cacheKey?: string) {
    const isService = person.account_kind === 'service'
    const [snapshot, mine, mineMcp] = isService
      ? [await librarySnapshot(cacheKey), new Set<string>(), new Set<string>()]
      : await Promise.all([librarySnapshot(cacheKey), subscribed(person.id), subscribedMcps(person.id)])
    const { all, allSkills, mcpLibrary, hostedVersions } = snapshot
    const library = person.account_kind === 'service'
      ? []
      : allSkills.filter(item => item.distribution === 'everyone' || (item.distribution === 'optional' && mine.has(item.id)))
    const hostedNames = new Set<string>()
    const approvedRegistries = new Map<string, string>()
    for (const item of all) {
      if (item.status === 'approved' && item.version?.source.type === 'hosted') {
        hostedNames.add(item.name)
      }
      if (item.status === 'approved' && item.version?.source.type === 'npm' && item.version.source.registry !== undefined) {
        approvedRegistries.set(item.name, item.version.source.registry)
      }
    }
    const enabledMcps = mcpLibrary.filter(item => item.config.enabled !== false)
    return {
      ...all.some(item => item.status === 'approved') && { indexUrl: indexUrl(person.id) },
      ...hostedNames.size > 0 && { registryUrl: registryUrl(person.id) },
      hostedNames,
      hostedVersions,
      approvedRegistries,
      blocked: all.filter(item => item.status === 'blocked').map(item => item.name),
      skills: library.map(item => ({ name: item.id, files: item.files })),
      skillsById: new Map<string, ManagedSkill>(allSkills.map(item => [item.id, { name: item.id, files: item.files }])),
      mcp: person.account_kind === 'service'
        ? []
        : enabledMcps.filter(item => item.distribution === 'everyone' || (item.distribution === 'optional' && mineMcp.has(item.id))).map(item => item.config),
      mcpById: new Map(enabledMcps.map(item => [item.id, item.config])),
      proxiedMcpIds: new Set(mcpLibrary.filter(item => item.proxy && item.config.transport === 'streamable-http').map(item => item.id)),
    }
  }

  return {
    sources, addSource, refreshSource, deleteSource, browse,
    plugins, plugin, pluginCatalog, hostedVersions, approve, update, block, remove, uploadPackage, packument, tarballMeta, tarballBlob,
    tokenBucket, tokenUser, indexUrl, registryUrl, index,
    skills, skillMetas, skill, createSkill, saveSkill, validateSkillBatch, importSkillBatchInTx, deleteSkill, skillsForClient, subscribe, subscribers,
    submitSkill, skillSubmission, mySkillSubmissions, listSkillSubmissions, listSkillSubmissionSummaries, approveSkillSubmission, rejectSkillSubmission, withdrawSkillSubmission,
    ensureSkillDeviceToken, authenticateSkillToken, revokeSkillDeviceToken, revokeUserSkillTokens, revokeOtherUserSkillTokens,
    mcps, mcp, mcpForProxy, saveMcp, deleteMcp, mcpsForClient, subscribeMcp, mcpSubscribers, isSubscribedMcp, sealMcpConfigsAtRest,
    forPerson,
  }
}

export type Market = ReturnType<typeof createMarket>
