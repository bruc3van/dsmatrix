// Pure folder-scanning, ignore filtering, frontmatter extraction and batching helpers for console skill uploads.

export const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const SKILL_PATH_RE = /^[\w./ -]{1,200}$/
export const MAX_SKILL_FILE_BYTES = 512 * 1024
export const MAX_SKILL_TOTAL_CHARS = 2_000_000

export const IGNORED_DIR_NAMES = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.idea',
  '.vscode',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '__MACOSX',
])

export const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
export const IGNORED_FILE_SUFFIXES = ['.pyc', '.pyo']
const SCRIPT_EXT_RE = /\.(?:py|sh|bash|zsh|ps1|bat|cmd|js|mjs|cjs|ts|rb|pl)$/i
const utf8Encoder = new TextEncoder()

function splitNormalizedPath(relativePath: unknown): string[] {
  return String(relativePath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .split('/')
    .filter(part => part !== '' && part !== '.')
}

export function matchedIgnoredSegment(relativePath: unknown): string | null {
  const parts = splitNormalizedPath(relativePath)
  if (parts.length === 0) return null
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i] ?? ''
    if (IGNORED_DIR_NAMES.has(seg)) return seg
  }
  const base = parts[parts.length - 1] ?? ''
  if (IGNORED_DIR_NAMES.has(base) || IGNORED_FILE_NAMES.has(base)) return base
  const lower = base.toLowerCase()
  if (IGNORED_FILE_SUFFIXES.some(suffix => lower.endsWith(suffix))) return base
  return null
}

export function isIgnoredSkillPath(relativePath: unknown): boolean {
  return matchedIgnoredSegment(relativePath) !== null
}

export function isValidSkillRelativePath(relative: string): boolean {
  if (relative === '' || !SKILL_PATH_RE.test(relative)) return false
  return !relative.split('/').some(part => part === '' || part === '.' || part === '..')
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim()
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1).trim()
    }
  }
  return value
}

function foldBlockScalar(lines: readonly string[], mode: string): string {
  let minIndent = Number.POSITIVE_INFINITY
  for (const line of lines) {
    if (line.trim() === '') continue
    const indent = (line.match(/^[ \t]*/) ?? [''])[0].length
    if (indent < minIndent) minIndent = indent
  }
  const stripped = Number.isFinite(minIndent)
    ? lines.map(line => (line.trim() === '' ? '' : line.slice(minIndent)))
    : lines.map(() => '')
  if (mode === '|') return stripped.join('\n').trim()
  const paragraphs: string[] = []
  let current: string[] = []
  for (const line of stripped) {
    if (line === '') {
      if (current.length > 0) {
        paragraphs.push(current.join(' '))
        current = []
      }
      continue
    }
    current.push(line)
  }
  if (current.length > 0) paragraphs.push(current.join(' '))
  return paragraphs.join('\n\n').trim()
}

export function parseSkillFrontmatter(content: unknown): Record<string, string> {
  const out = Object.create(null) as Record<string, string>
  const text = String(content ?? '')
  const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (block !== null) {
    const lines = (block[1] ?? '').split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      const pair = line.match(/^(\w[\w-]*):\s*(.*)$/)
      if (!pair) continue
      const key = pair[1] ?? ''
      const val = pair[2] ?? ''
      const blockMatch = val.trim().match(/^([|>])(?:[+-])?$/)
      if (blockMatch !== null) {
        const collected: string[] = []
        while (index + 1 < lines.length) {
          const nextLine = lines[index + 1] ?? ''
          if (nextLine.trim() !== '' && !/^[ \t]+/.test(nextLine)) break
          collected.push(nextLine)
          index += 1
        }
        out[key] = foldBlockScalar(collected, blockMatch[1] ?? '|')
      } else {
        out[key] = unquoteYamlScalar(val)
      }
    }
  }
  const body = block !== null ? text.slice(block[0].length) : text
  const heading = body.match(/^#\s+(.+)$/m)
  if (heading?.[1]) out.heading = heading[1].trim()
  return out
}

export function normalizeSkillId(raw: unknown): string {
  const normalized = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 64)
  return SKILL_ID_RE.test(normalized) ? normalized : ''
}

export function deriveSkillId(frontmatterName: unknown, folderName: unknown): string {
  if (typeof frontmatterName === 'string' && SKILL_ID_RE.test(frontmatterName.trim())) {
    return frontmatterName.trim()
  }
  return normalizeSkillId(folderName)
}

