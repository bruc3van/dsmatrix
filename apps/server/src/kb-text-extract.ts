/**
 * Pure Node text extraction for enterprise knowledge base full-text indexing.
 * Extracts bounded UTF-8 text from plain-text/code files and lightweight
 * Office OpenXML archives (.docx, .xlsx, .pptx) without external dependencies.
 * Always executes outside database transactions and fails soft to empty string.
 * @module @dsmatrix/server/kb-text-extract
 */

import { open, stat, type FileHandle } from 'node:fs/promises'
import { extname } from 'node:path'
import { promisify } from 'node:util'
import { inflateRaw } from 'node:zlib'

const inflateRawAsync = promisify(inflateRaw)

export const MAX_SEARCH_BODY_BYTES = 512 * 1024
const MAX_OPENXML_ENTRIES = 2000
const MAX_OPENXML_CD_BYTES = 4 * 1024 * 1024
const MAX_OPENXML_UNCOMPRESSED_TOTAL = 4 * 1024 * 1024
const MAX_OPENXML_ENTRY_BYTES = 2 * 1024 * 1024

const EOCD_SIG = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc', '.org',
  '.csv', '.tsv', '.json', '.jsonc', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env', '.properties', '.log',
  '.xml', '.html', '.htm', '.xhtml', '.svg',
  '.sql', '.graphql', '.gql', '.proto',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.py', '.pyi', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx',
  '.java', '.kt', '.kts', '.scala', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.cs', '.rb', '.php', '.swift', '.dart', '.lua', '.r',
  '.vue', '.svelte', '.css', '.scss', '.sass', '.less', '.dockerfile', '.makefile',
])

const OPENXML_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx'])

function isValidXmlCodePoint(code: number): boolean {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/g, (_match, hex, dec, named) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16)
      return isValidXmlCodePoint(code) ? String.fromCodePoint(code) : ' '
    }
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10)
      return isValidXmlCodePoint(code) ? String.fromCodePoint(code) : ' '
    }
    switch (named) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      case 'nbsp': return ' '
      default: return ' '
    }
  })
}

const BLOCK_BREAK_CLOSE_TAGS = new Set(['w:p', 'w:tr', 'p', 'tr', 'a:p', 'row', 'si', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'div'])
const CELL_SPACE_CLOSE_TAGS = new Set(['w:tc', 'tc', 'td', 'th', 'c', 'v'])
const BREAK_OPEN_TAGS = new Set(['w:br', 'a:br', 'br'])
const TAB_OPEN_TAGS = new Set(['w:tab', 'a:tab'])

