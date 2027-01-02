import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { cp, lstat, mkdir, open, readdir, readlink, realpath, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGunzip, inflateRawSync } from 'node:zlib'
import { writeAtomicFile } from '../atomic-file.ts'
import { resolvePythonExecutable, sanitizeSubprocessEnv } from './env-utils.ts'

const execFileAsync = promisify(execFile)
const MAX_CUSTOM_RUNTIME_BYTES = 2 * 1024 * 1024 * 1024
const CUSTOM_RUNTIME_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/u
const CUSTOM_RUNTIME_SHA256_RE = /^[0-9a-f]{64}$/iu
const MAX_EXTRACTED_FILES = 100_000
const MAX_EXTRACTED_BYTES = 4 * 1024 * 1024 * 1024
const MAX_ZIP_SYMLINK_TARGET_BYTES = 16 * 1024

export function assertSafeArchiveEntries(entries: readonly string[]): void {
  if (entries.length > MAX_EXTRACTED_FILES) {
    throw new Error(`archive exceeds maximum entry count (${String(MAX_EXTRACTED_FILES)})`)
  }
  for (const rawEntry of entries) {
    const entry = rawEntry.replace(/\r$/u, '')
    if (entry === '') continue
    if (entry.includes('\0')) {
      throw new Error(`unsafe archive entry contains NUL byte: ${JSON.stringify(entry)}`)
    }
    if (entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/u.test(entry)) {
      throw new Error(`unsafe archive entry uses absolute path: ${entry}`)
    }
    const segments = entry.split(/[/\\]/u)
    if (segments.some((segment) => segment === '..')) {
      throw new Error(`unsafe archive entry escapes target directory: ${entry}`)
    }
  }
}

export function assertSafeExtractedTree(rootDir: string): void {
  const canonicalRoot = realpathSync(rootDir)
  const stack: string[] = [canonicalRoot]
  let entryCount = 0
  let totalBytes = 0
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) continue
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      entryCount += 1
      if (entryCount > MAX_EXTRACTED_FILES) {
        throw new Error(`extracted runtime exceeds maximum entry count (${String(MAX_EXTRACTED_FILES)})`)
      }
      const fullPath = join(current, entry.name)
      const st = lstatSync(fullPath)
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(fullPath)
        const resolvedTarget = isAbsolute(linkTarget)
          ? resolve(linkTarget)
          : resolve(dirname(fullPath), linkTarget)
        let canonicalTarget = resolvedTarget
        try {
          canonicalTarget = realpathSync(fullPath)
        } catch (_brokenSymlink) {
          // broken symlink: still validate lexical resolved target
        }
        const rel = relative(canonicalRoot, canonicalTarget)
        if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
          throw new Error(`unsafe symlink in extracted runtime escapes staging directory: ${entry.name} -> ${linkTarget}`)
        }
        continue
      }
      if (st.isDirectory()) {
        stack.push(fullPath)
        continue
      }
      totalBytes += st.size
      if (totalBytes > MAX_EXTRACTED_BYTES) {
        throw new Error(`extracted runtime exceeds maximum total size (${String(MAX_EXTRACTED_BYTES)} bytes)`)
      }
    }
  }
}

export function isZipArchiveUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname.toLowerCase().endsWith('.zip')
  } catch {
    return (rawUrl.split(/[?#]/u, 1)[0] ?? '').toLowerCase().endsWith('.zip')
  }
}

export async function assertSafeExtractedTreeAsync(rootDir: string): Promise<void> {
  const canonicalRoot = await realpath(rootDir)
  const stack: string[] = [canonicalRoot]
  let fileCount = 0
  let totalBytes = 0
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) continue
    for (const entry of await readdir(current, { withFileTypes: true })) {
      fileCount += 1
      if (fileCount > MAX_EXTRACTED_FILES) {
        throw new Error(`extracted runtime exceeds maximum file count (${String(MAX_EXTRACTED_FILES)})`)
      }
      const fullPath = join(current, entry.name)
      const st = await lstat(fullPath)
      if (st.isSymbolicLink()) {
        const linkTarget = await readlink(fullPath)
        const resolvedTarget = isAbsolute(linkTarget)
          ? resolve(linkTarget)
          : resolve(dirname(fullPath), linkTarget)
        let canonicalTarget = resolvedTarget
        try {
          canonicalTarget = await realpath(fullPath)
        } catch (_brokenSymlink) {
          // broken symlink: still validate lexical resolved target
        }
        const rel = relative(canonicalRoot, canonicalTarget)
        if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
          throw new Error(`unsafe symlink in extracted runtime escapes staging directory: ${entry.name} -> ${linkTarget}`)
        }
        continue
      }
      if (st.isDirectory()) {
        stack.push(fullPath)
        continue
      }
      totalBytes += st.size
      if (totalBytes > MAX_EXTRACTED_BYTES) {
        throw new Error(`extracted runtime exceeds maximum total size (${String(MAX_EXTRACTED_BYTES)} bytes)`)
      }
    }
  }
}

