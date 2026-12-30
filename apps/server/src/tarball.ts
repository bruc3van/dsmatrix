/**
 * Pure-Node `.tgz` plugin package inspector.
 *
 * Reads gzipped tarballs produced by `npm pack` / `pnpm pack` without spawning
 * external binaries or adding runtime dependencies. Validates archive
 * integrity, rejects path traversal, checks `package.json` (`name`, exact
 * `version`, `dsh.bundle`), computes npm registry digests (`sha1`, `sha256`,
 * `sha512-...` SRI), and extracts optional display metadata (`title`,
 * `description`, inline icon) and unbundled external dependencies.
 * @module @dsmatrix/server/tarball
 */

import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { validateSafeLogoSvg } from '@dsmatrix/protocol'
import { HttpError } from './http.ts'

export type LocalizedText = string | Record<string, string>

export interface ParsedPluginTarball {
  name: string
  version: string
  filename: string
  sizeBytes: number
  sha1: string
  sha256: string
  integrity: string
  /** Sanitized subset of `package.json` served inside the npm packument `versions[v]`. */
  manifest: Record<string, unknown>
  /** Non-`@deepseek-ai/*` runtime `dependencies` not covered by `bundleDependencies`. */
  externalDependencies: string[]
  title?: LocalizedText
  description?: LocalizedText
  icon?: string
  author?: string
  homepage?: string
  repository?: { url: string; directory?: string }
  keywords?: string[]
  engines: { dsh?: string }
}

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const NUMERIC = '(?:0|[1-9]\\d*)'
const PRERELEASE_PART = `(?:${NUMERIC}|\\d*[a-zA-Z-][0-9a-zA-Z-]*)`
const SEMVER = new RegExp(
  `^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}(?:-${PRERELEASE_PART}(?:\\.${PRERELEASE_PART})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$`,
)
const RANGE_NUM = `(?:${NUMERIC}|[*xX])`
const RANGE_PARTIAL = new RegExp(
  `^v?${RANGE_NUM}(?:\\.${RANGE_NUM}(?:\\.${RANGE_NUM}(?:-${PRERELEASE_PART}(?:\\.${PRERELEASE_PART})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?)?)?$`,
)
const RANGE_COMPARATOR = new RegExp(
  `^(?:>=|<=|>|<|=|\\^|~)?v?${RANGE_NUM}(?:\\.${RANGE_NUM}(?:\\.${RANGE_NUM}(?:-${PRERELEASE_PART}(?:\\.${PRERELEASE_PART})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?)?)?$`,
)
const ALLOWED_TAR_TYPES = new Set(['0', '5', 'x', 'g', 'L', 'V', 'D'])
const DIRECTORY = /^[\w.@+-]+(?:\/[\w.@+-]+)*$/
const LANGUAGE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/
const MAX_ICON_BYTES = 32 * 1024
const MAX_ICON_FILES = 32
const MAX_TAR_ENTRIES = 20_000
const MAX_TEXT_ENTRY_BYTES = 512 * 1024
const DEFAULT_MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024

const PACKUMENT_FIELDS = [
  'name', 'version', 'description', 'author', 'homepage', 'repository', 'keywords', 'license',
  'main', 'module', 'exports', 'types', 'typings', 'bin', 'os', 'cpu', 'engines',
  'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
  'bundleDependencies', 'bundledDependencies', 'dsh',
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, max = 2000): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : undefined
}

function safePageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    const parsed = new URL(value.trim())
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username !== '' || parsed.password !== '') return undefined
    if (parsed.search !== '' || parsed.hash !== '') return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length)
  const nul = slice.indexOf(0)
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8')
}

function readTarOctal(buf: Buffer, start: number, length: number): number {
  const raw = readTarString(buf, start, length).trim()
  if (raw === '') return 0
  if (!/^[0-7]+$/.test(raw)) throw new HttpError(422, 'invalid_package', 'invalid tar numeric header')
  return Number.parseInt(raw, 8)
}