function stripXmlToText(xml: string): string {
  const out: string[] = []
  const len = xml.length
  let i = 0
  while (i < len) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) {
      out.push(xml.slice(i))
      break
    }
    if (lt > i) out.push(xml.slice(i, lt))
    let gt = -1
    let nextLt = -1
    for (let j = lt + 1; j < len; j += 1) {
      const ch = xml.charCodeAt(j)
      if (ch === 62) { gt = j; break }
      if (ch === 60) { nextLt = j; break }
    }
    if (gt < 0) {
      if (nextLt < 0) {
        out.push(xml.slice(lt))
        break
      }
      out.push(xml.slice(lt, nextLt))
      i = nextLt
      continue
    }
    const tagContent = xml.slice(lt + 1, gt).trim()
    if (tagContent !== '') {
      const isClosing = tagContent.startsWith('/')
      const nameStart = isClosing ? 1 : 0
      let nameEnd = nameStart
      while (nameEnd < tagContent.length) {
        const code = tagContent.charCodeAt(nameEnd)
        if (code <= 32 || code === 47) break
        nameEnd += 1
      }
      const tagName = tagContent.slice(nameStart, nameEnd).toLowerCase()
      if (isClosing) {
        if (BLOCK_BREAK_CLOSE_TAGS.has(tagName)) out.push('\n')
        else if (CELL_SPACE_CLOSE_TAGS.has(tagName)) out.push(' ')
      } else if (BREAK_OPEN_TAGS.has(tagName)) {
        out.push('\n')
      } else if (TAB_OPEN_TAGS.has(tagName)) {
        out.push(' ')
      }
    }
    i = gt + 1
  }
  return decodeXmlEntities(out.join(''))
    .replace(/[ \t\r]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function stripIncompleteTrailingUtf8(buf: Buffer): Buffer {
  let leadIdx = buf.length
  let cont = 0
  while (leadIdx > 0 && cont < 3 && ((buf[leadIdx - 1] ?? 0) & 0xc0) === 0x80) {
    leadIdx -= 1
    cont += 1
  }
  if (leadIdx > 0) {
    const lead = buf[leadIdx - 1] ?? 0
    const seqLen = (lead & 0x80) === 0 ? 1
      : (lead & 0xe0) === 0xc0 ? 2
        : (lead & 0xf0) === 0xe0 ? 3
          : (lead & 0xf8) === 0xf0 ? 4
            : 0
    if (seqLen > 1 && cont + 1 < seqLen) {
      return buf.subarray(0, leadIdx - 1)
    }
  }
  return buf
}

function truncateUtf8(text: string, maxBytes: number): string {
  const cleaned = text.split('\0').join('').trim()
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) return cleaned
  const buf = Buffer.from(cleaned, 'utf8').subarray(0, maxBytes)
  return stripIncompleteTrailingUtf8(buf).toString('utf8').trim()
}

function wantsOpenXmlEntry(ext: string, entryName: string): boolean {
  const lower = entryName.toLowerCase()
  if (ext === '.docx') {
    return lower === 'word/document.xml'
      || /^word\/(?:header|footer)\d+\.xml$/.test(lower)
      || lower === 'word/footnotes.xml'
      || lower === 'word/comments.xml'
  }
  if (ext === '.xlsx') {
    return lower === 'xl/sharedstrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(lower)
  }
  if (ext === '.pptx') {
    return /^ppt\/slides\/slide\d+\.xml$/.test(lower) || /^ppt\/notesslides\/notesslide\d+\.xml$/.test(lower)
  }
  return false
}

interface RandomAccessReader {
  readonly size: number
  readSlice(offset: number, length: number): Promise<Buffer>
}

async function readHandleSlice(fh: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.alloc(length)
  let pos = 0
  while (pos < length) {
    const { bytesRead } = await fh.read(buf, pos, length - pos, offset + pos)
    if (bytesRead === 0) break
    pos += bytesRead
  }
  return buf.subarray(0, pos)
}

function toSafeZipInt(value: bigint): number | undefined {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
  return Number(value)
}

function parseZip64ExtraField(
  extraBuf: Buffer,
  needUncomp: boolean,
  needComp: boolean,
  needLfhOff: boolean,
): { uncompSize?: number; compSize?: number; lfhOff?: number } | undefined {
  let cursor = 0
  while (cursor + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(cursor)
    const dataSize = extraBuf.readUInt16LE(cursor + 2)
    const fieldStart = cursor + 4
    const fieldEnd = fieldStart + dataSize
    if (fieldEnd > extraBuf.length) return undefined
    if (headerId === 0x0001) {
      let off = fieldStart
      const out: { uncompSize?: number; compSize?: number; lfhOff?: number } = {}
      if (needUncomp) {
        if (off + 8 > fieldEnd) return undefined
        const parsed = toSafeZipInt(extraBuf.readBigUInt64LE(off))
        if (parsed === undefined) return undefined
        out.uncompSize = parsed
        off += 8
      }
      if (needComp) {
        if (off + 8 > fieldEnd) return undefined
        const parsed = toSafeZipInt(extraBuf.readBigUInt64LE(off))
        if (parsed === undefined) return undefined
        out.compSize = parsed
        off += 8
      }
      if (needLfhOff) {
        if (off + 8 > fieldEnd) return undefined
        const parsed = toSafeZipInt(extraBuf.readBigUInt64LE(off))
        if (parsed === undefined) return undefined
        out.lfhOff = parsed
      }
      return out
    }
    cursor = fieldEnd
  }
  return undefined
}

