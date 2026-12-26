/**
 * Pure Node text extraction for enterprise knowledge base full-text indexing.
 * Extracts bounded UTF-8 text from plain-text/code files and lightweight
 * Office OpenXML archives (.docx, .xlsx, .pptx) without external dependencies.
 * Always executes outside database transactions and fails soft to empty string.
 * @module @dsmatrix/server/kb-text-extract
 */

import { open, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { promisify } from 'node:util'
import { inflateRaw } from 'node:zlib'

const inflateRawAsync = promisify(inflateRaw)

export const MAX_SEARCH_BODY_BYTES = 512 * 1024
const MAX_OPENXML_FILE_BYTES = 32 * 1024 * 1024
const MAX_OPENXML_ENTRIES = 500
const MAX_OPENXML_CD_BYTES = 4 * 1024 * 1024
const MAX_OPENXML_UNCOMPRESSED_TOTAL = 4 * 1024 * 1024
const MAX_OPENXML_ENTRY_BYTES = 2 * 1024 * 1024

const EOCD_SIG = 0x06054b50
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

function stripXmlToText(xml: string): string {
  const spaced = xml
    .replace(/<(?:w:br|a:br|br)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:w:p|w:tr|p|tr|a:p|row|si|li|h[1-6]|div)\b[^>]*>/gi, '\n')
    .replace(/<(?:w:tab|a:tab)\b[^>]*\/?>/gi, ' ')
    .replace(/<\/(?:w:tc|tc|td|th|c|v)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '')
  return decodeXmlEntities(spaced).replace(/[ \t\r]+/g, ' ').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function truncateUtf8(text: string, maxBytes: number): string {
  const cleaned = text.split('\0').join('').trim()
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) return cleaned
  const buf = Buffer.from(cleaned, 'utf8').subarray(0, maxBytes)
  // Avoid splitting a multi-byte UTF-8 sequence at the tail.
  let end = buf.length
  while (end > 0 && ((buf[end - 1] ?? 0) & 0xc0) === 0x80) end -= 1
  if (end > 0) {
    const lead = buf[end - 1] ?? 0
    if ((lead & 0x80) !== 0) {
      const seqLen = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1
      if (end - 1 + seqLen > buf.length) end -= 1
    }
  }
  return buf.subarray(0, end).toString('utf8').trim()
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

async function extractOpenXmlFromBuffer(buf: Buffer, ext: string): Promise<string> {
  const totalSize = buf.length
  if (totalSize < 22 || totalSize > MAX_OPENXML_FILE_BYTES) return ''

  const tailLen = Math.min(totalSize, 65_557)
  const tailStart = totalSize - tailLen
  let eocdAbs = -1
  for (let i = totalSize - 22; i >= tailStart; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG && i + 22 + buf.readUInt16LE(i + 20) === totalSize) {
      eocdAbs = i
      break
    }
  }
  if (eocdAbs < 0) return ''
  if (buf.readUInt16LE(eocdAbs + 4) !== 0 || buf.readUInt16LE(eocdAbs + 6) !== 0) return ''

  const totalEntries = buf.readUInt16LE(eocdAbs + 10)
  const cdSize = buf.readUInt32LE(eocdAbs + 12)
  const cdOffset = buf.readUInt32LE(eocdAbs + 16)
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return ''
  if (totalEntries > MAX_OPENXML_ENTRIES || cdSize > MAX_OPENXML_CD_BYTES || cdOffset + cdSize > totalSize) return ''

  const matched: Array<{ name: string; method: number; compSize: number; uncompSize: number; lfhOff: number }> = []
  let pos = cdOffset
  const cdEnd = cdOffset + cdSize
  for (let idx = 0; idx < totalEntries && pos + 46 <= cdEnd; idx += 1) {
    if (buf.readUInt32LE(pos) !== CD_SIG) return ''
    const flags = buf.readUInt16LE(pos + 8)
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const lfhOff = buf.readUInt32LE(pos + 42)
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdEnd) return ''
    if ((flags & 0x0001) === 0) {
      const nameBuf = buf.subarray(pos + 46, pos + 46 + nameLen)
      const name = (flags & 0x0800) !== 0 ? nameBuf.toString('utf8') : nameBuf.toString('latin1')
      if (wantsOpenXmlEntry(ext, name) && uncompSize <= MAX_OPENXML_ENTRY_BYTES && compSize <= MAX_OPENXML_ENTRY_BYTES) {
        matched.push({ name, method, compSize, uncompSize, lfhOff })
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
    if (entry.lfhOff + 30 > totalSize || buf.readUInt32LE(entry.lfhOff) !== LFH_SIG) continue
    const dataOffset = entry.lfhOff + 30 + buf.readUInt16LE(entry.lfhOff + 26) + buf.readUInt16LE(entry.lfhOff + 28)
    const dataEnd = dataOffset + entry.compSize
    if (dataEnd > totalSize) continue
    if (seenDataRanges.some(([start, end]) => dataOffset < end && dataEnd > start)) continue
    seenLfhOffsets.add(entry.lfhOff)
    seenDataRanges.push([dataOffset, dataEnd])
    const remainingBudget = Math.min(MAX_OPENXML_ENTRY_BYTES, MAX_OPENXML_UNCOMPRESSED_TOTAL - totalUncomp)
    if (remainingBudget <= 0) break
    const comp = buf.subarray(dataOffset, dataEnd)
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

export async function extractSearchableTextFromBuffer(buf: Buffer, relPath: string): Promise<string> {
  const ext = extname(relPath).toLowerCase()
  if (OPENXML_EXTENSIONS.has(ext)) {
    try {
      return await extractOpenXmlFromBuffer(buf, ext)
    } catch (_openXmlFailed) {
      // Malformed Office archive degrades to metadata-only indexing.
      return ''
    }
  }
  if (!TEXT_EXTENSIONS.has(ext)) return ''
  const slice = buf.length > MAX_SEARCH_BODY_BYTES ? buf.subarray(0, MAX_SEARCH_BODY_BYTES) : buf
  // Reject files with NUL bytes to avoid indexing misnamed binaries.
  if (slice.includes(0)) return ''
  return truncateUtf8(slice.toString('utf8'), MAX_SEARCH_BODY_BYTES)
}

export async function extractSearchableText(filePath: string, relPath: string): Promise<string> {
  const ext = extname(relPath).toLowerCase()
  if (!TEXT_EXTENSIONS.has(ext) && !OPENXML_EXTENSIONS.has(ext)) return ''
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size === 0) return ''
    if (OPENXML_EXTENSIONS.has(ext)) {
      if (info.size > MAX_OPENXML_FILE_BYTES) return ''
      const fh = await open(filePath, 'r')
      try {
        const buf = Buffer.alloc(info.size)
        let offset = 0
        while (offset < info.size) {
          const { bytesRead } = await fh.read(buf, offset, info.size - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        return await extractOpenXmlFromBuffer(buf.subarray(0, offset), ext)
      } finally {
        await fh.close()
      }
    }
    const readBytes = Math.min(info.size, MAX_SEARCH_BODY_BYTES)
    const fh = await open(filePath, 'r')
    try {
      const buf = Buffer.alloc(readBytes)
      let offset = 0
      while (offset < readBytes) {
        const { bytesRead } = await fh.read(buf, offset, readBytes - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      return await extractSearchableTextFromBuffer(buf.subarray(0, offset), relPath)
    } finally {
      await fh.close()
    }
  } catch (_extractFailed) {
    // Missing or unreadable blob degrades to metadata-only indexing without blocking writes.
    return ''
  }
}