function verifyTarChecksum(header: Buffer): boolean {
  const expected = readTarOctal(header, 148, 8)
  let sum = 0
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0)
  }
  return sum === expected
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space <= offset) throw new HttpError(422, 'invalid_package', 'invalid PAX header')
    const lenText = data.subarray(offset, space).toString('ascii')
    if (!/^[1-9]\d*$/.test(lenText)) throw new HttpError(422, 'invalid_package', 'invalid PAX record length')
    const len = Number.parseInt(lenText, 10)
    if (!Number.isSafeInteger(len) || len <= space - offset + 1 || offset + len > data.length) {
      throw new HttpError(422, 'invalid_package', 'invalid PAX record length')
    }
    if (data[offset + len - 1] !== 0x0a) throw new HttpError(422, 'invalid_package', 'unterminated PAX record')
    const record = data.subarray(space + 1, offset + len - 1).toString('utf8')
    const eq = record.indexOf('=')
    if (eq <= 0) throw new HttpError(422, 'invalid_package', 'invalid PAX record')
    out[record.slice(0, eq)] = record.slice(eq + 1)
    offset += len
  }
  return out
}

function normalizeArchivePath(rawPath: string): string {
  if (rawPath.includes('\0') || rawPath.includes('\\') || rawPath.startsWith('/')) {
    throw new HttpError(422, 'invalid_package', 'unsafe path in archive')
  }
  const trimmed = rawPath.replace(/^\.\//, '').replace(/\/+$/, '')
  if (trimmed === '' || trimmed === '.') return ''
  const parts = trimmed.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new HttpError(422, 'invalid_package', 'unsafe path in archive')
  }
  return parts.join('/')
}

interface ExtractedFiles {
  entries: string[]
  files: Map<string, Buffer>
}

function isIconPath(relPath: string): boolean {
  return /\.(?:svg|png|jpe?g|webp)$/.test(relPath.toLowerCase())
}

function shouldKeepFile(relPath: string, size: number, iconCount: number): boolean {
  const lower = relPath.toLowerCase()
  if (/^(?:[^/]+\/)?package\.json$/.test(lower)) return size <= MAX_TEXT_ENTRY_BYTES
  if (/^(?:[^/]+\/)?locale\/[^/]+\.json$/.test(lower)) return size <= MAX_TEXT_ENTRY_BYTES
  if (isIconPath(lower)) return iconCount < MAX_ICON_FILES && size <= MAX_ICON_BYTES
  return false
}