export interface ArchiveEntryMetadata {
  readonly path: string
  readonly kind: 'file' | 'dir' | 'symlink' | 'hardlink' | 'other'
  readonly size?: number
  readonly linkTarget?: string
}

function normalizeArchiveEntryPath(rawPath: string): string {
  let normalized = rawPath.replace(/\r$/u, '').replaceAll('\\', '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  normalized = normalized.replace(/\/+$/u, '')
  return normalized
}

export function assertSafeArchiveMetadata(entries: readonly ArchiveEntryMetadata[]): void {
  if (entries.length > MAX_EXTRACTED_FILES) {
    throw new Error(`archive exceeds maximum entry count (${String(MAX_EXTRACTED_FILES)})`)
  }
  let totalBytes = 0
  const symlinkPaths = new Set<string>()
  const normalizedPaths: string[] = []

  for (const entry of entries) {
    const raw = entry.path.replace(/\r$/u, '')
    if (raw === '' || raw === '.' || raw === './') continue
    assertSafeArchiveEntries([raw])
    const norm = normalizeArchiveEntryPath(raw)
    if (norm === '' || norm === '.') continue

    if (entry.kind === 'hardlink') {
      throw new Error(`unsafe hardlink entry in archive: ${norm}`)
    }
    if (entry.kind === 'other') {
      throw new Error(`unsupported special entry in archive: ${norm}`)
    }
    if (entry.size !== undefined && entry.size > 0) {
      totalBytes += entry.size
      if (totalBytes > MAX_EXTRACTED_BYTES) {
        throw new Error(`archive exceeds maximum extracted size (${String(MAX_EXTRACTED_BYTES)} bytes)`)
      }
    }
    if (entry.kind === 'symlink') {
      const target = entry.linkTarget ?? ''
      if (target === '' || target.includes('\0')) {
        throw new Error(`unsafe empty or malformed symlink target in archive: ${norm}`)
      }
      if (target.startsWith('/') || target.startsWith('\\') || /^[a-zA-Z]:/u.test(target)) {
        throw new Error(`unsafe absolute symlink target in archive: ${norm} -> ${target}`)
      }
      const entryDir = posix.dirname(norm)
      const resolved = posix.normalize(entryDir === '.' ? target.replaceAll('\\', '/') : `${entryDir}/${target.replaceAll('\\', '/')}`)
      if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
        throw new Error(`unsafe symlink target escapes staging directory: ${norm} -> ${target}`)
      }
      symlinkPaths.add(norm)
    }
    normalizedPaths.push(norm)
  }

  if (symlinkPaths.size > 0) {
    for (const norm of normalizedPaths) {
      const parts = norm.split('/')
      let prefix = ''
      for (let i = 0; i < parts.length - 1; i += 1) {
        const part = parts[i]
        if (part === undefined || part === '') continue
        prefix = prefix === '' ? part : `${prefix}/${part}`
        if (symlinkPaths.has(prefix)) {
          throw new Error(`unsafe archive entry traverses symlink parent "${prefix}": ${norm}`)
        }
      }
    }
  }
}

function readTarString(buf: Buffer, offset: number, length: number): string {
  let end = offset
  const limit = offset + length
  while (end < limit && buf[end] !== 0) end += 1
  return buf.subarray(offset, end).toString('utf8')
}

function parseTarSize(buf: Buffer, offset: number, length: number): number {
  const first = buf[offset] ?? 0
  if ((first & 0x80) !== 0) {
    let val = 0
    for (let i = 1; i < length; i += 1) {
      val = val * 256 + (buf[offset + i] ?? 0)
    }
    return val
  }
  const raw = readTarString(buf, offset, length).trim()
  if (raw === '') return 0
  const parsed = Number.parseInt(raw, 8)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`invalid tar entry size: ${raw}`)
  }
  return parsed
}