async function extractOpenXmlFromReader(reader: RandomAccessReader, ext: string): Promise<string> {
  const totalSize = reader.size
  if (totalSize < 22) return ''

  const tailLen = Math.min(totalSize, 65_557)
  const tailStart = totalSize - tailLen
  const tailBuf = await reader.readSlice(tailStart, tailLen)
  if (tailBuf.length < 22) return ''

  let eocdRel = -1
  for (let i = tailBuf.length - 22; i >= 0; i -= 1) {
    if (tailBuf.readUInt32LE(i) === EOCD_SIG && tailStart + i + 22 + tailBuf.readUInt16LE(i + 20) === totalSize) {
      eocdRel = i
      break
    }
  }
  if (eocdRel < 0) return ''
  const eocdAbs = tailStart + eocdRel

  let diskNo = tailBuf.readUInt16LE(eocdRel + 4)
  let cdDiskNo = tailBuf.readUInt16LE(eocdRel + 6)
  let totalEntries = tailBuf.readUInt16LE(eocdRel + 10)
  let cdSize = tailBuf.readUInt32LE(eocdRel + 12)
  let cdOffset = tailBuf.readUInt32LE(eocdRel + 16)

  if (diskNo === 0xffff || cdDiskNo === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    if (eocdAbs < 20) return ''
    const locatorBuf = await reader.readSlice(eocdAbs - 20, 20)
    if (locatorBuf.length < 20 || locatorBuf.readUInt32LE(0) !== ZIP64_EOCD_LOCATOR_SIG) return ''
    if (locatorBuf.readUInt32LE(4) !== 0 || locatorBuf.readUInt32LE(16) > 1) return ''
    const eocd64Offset = toSafeZipInt(locatorBuf.readBigUInt64LE(8))
    if (eocd64Offset === undefined || eocd64Offset + 56 > eocdAbs - 20) return ''
    const eocd64Buf = await reader.readSlice(eocd64Offset, 56)
    if (eocd64Buf.length < 56 || eocd64Buf.readUInt32LE(0) !== ZIP64_EOCD_SIG) return ''
    diskNo = eocd64Buf.readUInt32LE(16)
    cdDiskNo = eocd64Buf.readUInt32LE(20)
    const entries64 = toSafeZipInt(eocd64Buf.readBigUInt64LE(32))
    const cdSize64 = toSafeZipInt(eocd64Buf.readBigUInt64LE(40))
    const cdOffset64 = toSafeZipInt(eocd64Buf.readBigUInt64LE(48))
    if (entries64 === undefined || cdSize64 === undefined || cdOffset64 === undefined) return ''
    totalEntries = entries64
    cdSize = cdSize64
    cdOffset = cdOffset64
  }
  if (diskNo !== 0 || cdDiskNo !== 0) return ''
  if (totalEntries > MAX_OPENXML_ENTRIES || cdSize > MAX_OPENXML_CD_BYTES || cdOffset + cdSize > totalSize) return ''

  const cdBuf = await reader.readSlice(cdOffset, cdSize)
  if (cdBuf.length < cdSize) return ''

  const matched: Array<{ name: string; method: number; compSize: number; uncompSize: number; lfhOff: number }> = []
  let pos = 0
  for (let idx = 0; idx < totalEntries && pos + 46 <= cdSize; idx += 1) {
    if (cdBuf.readUInt32LE(pos) !== CD_SIG) return ''
    const flags = cdBuf.readUInt16LE(pos + 8)
    const method = cdBuf.readUInt16LE(pos + 10)
    let compSize = cdBuf.readUInt32LE(pos + 20)
    let uncompSize = cdBuf.readUInt32LE(pos + 24)
    const nameLen = cdBuf.readUInt16LE(pos + 28)
    const extraLen = cdBuf.readUInt16LE(pos + 30)
    const commentLen = cdBuf.readUInt16LE(pos + 32)
    let lfhOff = cdBuf.readUInt32LE(pos + 42)
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdSize) return ''
    if ((flags & 0x0001) === 0) {
      const nameBuf = cdBuf.subarray(pos + 46, pos + 46 + nameLen)
      const name = (flags & 0x0800) !== 0 ? nameBuf.toString('utf8') : nameBuf.toString('latin1')
      if (wantsOpenXmlEntry(ext, name)) {
        const needUncomp = uncompSize === 0xffffffff
        const needComp = compSize === 0xffffffff
        const needLfhOff = lfhOff === 0xffffffff
        let zip64Ok = true
        if (needUncomp || needComp || needLfhOff) {
          const extraBuf = cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen)
          const z64 = parseZip64ExtraField(extraBuf, needUncomp, needComp, needLfhOff)
          if (z64 === undefined) {
            zip64Ok = false
          } else {
            if (z64.uncompSize !== undefined) uncompSize = z64.uncompSize
            if (z64.compSize !== undefined) compSize = z64.compSize
            if (z64.lfhOff !== undefined) lfhOff = z64.lfhOff
          }
        }
        if (zip64Ok && uncompSize <= MAX_OPENXML_ENTRY_BYTES && compSize <= MAX_OPENXML_ENTRY_BYTES) {
          matched.push({ name, method, compSize, uncompSize, lfhOff })
        }
      }
    }
    pos = headerEnd
  }

  matched.sort((a, b) => a.name.localeCompare(b.name))
  const seenLfhOffsets = new Set<number>()
  const seenDataRanges: Array<[number, number]> = []
  const parts: string[] = []
  let totalUncomp = 0
  let totalTextBytes = 0
  let failedInflates = 0
  const MAX_FAILED_INFLATES = 3
  for (const entry of matched) {
    if (totalUncomp >= MAX_OPENXML_UNCOMPRESSED_TOTAL) break
    if (seenLfhOffsets.has(entry.lfhOff)) continue
    if (entry.lfhOff + 30 > totalSize) continue
    const lfhBuf = await reader.readSlice(entry.lfhOff, 30)
    if (lfhBuf.length < 30 || lfhBuf.readUInt32LE(0) !== LFH_SIG) continue
    const dataOffset = entry.lfhOff + 30 + lfhBuf.readUInt16LE(26) + lfhBuf.readUInt16LE(28)
    const dataEnd = dataOffset + entry.compSize
    if (dataEnd > totalSize) continue
    if (seenDataRanges.some(([start, end]) => dataOffset < end && dataEnd > start)) continue
    seenLfhOffsets.add(entry.lfhOff)
    seenDataRanges.push([dataOffset, dataEnd])
    const remainingBudget = Math.min(MAX_OPENXML_ENTRY_BYTES, MAX_OPENXML_UNCOMPRESSED_TOTAL - totalUncomp)
    if (remainingBudget <= 0) break
    const comp = await reader.readSlice(dataOffset, entry.compSize)
    if (comp.length < entry.compSize) continue
    let rawXml: Buffer
    if (entry.method === 0) {
      if (comp.length > remainingBudget) break
      rawXml = comp
    } else if (entry.method === 8) {
      try {
        rawXml = await inflateRawAsync(comp, { maxOutputLength: remainingBudget })
      } catch (_inflateFailed) {
        // Count failed inflates against the total decompression budget to prevent repeated bomb probes.
        failedInflates += 1
        totalUncomp += remainingBudget
        if (failedInflates >= MAX_FAILED_INFLATES || totalUncomp >= MAX_OPENXML_UNCOMPRESSED_TOTAL) break
        continue
      }
    } else {
      continue
    }
    totalUncomp += rawXml.length
    const text = stripXmlToText(rawXml.toString('utf8'))
    if (text !== '') {
      parts.push(text)
      totalTextBytes += Buffer.byteLength(text, 'utf8') + 1
      if (totalTextBytes >= MAX_SEARCH_BODY_BYTES) break
    }
  }
  return truncateUtf8(parts.join('\n'), MAX_SEARCH_BODY_BYTES)
}