async function walkTarStream(raw: Buffer, maxDecompressedBytes: number): Promise<ExtractedFiles> {
  const gunzip = createGunzip()
  const source = Readable.from([raw])
  source.pipe(gunzip)

  const entries: string[] = []
  const files = new Map<string, Buffer>()
  let iconCount = 0
  let totalBytes = 0
  let nextLongName: string | undefined
  let globalPax: Record<string, string> = {}
  let nextPax: Record<string, string> = {}
  let doneArchive = false

  type State =
    | { kind: 'header' }
    | { kind: 'entry'; typeFlag: string; combined: string; size: number; padding: number; capture: boolean; cleanPath: string; chunks: Buffer[]; remaining: number }
    | { kind: 'skip'; remaining: number }
  let state: State = { kind: 'header' }

  const pending: Buffer[] = []
  let pendingLen = 0
  const consumeBytes = (count: number): Buffer => {
    if (count === 0) return Buffer.alloc(0)
    const first = pending[0]
    if (first !== undefined && first.length === count) {
      pending.shift()
      pendingLen -= count
      return first
    }
    if (first !== undefined && first.length > count) {
      const out = first.subarray(0, count)
      pending[0] = first.subarray(count)
      pendingLen -= count
      return out
    }
    const out = Buffer.allocUnsafe(count)
    let written = 0
    while (written < count) {
      const head = pending[0]
      if (head === undefined) break
      const take = Math.min(head.length, count - written)
      head.copy(out, written, 0, take)
      written += take
      if (take === head.length) pending.shift()
      else pending[0] = head.subarray(take)
    }
    pendingLen -= count
    return out
  }

  let zeroBlocks = 0
  let seenTrailerNonZero = false
  const seenLowerPaths = new Set<string>()
  const validateCandidatePath = (raw: string): string => {
    const cleaned = normalizeArchivePath(raw)
    if (cleaned !== '' && (cleaned.startsWith('/') || cleaned.includes('\0'))) {
      throw new HttpError(422, 'invalid_package', 'unsafe tar entry path')
    }
    return cleaned
  }

  const processBuffer = (): void => {
    while (true) {
      if (state.kind === 'header') {
        if (pendingLen < 512) return
        const header = consumeBytes(512)
        const isZeroBlock = header.every(byte => byte === 0)
        if (doneArchive) {
          if (!isZeroBlock) {
            seenTrailerNonZero = true
            throw new HttpError(422, 'invalid_package', 'unexpected data after tar EOF marker')
          }
          zeroBlocks += 1
          continue
        }
        if (isZeroBlock) {
          zeroBlocks += 1
          doneArchive = true
          continue
        }
        if (!verifyTarChecksum(header)) {
          throw new HttpError(422, 'invalid_package', 'corrupted tar header checksum')
        }
        const typeByte = header[156] ?? 0
        const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
        if (!ALLOWED_TAR_TYPES.has(typeFlag)) {
          throw new HttpError(422, 'invalid_package', 'unsupported archive entry type')
        }
        const rawName = readTarString(header, 0, 100)
        const rawPrefix = readTarString(header, 345, 155)
        const combined = rawPrefix !== '' ? rawPrefix + '/' + rawName : rawName
        let size = readTarOctal(header, 124, 12)
        const paxSize = nextPax['size'] ?? globalPax['size']
        if (paxSize !== undefined) {
          if (!/^\d+$/.test(paxSize)) {
            throw new HttpError(422, 'invalid_package', 'invalid PAX entry size')
          }
          size = Number(paxSize)
        }
        if (!Number.isSafeInteger(size) || size < 0) {
          throw new HttpError(422, 'invalid_package', 'invalid tar entry size')
        }
        const padding = (512 - (size % 512)) % 512

        if (typeFlag === 'L' || typeFlag === 'x' || typeFlag === 'g') {
          if (size > MAX_TEXT_ENTRY_BYTES) {
            throw new HttpError(422, 'invalid_package', 'metadata tar entry too large')
          }
          state = { kind: 'entry', typeFlag, combined, size, padding, capture: true, cleanPath: '', chunks: [], remaining: size }
          continue
        }

        const longNameVal = nextLongName
        const paxPathVal = nextPax['path']
        const globalPaxPathVal = globalPax['path']
        nextLongName = undefined
        nextPax = {}
        if (typeFlag === 'V' || typeFlag === 'D') {
          state = { kind: 'skip', remaining: size + padding }
          continue
        }
        // Validate every supplied path header to prevent parser-differential Tar Slip across extractors.
        const hasOverrideHeader = longNameVal !== undefined || paxPathVal !== undefined || globalPaxPathVal !== undefined
        const ustarTruncated = rawName.length >= 100 && hasOverrideHeader
        const cleanUstar = ustarTruncated ? '' : validateCandidatePath(combined)
        if (ustarTruncated && combined.split(/[\\/]+/u).includes('..')) {
          throw new HttpError(422, 'invalid_package', 'unsafe USTAR path traversal')
        }
        const cleanLong = longNameVal !== undefined ? validateCandidatePath(longNameVal) : undefined
        const cleanPax = paxPathVal !== undefined ? validateCandidatePath(paxPathVal) : undefined
        const cleanGlobalPax = globalPaxPathVal !== undefined ? validateCandidatePath(globalPaxPathVal) : undefined
        if (cleanLong !== undefined && cleanPax !== undefined && cleanLong !== cleanPax) {
          throw new HttpError(422, 'invalid_package', 'conflicting GNU LongName and PAX path headers')
        }
        if (cleanGlobalPax !== undefined && cleanLong !== undefined && cleanGlobalPax !== cleanLong) {
          throw new HttpError(422, 'invalid_package', 'conflicting global PAX and GNU LongName path headers')
        }
        if (cleanGlobalPax !== undefined && cleanPax !== undefined && cleanGlobalPax !== cleanPax) {
          throw new HttpError(422, 'invalid_package', 'conflicting global PAX and PAX path headers')
        }
        const cleanPath = cleanPax ?? cleanGlobalPax ?? cleanLong ?? cleanUstar
        if (cleanPath === '') {
          state = { kind: 'skip', remaining: size + padding }
          continue
        }
        const lowerPath = cleanPath.toLowerCase()
        if (seenLowerPaths.has(lowerPath)) {
          throw new HttpError(422, 'invalid_package', 'duplicate entry path in tar archive')
        }
        seenLowerPaths.add(lowerPath)
        if (entries.length >= MAX_TAR_ENTRIES) {
          throw new HttpError(413, 'tarball_too_many_entries', `tar archive exceeds maximum entry count (${String(MAX_TAR_ENTRIES)})`)
        }
        entries.push(cleanPath)
        const capture = typeFlag === '0' && shouldKeepFile(cleanPath, size, iconCount)
        if (capture) {
          if (isIconPath(cleanPath)) iconCount += 1
          state = { kind: 'entry', typeFlag, combined, size, padding, capture: true, cleanPath, chunks: [], remaining: size }
        } else {
          state = { kind: 'skip', remaining: size + padding }
        }
        continue
      }

      if (state.kind === 'skip') {
        if (state.remaining === 0) {
          state = { kind: 'header' }
          continue
        }
        if (pendingLen === 0) return
        const drop = Math.min(pendingLen, state.remaining)
        consumeBytes(drop)
        state.remaining -= drop
        if (state.remaining === 0) state = { kind: 'header' }
        continue
      }

      if (state.remaining > 0) {
        if (pendingLen === 0) return
        const take = Math.min(pendingLen, state.remaining)
        const piece = consumeBytes(take)
        state.chunks.push(Buffer.from(piece))
        state.remaining -= take
        if (state.remaining > 0) return
      }

      const content = state.chunks.length === 0 ? Buffer.alloc(0) : (state.chunks.length === 1 ? (state.chunks[0] as Buffer) : Buffer.concat(state.chunks, state.size))
      if (state.typeFlag === 'L') {
        nextLongName = content.toString('utf8').replace(/\0+$/, '')
      } else if (state.typeFlag === 'x') {
        nextPax = parsePaxRecords(content)
      } else if (state.typeFlag === 'g') {
        globalPax = { ...globalPax, ...parsePaxRecords(content) }
      } else if (state.capture && state.cleanPath !== '') {
        files.set(state.cleanPath, content)
      }
      state = { kind: 'skip', remaining: state.padding }
    }
  }

  try {
    for await (const chunk of gunzip) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      totalBytes += buf.length
      if (totalBytes > maxDecompressedBytes) {
        throw new HttpError(413, 'package_too_large', 'decompressed package exceeds size limit')
      }
      if (buf.length > 0) {
        pending.push(buf)
        pendingLen += buf.length
        processBuffer()
      }
    }
  } catch (error) {
    source.destroy()
    gunzip.destroy()
    if (error instanceof HttpError) throw error
    throw new HttpError(422, 'invalid_package', 'not a valid gzip archive')
  }

  if (totalBytes === 0 || totalBytes % 512 !== 0) {
    throw new HttpError(422, 'invalid_package', 'invalid tar archive alignment')
  }
  if (seenTrailerNonZero || !doneArchive || zeroBlocks < 2) {
    throw new HttpError(422, 'invalid_package', 'invalid tar EOF marker')
  }
  return { entries, files }
}