function parsePaxRecords(raw: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let pos = 0
  while (pos < raw.length) {
    const spaceIdx = raw.indexOf(0x20, pos)
    if (spaceIdx < 0) break
    const lenText = raw.subarray(pos, spaceIdx).toString('ascii')
    if (!/^\d+$/u.test(lenText)) break
    const len = Number.parseInt(lenText, 10)
    if (!Number.isSafeInteger(len) || len <= spaceIdx - pos + 1 || pos + len > raw.length) break
    let recordEnd = pos + len
    if (recordEnd > spaceIdx + 1 && raw[recordEnd - 1] === 0x0a) recordEnd -= 1
    const record = raw.subarray(spaceIdx + 1, recordEnd)
    const eqIdx = record.indexOf(0x3d)
    if (eqIdx > 0) {
      out[record.subarray(0, eqIdx).toString('utf8')] = record.subarray(eqIdx + 1).toString('utf8')
    }
    pos += len
  }
  return out
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false
  }
  return true
}

function trimTrailingNullBytes(buf: Buffer): Buffer {
  let end = buf.length
  while (end > 0 && buf[end - 1] === 0) end -= 1
  return end === buf.length ? buf : buf.subarray(0, end)
}

async function inspectTarGzArchiveMetadata(archiveFile: string): Promise<ArchiveEntryMetadata[]> {
  const entries: ArchiveEntryMetadata[] = []
  const source = createReadStream(archiveFile)
  const gunzip = createGunzip()
  source.on('error', (err) => {
    gunzip.destroy(err)
  })
  source.pipe(gunzip)
  let pending = Buffer.alloc(0)
  let skipBytes = 0
  let captureKind: 'L' | 'K' | 'x' | 'g' | undefined
  let captureRemaining = 0
  let capturePadding = 0
  const captureChunks: Buffer[] = []
  let nextLongName: string | undefined
  let nextLongLink: string | undefined
  let nextPax: Record<string, string> | undefined
  let globalPax: Record<string, string> = {}
  let consecutiveZeroBlocks = 0

  const finishCapture = (): void => {
    const rawBuf = trimTrailingNullBytes(Buffer.concat(captureChunks))
    captureChunks.length = 0
    if (captureKind === 'L') nextLongName = rawBuf.toString('utf8')
    else if (captureKind === 'K') nextLongLink = rawBuf.toString('utf8')
    else if (captureKind === 'x') nextPax = { ...(nextPax ?? {}), ...parsePaxRecords(rawBuf) }
    else if (captureKind === 'g') globalPax = { ...globalPax, ...parsePaxRecords(rawBuf) }
    captureKind = undefined
    skipBytes = capturePadding
    capturePadding = 0
  }

  try {
    for await (const rawChunk of gunzip) {
      let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array)
      if (pending.length > 0) {
        chunk = Buffer.concat([pending, chunk])
        pending = Buffer.alloc(0)
      }
      let offset = 0
      while (offset < chunk.length) {
        if (captureKind !== undefined) {
          if (captureRemaining > 0) {
            const take = Math.min(captureRemaining, chunk.length - offset)
            captureChunks.push(chunk.subarray(offset, offset + take))
            offset += take
            captureRemaining -= take
            if (captureRemaining === 0) finishCapture()
            continue
          }
          if (capturePadding > 0) {
            const drop = Math.min(capturePadding, chunk.length - offset)
            offset += drop
            capturePadding -= drop
            continue
          }
        }
        if (skipBytes > 0) {
          const drop = Math.min(skipBytes, chunk.length - offset)
          offset += drop
          skipBytes -= drop
          continue
        }
        if (chunk.length - offset < 512) {
          pending = Buffer.from(chunk.subarray(offset))
          break
        }
        const header = chunk.subarray(offset, offset + 512)
        offset += 512
        if (isZeroBlock(header)) {
          consecutiveZeroBlocks += 1
          if (consecutiveZeroBlocks >= 2) break
          continue
        }
        consecutiveZeroBlocks = 0
        const typeByte = header[156] ?? 0
        const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
        const headerSize = parseTarSize(header, 124, 12)
        const paddedSize = Math.ceil(headerSize / 512) * 512
        if (typeFlag === 'L' || typeFlag === 'K' || typeFlag === 'x' || typeFlag === 'g') {
          if (headerSize > 1024 * 1024) {
            throw new Error(`tar metadata header exceeds size limit (${String(headerSize)} bytes)`)
          }
          captureKind = typeFlag
          captureRemaining = headerSize
          capturePadding = paddedSize - headerSize
          if (captureRemaining === 0) finishCapture()
          continue
        }

        const pax = nextPax !== undefined ? { ...globalPax, ...nextPax } : globalPax
        const rawName = readTarString(header, 0, 100)
        const rawPrefix = readTarString(header, 345, 155)
        const basePath = rawPrefix !== '' ? `${rawPrefix}/${rawName}` : rawName
        const entryPath = pax['path'] ?? nextLongName ?? basePath
        const linkTarget = pax['linkpath'] ?? nextLongLink ?? readTarString(header, 157, 100)
        let effectiveSize = headerSize
        if (pax['size'] !== undefined) {
          if (!/^\d+$/u.test(pax['size'])) {
            throw new Error(`invalid pax entry size: ${pax['size']}`)
          }
          effectiveSize = Number.parseInt(pax['size'], 10)
          if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0) {
            throw new Error(`invalid pax entry size: ${pax['size']}`)
          }
        }
        nextLongName = undefined
        nextLongLink = undefined
        nextPax = undefined

        const kind: ArchiveEntryMetadata['kind'] = typeFlag === '0' || typeFlag === '7'
          ? 'file'
          : typeFlag === '5'
            ? 'dir'
            : typeFlag === '2'
              ? 'symlink'
              : typeFlag === '1'
                ? 'hardlink'
                : 'other'
        entries.push({
          path: entryPath,
          kind,
          size: effectiveSize,
          ...(kind === 'symlink' || kind === 'hardlink' ? { linkTarget } : {}),
        })
        if (entries.length > MAX_EXTRACTED_FILES) {
          throw new Error(`archive exceeds maximum entry count (${String(MAX_EXTRACTED_FILES)})`)
        }
        skipBytes = effectiveSize > 0 ? Math.ceil(effectiveSize / 512) * 512 : 0
      }
      if (consecutiveZeroBlocks >= 2) break
    }
    return entries
  } finally {
    source.destroy()
    gunzip.destroy()
  }
}