export type ExtractTextResult =
  | { readonly status: 'ok'; readonly text: string }
  | { readonly status: 'unsupported' }
  | { readonly status: 'read_error'; readonly code?: string }

export async function extractSearchableTextFromBuffer(buf: Buffer, relPath: string): Promise<string> {
  const ext = extname(relPath).toLowerCase()
  if (OPENXML_EXTENSIONS.has(ext)) {
    try {
      return await extractOpenXmlFromReader({
        size: buf.length,
        readSlice: (offset, length) => Promise.resolve(buf.subarray(offset, offset + length)),
      }, ext)
    } catch (_openXmlFailed) {
      // Malformed Office archive degrades to metadata-only indexing.
      return ''
    }
  }
  if (!TEXT_EXTENSIONS.has(ext)) return ''
  const clipped = buf.length > MAX_SEARCH_BODY_BYTES ? buf.subarray(0, MAX_SEARCH_BODY_BYTES) : buf
  // Reject files with NUL bytes to avoid indexing misnamed binaries.
  if (clipped.includes(0)) return ''
  const safeSlice = buf.length >= MAX_SEARCH_BODY_BYTES ? stripIncompleteTrailingUtf8(clipped) : clipped
  return truncateUtf8(safeSlice.toString('utf8'), MAX_SEARCH_BODY_BYTES)
}