function findPackageRoot(extracted: ExtractedFiles): string {
  if (extracted.files.has('package/package.json')) return 'package/'
  const roots = new Set<string>()
  for (const entry of extracted.entries) {
    const slash = entry.indexOf('/')
    if (slash <= 0) {
      if (entry === 'package.json') return ''
      continue
    }
    roots.add(entry.slice(0, slash + 1))
    if (roots.size > 1) break
  }
  if (roots.size === 1) {
    const [onlyRoot] = roots
    if (onlyRoot !== undefined && extracted.files.has(onlyRoot + 'package.json')) return onlyRoot
  }
  if (extracted.files.has('package.json')) return ''
  throw new HttpError(422, 'invalid_package', 'archive does not contain package/package.json')
}

function extractLocaleText(
  extracted: ExtractedFiles,
  root: string,
  fallbackDescription: string | undefined,
): { title?: LocalizedText; description?: LocalizedText } {
  const titleMap: Record<string, string> = {}
  const descMap: Record<string, string> = {}
  const prefix = root + 'locale/'
  for (const [path, buf] of extracted.files) {
    if (!path.startsWith(prefix) || !path.endsWith('.json')) continue
    const rawLang = path.slice(prefix.length, -'.json'.length).toLowerCase()
    const langKey = rawLang === 'zh-cn' ? 'zh' : rawLang
    if (!LANGUAGE.test(langKey)) continue
    try {
      const parsed = JSON.parse(buf.toString('utf8')) as unknown
      if (!isPlainObject(parsed)) continue
      const meta = isPlainObject(parsed['meta']) ? parsed['meta'] : undefined
      const tVal = cleanText(meta?.['title'] ?? parsed['title'], 200)
      const dVal = cleanText(meta?.['description'] ?? parsed['description'], 2000)
      if (tVal !== undefined && titleMap[langKey] === undefined) titleMap[langKey] = tVal
      if (dVal !== undefined && descMap[langKey] === undefined) descMap[langKey] = dVal
    } catch { /* ignore malformed locale file */ }
  }
  const title: LocalizedText | undefined = titleMap['en'] !== undefined
    ? titleMap
    : titleMap['zh'] !== undefined
      ? { en: titleMap['zh'], ...titleMap }
      : undefined
  let description: LocalizedText | undefined
  if (descMap['en'] !== undefined) {
    description = descMap
  } else if (descMap['zh'] !== undefined) {
    description = { en: fallbackDescription ?? descMap['zh'], ...descMap }
  } else if (fallbackDescription !== undefined) {
    description = fallbackDescription
  }
  return { ...title !== undefined && { title }, ...description !== undefined && { description } }
}