export async function inspectZipArchiveMetadata(archiveFile: string): Promise<ArchiveEntryMetadata[]> {
  const handle = await open(archiveFile, 'r')
  const readExact = async (length: number, position: number, label: string): Promise<Buffer> => {
    if (length === 0) return Buffer.alloc(0)
    const buf = Buffer.alloc(length)
    let totalRead = 0
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, position + totalRead)
      if (bytesRead <= 0) {
        throw new Error(`invalid zip archive: unexpected EOF while reading ${label}`)
      }
      totalRead += bytesRead
    }
    return buf
  }
  try {
    const fileStat = await handle.stat()
    const fileSize = fileStat.size
    if (fileSize < 22) throw new Error('invalid zip archive: file too small')
    const tailLen = Math.min(fileSize, 65_557)
    const tail = await readExact(tailLen, fileSize - tailLen, 'EOCD tail')
    let eocdPos = -1
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocdPos = i
        break
      }
    }
    if (eocdPos < 0) throw new Error('invalid zip archive: missing end of central directory')
    let cdSize = tail.readUInt32LE(eocdPos + 12)
    let cdOffset = tail.readUInt32LE(eocdPos + 16)
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorPos = eocdPos - 20
      if (locatorPos < 0 || tail.readUInt32LE(locatorPos) !== 0x07064b50) {
        throw new Error('invalid zip64 archive: missing zip64 EOCD locator')
      }
      const zip64EocdOffsetBig = tail.readBigUInt64LE(locatorPos + 8)
      if (zip64EocdOffsetBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('invalid zip64 archive: zip64 EOCD offset out of range')
      }
      const zip64EocdOffset = Number(zip64EocdOffsetBig)
      if (zip64EocdOffset < 0 || zip64EocdOffset + 56 > fileSize) {
        throw new Error('invalid zip64 archive: zip64 EOCD offset out of bounds')
      }
      const zip64Header = await readExact(56, zip64EocdOffset, 'zip64 EOCD header')
      if (zip64Header.readUInt32LE(0) !== 0x06064b50) {
        throw new Error('invalid zip64 archive: invalid zip64 EOCD header')
      }
      const cdSizeBig = zip64Header.readBigUInt64LE(40)
      const cdOffsetBig = zip64Header.readBigUInt64LE(48)
      if (cdSizeBig > BigInt(Number.MAX_SAFE_INTEGER) || cdOffsetBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('invalid zip64 archive: central directory bounds out of range')
      }
      cdSize = Number(cdSizeBig)
      cdOffset = Number(cdOffsetBig)
    }
    if (cdSize > 64 * 1024 * 1024 || cdOffset < 0 || cdOffset + cdSize > fileSize) {
      throw new Error('invalid zip archive: central directory bounds out of range')
    }
    const cdBuf = await readExact(cdSize, cdOffset, 'central directory')
    const entries: ArchiveEntryMetadata[] = []
    let pos = 0
    while (pos + 46 <= cdBuf.length) {
      if (cdBuf.readUInt32LE(pos) !== 0x02014b50) break
      const method = cdBuf.readUInt16LE(pos + 10)
      const compressedSize = cdBuf.readUInt32LE(pos + 20)
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24)
      const nameLen = cdBuf.readUInt16LE(pos + 28)
      const extraLen = cdBuf.readUInt16LE(pos + 30)
      const commentLen = cdBuf.readUInt16LE(pos + 32)
      const externalAttr = cdBuf.readUInt32LE(pos + 38)
      const localHeaderOffset = cdBuf.readUInt32LE(pos + 42)
      if (pos + 46 + nameLen + extraLen + commentLen > cdBuf.length) {
        throw new Error('invalid zip archive: truncated central directory entry')
      }
      const name = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
      pos += 46 + nameLen + extraLen + commentLen
      const unixType = (externalAttr >>> 16) & 0o170000
      if (unixType === 0o120000) {
        if (compressedSize > 4096 || localHeaderOffset + 30 > fileSize) {
          throw new Error(`unsafe zip symlink entry: ${name}`)
        }
        const localHeader = await readExact(30, localHeaderOffset, 'symlink local header')
        if (localHeader.readUInt32LE(0) !== 0x04034b50) {
          throw new Error(`invalid zip local header for symlink: ${name}`)
        }
        const localNameLen = localHeader.readUInt16LE(26)
        const localExtraLen = localHeader.readUInt16LE(28)
        const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen
        if (dataOffset + compressedSize > fileSize) {
          throw new Error(`truncated zip symlink target: ${name}`)
        }
        const rawData = await readExact(compressedSize, dataOffset, 'symlink target data')
        const targetBuf = method === 0
          ? rawData
          : method === 8
            ? inflateRawSync(rawData, { maxOutputLength: MAX_ZIP_SYMLINK_TARGET_BYTES })
            : undefined
        if (targetBuf === undefined) {
          throw new Error(`unsupported zip symlink compression method: ${name}`)
        }
        entries.push({ path: name, kind: 'symlink', size: uncompressedSize, linkTarget: targetBuf.toString('utf8') })
      } else if (name.endsWith('/')) {
        entries.push({ path: name, kind: 'dir', size: 0 })
      } else {
        entries.push({ path: name, kind: 'file', size: uncompressedSize })
      }
      if (entries.length > MAX_EXTRACTED_FILES) {
        throw new Error(`archive exceeds maximum entry count (${String(MAX_EXTRACTED_FILES)})`)
      }
    }
    return entries
  } finally {
    await handle.close()
  }
}