export async function extractSearchableTextDetailed(filePath: string, relPath: string): Promise<ExtractTextResult> {
  const ext = extname(relPath).toLowerCase()
  if (!TEXT_EXTENSIONS.has(ext) && !OPENXML_EXTENSIONS.has(ext)) {
    return { status: 'unsupported' }
  }
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(filePath)
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined
    return { status: 'read_error', ...(code !== undefined ? { code } : {}) }
  }
  if (!info.isFile()) return { status: 'read_error', code: 'NOT_A_FILE' }
  if (info.size === 0) return { status: 'ok', text: '' }
  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(filePath, 'r')
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined
    return { status: 'read_error', ...(code !== undefined ? { code } : {}) }
  }
  try {
    if (OPENXML_EXTENSIONS.has(ext)) {
      try {
        const text = await extractOpenXmlFromReader({
          size: info.size,
          readSlice: (offset, length) => readHandleSlice(fh, offset, length),
        }, ext)
        return { status: 'ok', text }
      } catch (err) {
        const code = typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : undefined
        if (code !== undefined && /^(?:ENOENT|EACCES|EPERM|EIO|EMFILE|ENFILE|EBUSY|EAGAIN|ESTALE)$/u.test(code)) {
          return { status: 'read_error', code }
        }
        return { status: 'unsupported' }
      }
    }
    const readBytes = Math.min(info.size, MAX_SEARCH_BODY_BYTES + 1)
    const buf = await readHandleSlice(fh, 0, readBytes)
    const clipped = buf.length > MAX_SEARCH_BODY_BYTES ? buf.subarray(0, MAX_SEARCH_BODY_BYTES) : buf
    if (clipped.includes(0)) return { status: 'unsupported' }
    const safeSlice = buf.length >= MAX_SEARCH_BODY_BYTES ? stripIncompleteTrailingUtf8(clipped) : clipped
    return { status: 'ok', text: truncateUtf8(safeSlice.toString('utf8'), MAX_SEARCH_BODY_BYTES) }
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined
    return { status: 'read_error', ...(code !== undefined ? { code } : {}) }
  } finally {
    await fh.close().catch(() => undefined)
  }
}

export async function extractSearchableText(filePath: string, relPath: string): Promise<string> {
  const res = await extractSearchableTextDetailed(filePath, relPath)
  return res.status === 'ok' ? res.text : ''
}
