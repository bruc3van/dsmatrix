/**
 * Zero-dependency OOXML archive structure validator (`.docx`, `.xlsx`, `.pptx`).
 * Parses ZIP EOCD (including ZIP64) and Central Directory without decompressing
 * entry payloads, rejecting spoofed archives, macro payloads, encrypted entries,
 * path-traversal entries, and ZIP-bomb declarations.
 * @module @dsmatrix/im-adapters/ooxml-validate
 */

const EOCD_SIG = 0x06054b50
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

const MAX_OOXML_ENTRIES = 2_000
const MAX_OOXML_CD_BYTES = 4 * 1024 * 1024
const MAX_OOXML_ENTRY_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
const MAX_OOXML_TOTAL_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
const MAX_COMPRESSION_RATIO = 100
const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES = 1024 * 1024

export type OoxmlExtension = 'docx' | 'xlsx' | 'pptx'

function requiredEntryForOoxml(ext: OoxmlExtension): string {
  switch (ext) {
    case 'docx': return 'word/document.xml'
    case 'xlsx': return 'xl/workbook.xml'
    case 'pptx': return 'ppt/presentation.xml'
  }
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

function isUnsafeArchiveEntryName(name: string): boolean {
  if (name === '' || name.includes('\0')) return true
  if (name.startsWith('/') || name.startsWith('\\')) return true
  if (/^[A-Za-z]:/u.test(name)) return true
  const segments = name.split(/[\\/]/u)
  return segments.some((seg) => seg === '..')
}

function isForbiddenMacroEntry(normalizedLowerName: string): boolean {
  return /(?:^|\/)vbaproject\.bin$/u.test(normalizedLowerName)
    || /(?:^|\/)vbadata\.xml$/u.test(normalizedLowerName)
}

export function isValidOoxmlBuffer(buf: Buffer, ext: OoxmlExtension): boolean {
  const totalSize = buf.byteLength
  if (totalSize < 22) return false
  if (buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) return false

  const tailLen = Math.min(totalSize, 65_557)
  const tailStart = totalSize - tailLen
  let eocdAbs = -1
  for (let i = totalSize - 22; i >= tailStart; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG && i + 22 + buf.readUInt16LE(i + 20) === totalSize) {
      eocdAbs = i
      break
    }
  }
  if (eocdAbs < 0) return false

  let diskNo = buf.readUInt16LE(eocdAbs + 4)
  let cdDiskNo = buf.readUInt16LE(eocdAbs + 6)
  let totalEntries = buf.readUInt16LE(eocdAbs + 10)
  let cdSize = buf.readUInt32LE(eocdAbs + 12)
  let cdOffset = buf.readUInt32LE(eocdAbs + 16)

  if (diskNo === 0xffff || cdDiskNo === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    if (eocdAbs < 20) return false
    const locStart = eocdAbs - 20
    if (buf.readUInt32LE(locStart) !== ZIP64_EOCD_LOCATOR_SIG) return false
    if (buf.readUInt32LE(locStart + 4) !== 0 || buf.readUInt32LE(locStart + 16) > 1) return false
    const eocd64Offset = toSafeZipInt(buf.readBigUInt64LE(locStart + 8))
    if (eocd64Offset === undefined || eocd64Offset + 56 > locStart) return false
    if (buf.readUInt32LE(eocd64Offset) !== ZIP64_EOCD_SIG) return false
    diskNo = buf.readUInt32LE(eocd64Offset + 16)
    cdDiskNo = buf.readUInt32LE(eocd64Offset + 20)
    const entries64 = toSafeZipInt(buf.readBigUInt64LE(eocd64Offset + 32))
    const cdSize64 = toSafeZipInt(buf.readBigUInt64LE(eocd64Offset + 40))
    const cdOffset64 = toSafeZipInt(buf.readBigUInt64LE(eocd64Offset + 48))
    if (entries64 === undefined || cdSize64 === undefined || cdOffset64 === undefined) return false
    totalEntries = entries64
    cdSize = cdSize64
    cdOffset = cdOffset64
  }

  if (diskNo !== 0 || cdDiskNo !== 0) return false
  if (totalEntries <= 0 || totalEntries > MAX_OOXML_ENTRIES) return false
  if (cdSize <= 0 || cdSize > MAX_OOXML_CD_BYTES || cdOffset + cdSize > eocdAbs) return false

  let pos = cdOffset
  const cdEnd = cdOffset + cdSize
  let totalUncompressed = 0
  let hasContentTypes = false
  let hasRequiredEntry = false
  const requiredEntry = requiredEntryForOoxml(ext)

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > cdEnd) return false
    if (buf.readUInt32LE(pos) !== CD_SIG) return false
    const flags = buf.readUInt16LE(pos + 8)
    const method = buf.readUInt16LE(pos + 10)
    let compSize = buf.readUInt32LE(pos + 20)
    let uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    let lfhOff = buf.readUInt32LE(pos + 42)
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdEnd) return false

    if ((flags & 0x0001) !== 0) return false
    if (method !== 0 && method !== 8) return false

    const needUncomp = uncompSize === 0xffffffff
    const needComp = compSize === 0xffffffff
    const needLfhOff = lfhOff === 0xffffffff
    if (needUncomp || needComp || needLfhOff) {
      const extraBuf = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen)
      const z64 = parseZip64ExtraField(extraBuf, needUncomp, needComp, needLfhOff)
      if (z64 === undefined) return false
      if (z64.uncompSize !== undefined) uncompSize = z64.uncompSize
      if (z64.compSize !== undefined) compSize = z64.compSize
      if (z64.lfhOff !== undefined) lfhOff = z64.lfhOff
    }

    if (lfhOff < 0 || lfhOff + 30 > cdOffset) return false
    if (buf.readUInt32LE(lfhOff) !== LFH_SIG) return false
    if (uncompSize > MAX_OOXML_ENTRY_UNCOMPRESSED_BYTES) return false
    if (uncompSize > RATIO_CHECK_MIN_UNCOMPRESSED_BYTES && (compSize === 0 || uncompSize > compSize * MAX_COMPRESSION_RATIO)) {
      return false
    }
    totalUncompressed += uncompSize
    if (totalUncompressed > MAX_OOXML_TOTAL_UNCOMPRESSED_BYTES) return false

    const nameBuf = buf.subarray(pos + 46, pos + 46 + nameLen)
    const rawName = (flags & 0x0800) !== 0 ? nameBuf.toString('utf8') : nameBuf.toString('latin1')
    if (isUnsafeArchiveEntryName(rawName)) return false

    const normalizedLower = rawName.replaceAll('\\', '/').toLowerCase()
    if (isForbiddenMacroEntry(normalizedLower)) return false
    if (normalizedLower === '[content_types].xml') hasContentTypes = true
    if (normalizedLower === requiredEntry) hasRequiredEntry = true

    pos = headerEnd
  }

  return hasContentTypes && hasRequiredEntry
}