export async function installEnterpriseCustomRuntime(options: {
  clientHome: string
  version: string
  url: string
  sha256: string
  fetchFn?: typeof fetch
}): Promise<{ dir: string; version: string }> {
  if (!CUSTOM_RUNTIME_VERSION_RE.test(options.version) || options.version === '.' || options.version === '..') {
    throw new Error(`invalid custom agent runtime version: ${options.version}`)
  }
  if (!CUSTOM_RUNTIME_SHA256_RE.test(options.sha256)) {
    throw new Error(`invalid custom agent runtime sha256: ${options.sha256}`)
  }
  const shortSha = options.sha256.slice(0, 12).toLowerCase()
  const dirName = options.version.toLowerCase() === shortSha ? shortSha : `${options.version}-${shortSha}`
  const runtimesDir = resolve(options.clientHome, 'runtimes')
  const customAgentRoot = resolve(runtimesDir, 'custom-agent')
  const targetDir = resolve(customAgentRoot, dirName)
  const relTarget = relative(customAgentRoot, targetDir)
  if (relTarget === '' || relTarget === '..' || relTarget.startsWith(`..${sep}`) || relTarget.startsWith('../') || isAbsolute(relTarget)) {
    throw new Error(`invalid custom agent runtime target directory: ${options.version}`)
  }
  if (existsSync(join(targetDir, 'runtime.json')) && existsSync(resolvePythonExecutable(targetDir))) {
    writeActiveCustomRuntime(options.clientHome, targetDir, options.version, options.sha256)
    return { dir: targetDir, version: options.version }
  }

  const runId = randomUUID()
  const stagingDir = join(customAgentRoot, `.staging-${dirName}-${runId}`)
  const archiveFile = join(runtimesDir, `custom-${runId}.archive`)
  await mkdir(customAgentRoot, { recursive: true })
  await rm(stagingDir, { recursive: true, force: true })
  await mkdir(stagingDir, { recursive: true })

  try {
    const fetcher = options.fetchFn ?? fetch
    const response = await fetcher(options.url, { signal: AbortSignal.timeout(300_000) })
    if (!response.ok || response.body === null) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`custom agent runtime download failed: HTTP ${String(response.status)}`)
    }
    const hasher = createHash('sha256')
    let totalBytes = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.length
        if (totalBytes > MAX_CUSTOM_RUNTIME_BYTES) {
          callback(new Error('custom agent runtime archive exceeds size limit'))
          return
        }
        hasher.update(chunk)
        callback(null, chunk)
      },
    })
    await pipeline(
      Readable.fromWeb(response.body as never),
      meter,
      createWriteStream(archiveFile, { flags: 'wx', mode: 0o600 }),
    )
    const actualSha = hasher.digest('hex')
    if (actualSha !== options.sha256.toLowerCase()) {
      throw new Error(`custom agent runtime SHA-256 mismatch: expected ${options.sha256}, got ${actualSha}`)
    }

    const execOpts = {
      env: sanitizeSubprocessEnv(process.env),
      encoding: 'utf8' as const,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 300_000,
      windowsHide: true,
    }
    if (isZipArchiveUrl(options.url)) {
      const zipEntries = await inspectZipArchiveMetadata(archiveFile)
      assertSafeArchiveMetadata(zipEntries)
      await execFileAsync(
        process.platform === 'win32' ? 'tar.exe' : 'unzip',
        process.platform === 'win32' ? ['-xf', archiveFile, '-C', stagingDir] : ['-q', archiveFile, '-d', stagingDir],
        execOpts,
      )
    } else {
      const tarEntries = await inspectTarGzArchiveMetadata(archiveFile)
      assertSafeArchiveMetadata(tarEntries)
      await execFileAsync(
        'tar',
        process.platform === 'win32' ? ['-xzf', archiveFile, '-C', stagingDir] : ['--no-same-owner', '-xzf', archiveFile, '-C', stagingDir],
        execOpts,
      )
    }
    await assertSafeExtractedTreeAsync(stagingDir)
    const nested = join(stagingDir, 'primary-runtime')
    const resolvedRoot = existsSync(join(nested, 'runtime.json')) ? nested : stagingDir
    if (!existsSync(join(resolvedRoot, 'runtime.json'))) {
      throw new Error('custom agent runtime archive lacks runtime.json')
    }
    await rm(targetDir, { recursive: true, force: true })
    await mkdir(customAgentRoot, { recursive: true })
    try {
      await rename(resolvedRoot, targetDir)
    } catch {
      const copyStaging = join(customAgentRoot, `.copy-${dirName}-${runId}`)
      await rm(copyStaging, { recursive: true, force: true })
      try {
        await cp(resolvedRoot, copyStaging, { recursive: true, force: true, verbatimSymlinks: true })
        await rename(copyStaging, targetDir)
      } catch (copyError) {
        await rm(copyStaging, { recursive: true, force: true }).catch(() => undefined)
        throw copyError
      }
      await rm(resolvedRoot, { recursive: true, force: true }).catch(() => undefined)
    }
    writeActiveCustomRuntime(options.clientHome, targetDir, options.version, options.sha256)
    return { dir: targetDir, version: options.version }
  } finally {
    await rm(archiveFile, { force: true }).catch(() => undefined)
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function writeActiveCustomRuntime(clientHome: string, dir: string, version: string, sha256: string): void {
  const customRoot = join(clientHome, 'runtimes', 'custom-agent')
  writeAtomicFile(
    join(customRoot, 'active.json'),
    `${JSON.stringify({ dir, version, sha256: sha256.toLowerCase() }, null, 2)}\n`,
  )
}