function sortSkillFilePaths(paths: readonly string[]): string[] {
  return [...paths].sort((a, b) => (a === 'SKILL.md' ? -1 : b === 'SKILL.md' ? 1 : a.localeCompare(b)))
}

export function isScriptPath(relPath: string): boolean {
  return relPath.startsWith('scripts/') || SCRIPT_EXT_RE.test(relPath)
}

const RISK_NETWORK_RE = /\b(?:fetch|urllib|requests|httpx|axios|curl|wget|http\.request|https\.request|Invoke-WebRequest|Invoke-RestMethod|socket\.socket)\b/
const RISK_SUBPROCESS_RE = /\b(?:subprocess|os\.system|os\.popen|child_process|execSync|spawnSync|execFile|Popen|Start-Process|eval\(|exec\()\b/
const RISK_ENV_RE = /\b(?:process\.env|os\.environ|os\.getenv|getenv\(|\$env:)\b/
const RISK_FS_WRITE_RE = /\b(?:writeFile|writeFileSync|appendFile|rmSync|unlink|shutil\.rmtree|os\.remove|open\([^)]*['"][wa+]|Set-Content|Out-File|Remove-Item)\b/

function detectScriptLanguage(path: string, content: string): string | null {
  const lower = path.toLowerCase()
  if (lower.endsWith('.py')) return 'python'
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'shell'
  if (lower.endsWith('.ps1')) return 'powershell'
  if (lower.endsWith('.bat') || lower.endsWith('.cmd')) return 'batch'
  if (lower.endsWith('.ts')) return 'typescript'
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript'
  if (lower.endsWith('.rb')) return 'ruby'
  if (lower.endsWith('.pl')) return 'perl'
  if (content.startsWith('#!')) {
    const firstLine = (content.split(/\r?\n/, 1)[0] ?? '').toLowerCase()
    if (firstLine.includes('python')) return 'python'
    if (firstLine.includes('node')) return 'javascript'
    if (firstLine.includes('bash') || firstLine.includes('sh')) return 'shell'
    if (firstLine.includes('pwsh') || firstLine.includes('powershell')) return 'powershell'
  }
  return null
}

export interface SkillFileAnalysis {
  filePaths: string[]
  fileCount: number
  totalBytes: number
  scriptFiles: string[]
  languages: string[]
  riskSignals: string[]
}

export function analyzeSkillFiles(filesMap: Record<string, string> | null | undefined): SkillFileAnalysis {
  const files = filesMap && typeof filesMap === 'object' ? filesMap : {}
  const filePaths = sortSkillFilePaths(Object.keys(files).filter(k => typeof files[k] === 'string'))
  const scriptFiles: string[] = []
  const languages = new Set<string>()
  const riskSignals = new Set<string>()
  let totalBytes = 0
  for (const path of filePaths) {
    const content = files[path] ?? ''
    totalBytes += utf8Encoder.encode(content).byteLength
    if (!isScriptPath(path) && !content.startsWith('#!')) continue
    scriptFiles.push(path)
    const detected = detectScriptLanguage(path, content)
    if (detected !== null) languages.add(detected)
    if (RISK_NETWORK_RE.test(content)) riskSignals.add('network')
    if (RISK_SUBPROCESS_RE.test(content)) riskSignals.add('subprocess')
    if (RISK_ENV_RE.test(content)) riskSignals.add('env_access')
    if (RISK_FS_WRITE_RE.test(content)) riskSignals.add('fs_write')
  }
  return {
    filePaths,
    fileCount: filePaths.length,
    totalBytes,
    scriptFiles,
    languages: [...languages].sort(),
    riskSignals: [...riskSignals],
  }
}

export function diffSkillFiles(
  nextFiles: Record<string, string> | null | undefined,
  existingFiles: Record<string, string> | null | undefined,
): { added: string[]; modified: string[]; removed: string[]; unchanged: string[] } {
  const next = nextFiles && typeof nextFiles === 'object' && !Array.isArray(nextFiles) ? nextFiles : {}
  const prev = existingFiles && typeof existingFiles === 'object' && !Array.isArray(existingFiles) ? existingFiles : {}
  const added: string[] = []
  const modified: string[] = []
  const removed: string[] = []
  const unchanged: string[] = []
  for (const path of sortSkillFilePaths(Object.keys(next))) {
    if (!Object.hasOwn(prev, path)) added.push(path)
    else if (prev[path] !== next[path]) modified.push(path)
    else unchanged.push(path)
  }
  for (const path of sortSkillFilePaths(Object.keys(prev))) {
    if (!Object.hasOwn(next, path)) removed.push(path)
  }
  return { added, modified, removed, unchanged }
}

let crc32Table: Uint32Array | undefined
function crc32(data: Uint8Array): number {
  if (!crc32Table) {
    crc32Table = new Uint32Array(256)
    for (let i = 0; i < 256; i += 1) {
      let c = i
      for (let j = 0; j < 8; j += 1) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      crc32Table[i] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    crc = (crc32Table[(crc ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export function createStoredZip(filesMap: Record<string, string> | null | undefined): Uint8Array {
  const files = filesMap && typeof filesMap === 'object' ? filesMap : {}
  const names = sortSkillFilePaths(Object.keys(files).filter(k => typeof files[k] === 'string'))
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let offset = 0
  let cdSize = 0
  for (const name of names) {
    const nameBytes = utf8Encoder.encode(name)
    const contentBytes = utf8Encoder.encode(files[name] ?? '')
    const checksum = crc32(contentBytes)
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint32(14, checksum, true)
    lv.setUint32(18, contentBytes.length, true)
    lv.setUint32(22, contentBytes.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)

    const cdh = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 0x0314, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint32(16, checksum, true)
    cv.setUint32(20, contentBytes.length, true)
    cv.setUint32(24, contentBytes.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(38, (((isScriptPath(name) ? 0o100755 : 0o100644) << 16) >>> 0), true)
    cv.setUint32(42, offset, true)
    cdh.set(nameBytes, 46)

    localParts.push(lfh, contentBytes)
    cdParts.push(cdh)
    offset += lfh.length + contentBytes.length
    cdSize += cdh.length
  }
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, names.length, true)
  ev.setUint16(10, names.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const out = new Uint8Array(offset + cdSize + eocd.length)
  let pos = 0
  for (const part of localParts) { out.set(part, pos); pos += part.length }
  for (const part of cdParts) { out.set(part, pos); pos += part.length }
  out.set(eocd, pos)
  return out
}

function isPrefixParts(prefix: readonly string[], target: readonly string[]): boolean {
  if (prefix.length > target.length) return false
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] !== target[i]) return false
  }
  return true
}

export interface FolderEntryInput {
  relativePath: string
  size?: number
  readText: () => Promise<string>
}

export interface DiscoveredSkillFolder {
  key: string
  id: string
  title: string
  description: string
  folderName: string
  sourcePath: string
  files: Record<string, string>
  filePaths: string[]
  scriptCount: number
  skippedFiles: Array<{ path: string; reason: string }>
  totalChars: number
  totalBytes: number
  status: 'new' | 'conflict' | 'duplicate' | 'invalid'
  error: string | null
}

export async function discoverSkillFolders(
  entries: readonly FolderEntryInput[] | null | undefined,
  existingIds: Iterable<string> = new Set<string>(),
): Promise<{
  rootName: string
  skills: DiscoveredSkillFolder[]
  ignoredCount: number
  ignoredDirs: string[]
  nonSkillDirs: string[]
}> {
  const existingSet = existingIds instanceof Set ? existingIds : new Set(existingIds)
  const ignoredNames = new Set<string>()
  let ignoredCount = 0
  let rootName = ''
  const keptEntries: Array<{ parts: string[]; size: number; readText: () => Promise<string> }> = []

  for (const entry of entries ?? []) {
    const parts = splitNormalizedPath(entry.relativePath)
    if (parts.length === 0) continue
    if (rootName === '') rootName = parts[0] ?? ''
    const relativeInRoot = parts.slice(1).join('/')
    const ignored = relativeInRoot === '' ? null : matchedIgnoredSegment(relativeInRoot)
    if (ignored !== null) {
      ignoredCount += 1
      ignoredNames.add(ignored)
      continue
    }
    keptEntries.push({
      parts,
      size: Number(entry.size ?? 0),
      readText: entry.readText,
    })
  }

  const candidateMap = new Map<string, string[]>()
  for (const entry of keptEntries) {
    if (entry.parts[entry.parts.length - 1] !== 'SKILL.md') continue
    const dirParts = entry.parts.slice(0, -1)
    if (dirParts.length === 0) continue
    const key = dirParts.join('/')
    if (!candidateMap.has(key)) candidateMap.set(key, dirParts)
  }

  const sortedDirs = [...candidateMap.values()].sort((a, b) => (a.length - b.length) || a.join('/').localeCompare(b.join('/')))
  const skillDirs: string[][] = []
  for (const dirParts of sortedDirs) {
    if (skillDirs.some(parent => isPrefixParts(parent, dirParts))) continue
    skillDirs.push(dirParts)
  }

  const topChildDirs = new Set<string>()
  const rootHasSkill = skillDirs.some(dir => dir.length === 1)
  if (!rootHasSkill) {
    for (const entry of keptEntries) {
      const child = entry.parts[1]
      if (entry.parts.length >= 3 && child !== undefined) topChildDirs.add(child)
    }
  }
  const coveredTopChildren = new Set(skillDirs.filter(dir => dir.length >= 2).map(dir => dir[1] ?? ''))
  const nonSkillDirs = [...topChildDirs].filter(name => !coveredTopChildren.has(name)).sort()

  const seenIds = new Set<string>()
  const skills: DiscoveredSkillFolder[] = []

  for (const dirParts of skillDirs) {
    const files = Object.create(null) as Record<string, string>
    const skippedFiles: Array<{ path: string; reason: string }> = []
    let totalChars = 0
    let totalBytes = 0

    const matching = keptEntries
      .filter(entry => entry.parts.length > dirParts.length && isPrefixParts(dirParts, entry.parts))
      .sort((a, b) => a.parts.join('/').localeCompare(b.parts.join('/')))

    for (const entry of matching) {
      const relPath = entry.parts.slice(dirParts.length).join('/')
      if (!isValidSkillRelativePath(relPath)) {
        skippedFiles.push({ path: relPath, reason: 'invalid_path' })
        continue
      }
      if (entry.size > MAX_SKILL_FILE_BYTES) {
        skippedFiles.push({ path: relPath, reason: 'file_too_large' })
        continue
      }
      let text: string
      try {
        text = await entry.readText()
      } catch {
        skippedFiles.push({ path: relPath, reason: 'read_failed' })
        continue
      }
      if (text.includes('\0')) {
        skippedFiles.push({ path: relPath, reason: 'binary_file' })
        continue
      }
      files[relPath] = text
      totalChars += text.length
      totalBytes += entry.size
    }

    const folderName = dirParts[dirParts.length - 1] ?? ''
    const sourcePath = dirParts.length > 1 ? dirParts.slice(1).join('/') : folderName
    const skillMd = files['SKILL.md']
    const meta = parseSkillFrontmatter(skillMd ?? '')
    const id = deriveSkillId(meta.name, folderName)
    const rawTitle = meta.title || meta.heading || meta.name || folderName || id
    const title = String(rawTitle).trim().slice(0, 120)
    const description = typeof meta.description === 'string' ? meta.description.trim().slice(0, 500) : ''

    let status: DiscoveredSkillFolder['status'] = 'new'
    let error: string | null = null
    if (skillMd === undefined) {
      status = 'invalid'
      error = 'missing_skill_md'
    } else if (id === '') {
      status = 'invalid'
      error = 'invalid_id'
    } else if (totalChars > MAX_SKILL_TOTAL_CHARS) {
      status = 'invalid'
      error = 'skill_too_large'
    } else if (seenIds.has(id)) {
      status = 'duplicate'
      error = 'duplicate_id'
    } else {
      seenIds.add(id)
      if (existingSet.has(id)) status = 'conflict'
    }

    const filePaths = sortSkillFilePaths(Object.keys(files))
    const scriptCount = filePaths.filter(isScriptPath).length

    skills.push({
      key: dirParts.join('/'),
      id,
      title,
      description,
      folderName,
      sourcePath,
      files,
      filePaths,
      scriptCount,
      skippedFiles,
      totalChars,
      totalBytes,
      status,
      error,
    })
  }

  skills.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath))
  return {
    rootName,
    skills,
    ignoredCount,
    ignoredDirs: [...ignoredNames].sort(),
    nonSkillDirs,
  }
}

export function chunkSkillBatch<T>(
  items: readonly T[],
  { maxItems = 50, maxPayloadBytes = 8_000_000 }: { maxItems?: number; maxPayloadBytes?: number } = {},
): T[][] {
  const chunks: T[][] = []
  let current: T[] = []
  let currentBytes = 0

  for (const item of items) {
    const itemBytes = utf8Encoder.encode(JSON.stringify(item)).byteLength + 64
    if (current.length > 0 && (current.length >= maxItems || currentBytes + itemBytes > maxPayloadBytes)) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(item)
    currentBytes += itemBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}