function extractIcon(extracted: ExtractedFiles, root: string, iconRef: unknown): string | undefined {
  if (typeof iconRef !== 'string' || iconRef.trim() === '') return undefined
  const normalized = iconRef.trim().replace(/^\.\//, '')
  if (normalized.startsWith('/') || normalized.includes('..') || normalized.includes('\\') || /^[a-z]+:/i.test(normalized)) {
    return undefined
  }
  const buf = extracted.files.get(root + normalized)
  if (buf === undefined || buf.length === 0 || buf.length > MAX_ICON_BYTES) return undefined
  const lower = normalized.toLowerCase()
  if (lower.endsWith('.svg')) {
    try {
      let safeSvg = validateSafeLogoSvg(buf.toString('utf8'), 'package.icon')
      if (safeSvg.startsWith('data:image/')) return safeSvg
      const openEnd = safeSvg.indexOf('>')
      if (openEnd >= 0 && !/\bxmlns\s*=/.test(safeSvg.slice(0, openEnd + 1))) {
        safeSvg = safeSvg.replace(/^<svg(?=[\s>])/i, '<svg xmlns="http://www.w3.org/2000/svg"')
      }
      return 'data:image/svg+xml;base64,' + Buffer.from(safeSvg, 'utf8').toString('base64')
    } catch {
      return undefined
    }
  }
  const mime = lower.endsWith('.png') ? 'image/png'
    : (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) ? 'image/jpeg'
      : lower.endsWith('.webp') ? 'image/webp'
        : undefined
  if (mime === undefined) return undefined
  return `data:${mime};base64,${buf.toString('base64')}`
}

function extractRepository(rawRepo: unknown): { url: string; directory?: string } | undefined {
  let rawUrl: unknown
  let rawDir: unknown
  if (typeof rawRepo === 'string') {
    rawUrl = rawRepo
  } else if (isPlainObject(rawRepo)) {
    rawUrl = rawRepo['url']
    rawDir = rawRepo['directory']
  } else {
    return undefined
  }
  if (typeof rawUrl !== 'string') return undefined
  const normalized = rawUrl.trim().replace(/^git\+/i, '').replace(/\.git$/i, '')
  const url = safePageUrl(normalized)
  if (url === undefined) return undefined
  const directory = typeof rawDir === 'string' && DIRECTORY.test(rawDir) && !rawDir.split('/').some(p => p === '.' || p === '..')
    ? rawDir
    : undefined
  return { url, ...directory !== undefined && { directory } }
}

function computeExternalDependencies(pkg: Record<string, unknown>): string[] {
  const deps = isPlainObject(pkg['dependencies']) ? pkg['dependencies'] : undefined
  if (deps === undefined) return []
  const bundled = pkg['bundleDependencies'] ?? pkg['bundledDependencies']
  if (bundled === true) return []
  const bundledSet = new Set(Array.isArray(bundled) ? bundled.filter((item): item is string => typeof item === 'string') : [])
  return Object.keys(deps)
    .filter(dep => !dep.startsWith('@deepseek-ai/') && !bundledSet.has(dep))
    .sort()
}

function isValidSemverRange(range: string): boolean {
  const clauses = range.trim().split(/\s*\|\|\s*/)
  for (const clause of clauses) {
    if (clause === '') return false
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(clause)
    if (hyphen !== null) {
      if (!RANGE_PARTIAL.test(hyphen[1] ?? '') || !RANGE_PARTIAL.test(hyphen[2] ?? '')) return false
      continue
    }
    const normalized = clause.replace(/([<>]=?|=|\^|~)\s+/g, '$1')
    const comparators = normalized.split(/\s+/)
    if (!comparators.every(part => RANGE_COMPARATOR.test(part))) return false
  }
  return true
}

export async function parsePluginTarball(raw: Buffer, maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES): Promise<ParsedPluginTarball> {
  if (raw.length === 0) throw new HttpError(400, 'invalid_package', 'empty package')
  const extracted = await walkTarStream(raw, maxDecompressedBytes)
  const root = findPackageRoot(extracted)
  const pkgBuf = extracted.files.get(root + 'package.json')
  if (pkgBuf === undefined) throw new HttpError(422, 'invalid_package', 'missing package.json')
  let parsedPkg: unknown
  try {
    parsedPkg = JSON.parse(pkgBuf.toString('utf8'))
  } catch {
    throw new HttpError(422, 'invalid_package', 'package.json is not valid JSON')
  }
  if (!isPlainObject(parsedPkg)) throw new HttpError(422, 'invalid_package', 'package.json must be an object')

  const name = typeof parsedPkg['name'] === 'string' ? parsedPkg['name'].trim() : ''
  if (!PACKAGE_NAME.test(name) || name.length > 214) {
    throw new HttpError(422, 'invalid_package', 'package.json name is invalid')
  }
  const version = typeof parsedPkg['version'] === 'string' ? parsedPkg['version'].trim() : ''
  if (!SEMVER.test(version)) {
    throw new HttpError(422, 'invalid_package', 'package.json version must be an exact SemVer version')
  }
  const dsh = parsedPkg['dsh']
  if (!isPlainObject(dsh) || !isPlainObject(dsh['bundle'])) {
    throw new HttpError(422, 'not_dsh_plugin', 'package.json must declare dsh.bundle')
  }

  const manifest: Record<string, unknown> = {}
  for (const field of PACKUMENT_FIELDS) {
    if (Object.hasOwn(parsedPkg, field) && parsedPkg[field] !== undefined) {
      manifest[field] = parsedPkg[field]
    }
  }
  manifest['name'] = name
  manifest['version'] = version

  const fallbackDescription = cleanText(parsedPkg['description'])
  const { title, description } = extractLocaleText(extracted, root, fallbackDescription)
  const icon = extractIcon(extracted, root, parsedPkg['icon'])
  const rawAuthor = parsedPkg['author']
  const author = cleanText(typeof rawAuthor === 'string' ? rawAuthor : isPlainObject(rawAuthor) ? rawAuthor['name'] : undefined, 200)
  const homepage = safePageUrl(parsedPkg['homepage'])
  const repository = extractRepository(parsedPkg['repository'])
  const keywords = Array.isArray(parsedPkg['keywords'])
    ? parsedPkg['keywords'].filter((word): word is string => typeof word === 'string' && word.length <= 100).slice(0, 40)
    : undefined
  const rawEngines = isPlainObject(parsedPkg['engines']) ? parsedPkg['engines'] : undefined
  const dshEngine = cleanText(rawEngines?.['dsh'], 200)
  if (dshEngine !== undefined) {
    if (dshEngine.startsWith('workspace:')) {
      throw new HttpError(422, 'invalid_package', 'engines.dsh must not be a workspace: range')
    }
    if (!isValidSemverRange(dshEngine)) {
      throw new HttpError(422, 'invalid_package', 'engines.dsh must be a valid SemVer range')
    }
  }

  const unscoped = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name
  const filename = `${unscoped}-${version}.tgz`
  const sha1 = createHash('sha1').update(raw).digest('hex')
  const sha256 = createHash('sha256').update(raw).digest('hex')
  const integrity = 'sha512-' + createHash('sha512').update(raw).digest('base64')

  return {
    name,
    version,
    filename,
    sizeBytes: raw.length,
    sha1,
    sha256,
    integrity,
    manifest,
    externalDependencies: computeExternalDependencies(parsedPkg),
    ...title !== undefined && { title },
    ...description !== undefined && { description },
    ...icon !== undefined && { icon },
    ...author !== undefined && { author },
    ...homepage !== undefined && { homepage },
    ...repository !== undefined && { repository },
    ...keywords !== undefined && keywords.length > 0 && { keywords },
    engines: dshEngine === undefined ? {} : { dsh: dshEngine },
  }
}
