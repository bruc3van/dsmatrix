/**
 * Zero-dependency OOXML archive structure validator (`.docx`, `.xlsx`, `.pptx`).
 * Parses ZIP EOCD (including ZIP64), Central Directory, and Local File Headers with
 * strict bounds, non-overlapping range, and ratio checks, and boundedly inspects
 * `[Content_Types].xml` and `*.rels` to reject spoofed archives, macro payloads,
 * external-relationship/XXE vectors, encrypted entries, path traversal, and ZIP bombs.
 * @module @dsmatrix/im-adapters/ooxml-validate
 */

import { inflateRawSync } from 'node:zlib'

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
const MAX_METADATA_XML_BYTES = 512 * 1024
const MAX_TOTAL_METADATA_XML_BYTES = 2 * 1024 * 1024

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
  needDiskStart: boolean,
): { uncompSize?: number; compSize?: number; lfhOff?: number; diskStart?: number } | undefined {
  let cursor = 0
  while (cursor + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(cursor)
    const dataSize = extraBuf.readUInt16LE(cursor + 2)
    const fieldStart = cursor + 4
    const fieldEnd = fieldStart + dataSize
    if (fieldEnd > extraBuf.length) return undefined
    if (headerId === 0x0001) {
      let off = fieldStart
      const out: { uncompSize?: number; compSize?: number; lfhOff?: number; diskStart?: number } = {}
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
        off += 8
      }
      if (needDiskStart) {
        if (off + 4 > fieldEnd) return undefined
        out.diskStart = extraBuf.readUInt32LE(off)
      }
      return out
    }
    cursor = fieldEnd
  }
  return undefined
}

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isUnsafeArchiveEntryName(name: string): boolean {
  if (name === '' || hasControlChar(name)) return true
  if (name.startsWith('/') || name.startsWith('\\')) return true
  if (/^[A-Za-z]:/u.test(name)) return true
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name
  if (trimmed === '') return true
  const segments = trimmed.split(/[\\/]/u)
  return segments.some((seg) => seg === '' || seg === '.' || seg === '..')
}

function isForbiddenMacroEntry(normalizedLowerName: string): boolean {
  return /(?:^|\/)vbaproject(?:signature)?\.bin$/u.test(normalizedLowerName)
    || /(?:^|\/)vbadata\.xml$/u.test(normalizedLowerName)
    || /(?:^|\/)vba\//u.test(normalizedLowerName)
    || /(?:^|\/)xl\/(?:macro|dialog)sheets\//u.test(normalizedLowerName)
    || /(?:^|\/)activex\//u.test(normalizedLowerName)
    || /\.(?:docm|dotm|xlsm|xltm|xlam|pptm|potm|ppsm)$/u.test(normalizedLowerName)
}

function readXmlAttr(attrs: string, nameLower: string): string | undefined {
  const re = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu
  let match: RegExpExecArray | null
  while ((match = re.exec(attrs)) !== null) {
    if (match[1]?.toLowerCase() === nameLower) {
      return match[2] ?? match[3] ?? ''
    }
  }
  return undefined
}

function decodeXmlEntities(raw: string): string | undefined {
  let invalid = false
  const decoded = raw.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/giu, (match, ent: string) => {
    const lower = ent.toLowerCase()
    if (lower === 'amp') return '&'
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos') return "'"
    const isHex = lower.startsWith('#x')
    const cp = Number.parseInt(isHex ? lower.slice(2) : lower.slice(1), isHex ? 16 : 10)
    if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      invalid = true
      return match
    }
    return String.fromCodePoint(cp)
  })
  return invalid ? undefined : decoded
}

function stripXmlComments(xml: string): string | undefined {
  if (xml.includes('<!--')) {
    let out = ''
    let cursor = 0
    while (cursor < xml.length) {
      const start = xml.indexOf('<!--', cursor)
      if (start < 0) {
        out += xml.slice(cursor)
        break
      }
      const end = xml.indexOf('-->', start + 4)
      if (end < 0) return undefined
      out += xml.slice(cursor, start)
      cursor = end + 3
    }
    return out
  }
  return xml
}

function parseZip64LfhSizes(
  extraBuf: Buffer,
  needUncomp: boolean,
  needComp: boolean,
): { uncompSize?: number; compSize?: number } | undefined {
  let cursor = 0
  while (cursor + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(cursor)
    const dataSize = extraBuf.readUInt16LE(cursor + 2)
    const fieldStart = cursor + 4
    const fieldEnd = fieldStart + dataSize
    if (fieldEnd > extraBuf.length) return undefined
    if (headerId === 0x0001) {
      // PKWARE APPNOTE §4.5.3 requires both 8-byte sizes in LFH ZIP64 extra field;
      // accept minimal 8-byte single-field layout emitted by some streaming writers.
      if (dataSize >= 16) {
        const uncompSize = toSafeZipInt(extraBuf.readBigUInt64LE(fieldStart))
        const compSize = toSafeZipInt(extraBuf.readBigUInt64LE(fieldStart + 8))
        if (uncompSize === undefined || compSize === undefined) return undefined
        return { uncompSize, compSize }
      }
      if (dataSize === 8 && needUncomp !== needComp) {
        const size = toSafeZipInt(extraBuf.readBigUInt64LE(fieldStart))
        if (size === undefined) return undefined
        return needUncomp ? { uncompSize: size } : { compSize: size }
      }
      return undefined
    }
    cursor = fieldEnd
  }
  return undefined
}

function isSafeContentTypesXml(xml: string): boolean {
  if (/<!(?:DOCTYPE|ENTITY)\b/iu.test(xml)) return false
  const withoutComments = stripXmlComments(xml)
  if (withoutComments === undefined) return false
  const decoded = decodeXmlEntities(withoutComments)
  if (decoded === undefined) return false
  if (/(?:macroenabled|vbaproject|macrosheet|activex)/iu.test(decoded)) return false
  return true
}

function isSafeRelsXml(xml: string): boolean {
  if (/<!(?:DOCTYPE|ENTITY)\b/iu.test(xml)) return false
  const withoutComments = stripXmlComments(xml)
  if (withoutComments === undefined) return false
  const totalExternalAttrs = withoutComments.match(/\btargetmode\s*=\s*(?:"\s*(?:[^"]*&#|external\s*")|'\s*(?:[^']*&#|external\s*'))/giu)?.length ?? 0
  let checkedExternalRels = 0
  const relRe = /<Relationship\b([^>]*)>/giu
  let match: RegExpExecArray | null
  while ((match = relRe.exec(withoutComments)) !== null) {
    const attrs = match[1] ?? ''
    const rawTargetMode = readXmlAttr(attrs, 'targetmode')
    const rawRelType = readXmlAttr(attrs, 'type')
    const rawTarget = readXmlAttr(attrs, 'target')
    const decodedMode = rawTargetMode !== undefined ? decodeXmlEntities(rawTargetMode) : ''
    const decodedType = rawRelType !== undefined ? decodeXmlEntities(rawRelType) : ''
    const decodedTarget = rawTarget !== undefined ? decodeXmlEntities(rawTarget) : ''
    if (decodedMode === undefined || decodedType === undefined || decodedTarget === undefined) return false
    const targetMode = decodedMode.trim().toLowerCase()
    const relType = decodedType.trim().toLowerCase()
    const target = decodedTarget.trim()
    if (/^(?:file:|ms-msdt:|javascript:|vbscript:|\\\\)/iu.test(target)) return false
    if (targetMode === 'external') {
      checkedExternalRels += 1
      if (!relType.endsWith('/hyperlink')) return false
      if (!/^(?:https?:\/\/|mailto:|#)/iu.test(target)) return false
    } else if (rawTargetMode !== undefined && /&#/u.test(rawTargetMode)) {
      return false
    }
  }
  const normalizedExternalCount = withoutComments.match(/\btargetmode\s*=\s*(?:"\s*external\s*"|'\s*external\s*')/giu)?.length ?? 0
  return checkedExternalRels === normalizedExternalCount && totalExternalAttrs >= normalizedExternalCount
}

const FATAL_UTF8_XML_DECODER = new TextDecoder('utf-8', { fatal: true })
const FATAL_UTF16LE_XML_DECODER = new TextDecoder('utf-16le', { fatal: true })

function decodeXmlBytesStrict(rawBytes: Buffer): string | undefined {
  let text: string
  try {
    if (
      rawBytes.byteLength >= 2
      && rawBytes.byteLength % 2 === 0
      && (
        (rawBytes[0] === 0xff && rawBytes[1] === 0xfe)
        || (rawBytes.byteLength >= 4 && rawBytes[0] === 0x3c && rawBytes[1] === 0x00)
      )
    ) {
      text = FATAL_UTF16LE_XML_DECODER.decode(rawBytes)
    } else if (
      rawBytes.byteLength >= 2
      && rawBytes.byteLength % 2 === 0
      && (
        (rawBytes[0] === 0xfe && rawBytes[1] === 0xff)
        || (rawBytes.byteLength >= 4 && rawBytes[0] === 0x00 && rawBytes[1] === 0x3c)
      )
    ) {
      const swapped = Buffer.allocUnsafe(rawBytes.byteLength)
      for (let i = 0; i < rawBytes.byteLength; i += 2) {
        swapped[i] = rawBytes[i + 1] ?? 0
        swapped[i + 1] = rawBytes[i] ?? 0
      }
      text = FATAL_UTF16LE_XML_DECODER.decode(swapped)
    } else {
      text = FATAL_UTF8_XML_DECODER.decode(rawBytes)
    }
  } catch (_badXmlEncoding) {
    // Reject undecodable or malformed metadata XML encoding fail-closed.
    return undefined
  }
  if (text.includes('\0')) return undefined
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function extractMetadataEntryText(
  buf: Buffer,
  dataStart: number,
  compSize: number,
  uncompSize: number,
  method: number,
): string | undefined {
  if (uncompSize > MAX_METADATA_XML_BYTES) return undefined
  const raw = buf.subarray(dataStart, dataStart + compSize)
  if (method === 0) {
    if (compSize !== uncompSize) return undefined
    return decodeXmlBytesStrict(raw)
  }
  if (method === 8) {
    let inflated: Buffer
    try {
      inflated = inflateRawSync(raw, { maxOutputLength: MAX_METADATA_XML_BYTES })
    } catch (_badDeflate) {
      // Corrupt or over-limit deflate stream fails closed.
      return undefined
    }
    if (inflated.byteLength !== uncompSize) return undefined
    return decodeXmlBytesStrict(inflated)
  }
  return undefined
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
  let entriesOnDisk = buf.readUInt16LE(eocdAbs + 8)
  let totalEntries = buf.readUInt16LE(eocdAbs + 10)
  let cdSize = buf.readUInt32LE(eocdAbs + 12)
  let cdOffset = buf.readUInt32LE(eocdAbs + 16)
  let cdLimit = eocdAbs

  if (
    diskNo === 0xffff || cdDiskNo === 0xffff || entriesOnDisk === 0xffff
    || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff
  ) {
    if (eocdAbs < 20) return false
    const locStart = eocdAbs - 20
    if (buf.readUInt32LE(locStart) !== ZIP64_EOCD_LOCATOR_SIG) return false
    if (buf.readUInt32LE(locStart + 4) !== 0 || buf.readUInt32LE(locStart + 16) > 1) return false
    const eocd64Offset = toSafeZipInt(buf.readBigUInt64LE(locStart + 8))
    if (eocd64Offset === undefined || eocd64Offset + 56 > locStart) return false
    if (buf.readUInt32LE(eocd64Offset) !== ZIP64_EOCD_SIG) return false
    diskNo = buf.readUInt32LE(eocd64Offset + 16)
    cdDiskNo = buf.readUInt32LE(eocd64Offset + 20)
    const entriesOnDisk64 = toSafeZipInt(buf.readBigUInt64LE(eocd64Offset + 24))
    const entries64 = toSafeZipInt(buf.readBigUInt64LE(eocd64Offset + 32))
    const cdSize64 = toSafeZipInt(buf.readBigUInt64LE(eocd64Offset + 40))
    const cdOffset64 = toSafeZipInt(buf.readBigUInt64LE(eocd64Offset + 48))
    if (entriesOnDisk64 === undefined || entries64 === undefined || cdSize64 === undefined || cdOffset64 === undefined) {
      return false
    }
    entriesOnDisk = entriesOnDisk64
    totalEntries = entries64
    cdSize = cdSize64
    cdOffset = cdOffset64
    cdLimit = eocd64Offset
  }

  if (diskNo !== 0 || cdDiskNo !== 0 || entriesOnDisk !== totalEntries) return false
  if (totalEntries <= 0 || totalEntries > MAX_OOXML_ENTRIES) return false
  if (cdSize <= 0 || cdSize > MAX_OOXML_CD_BYTES || cdOffset > cdLimit || cdSize > cdLimit - cdOffset) return false

  let pos = cdOffset
  const cdEnd = cdOffset + cdSize
  let totalUncompressed = 0
  let totalMetadataBytes = 0
  let hasContentTypes = false
  let hasRequiredEntry = false
  const requiredEntry = requiredEntryForOoxml(ext)
  const seenNames = new Set<string>()
  const entrySpans: Array<readonly [number, number]> = []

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
    let diskStart = buf.readUInt16LE(pos + 34)
    let lfhOff = buf.readUInt32LE(pos + 42)
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdEnd) return false

    if ((flags & 0x0001) !== 0) return false
    if (method !== 0 && method !== 8) return false

    const needUncomp = uncompSize === 0xffffffff
    const needComp = compSize === 0xffffffff
    const needLfhOff = lfhOff === 0xffffffff
    const needDiskStart = diskStart === 0xffff
    if (needUncomp || needComp || needLfhOff || needDiskStart) {
      const extraBuf = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen)
      const z64 = parseZip64ExtraField(extraBuf, needUncomp, needComp, needLfhOff, needDiskStart)
      if (z64 === undefined) return false
      if (z64.uncompSize !== undefined) uncompSize = z64.uncompSize
      if (z64.compSize !== undefined) compSize = z64.compSize
      if (z64.lfhOff !== undefined) lfhOff = z64.lfhOff
      if (z64.diskStart !== undefined) diskStart = z64.diskStart
    }
    if (diskStart !== 0) return false

    if (lfhOff < 0 || lfhOff + 30 > cdOffset) return false
    if (buf.readUInt32LE(lfhOff) !== LFH_SIG) return false
    const lfhFlags = buf.readUInt16LE(lfhOff + 6)
    const lfhMethod = buf.readUInt16LE(lfhOff + 8)
    const lfhCompSize = buf.readUInt32LE(lfhOff + 18)
    const lfhUncompSize = buf.readUInt32LE(lfhOff + 22)
    const lfhNameLen = buf.readUInt16LE(lfhOff + 26)
    const lfhExtraLen = buf.readUInt16LE(lfhOff + 28)
    if ((lfhFlags & 0x0001) !== 0 || lfhMethod !== method || lfhNameLen !== nameLen) return false
    if (((flags ^ lfhFlags) & 0x0808) !== 0) return false
    const lfhDataStart = lfhOff + 30 + lfhNameLen + lfhExtraLen
    if (lfhDataStart > cdOffset || compSize > cdOffset - lfhDataStart) return false
    if ((lfhFlags & 0x0008) === 0) {
      const lfhNeedComp = lfhCompSize === 0xffffffff
      const lfhNeedUncomp = lfhUncompSize === 0xffffffff
      if (lfhNeedComp || lfhNeedUncomp) {
        const lfhExtraBuf = buf.subarray(lfhOff + 30 + lfhNameLen, lfhDataStart)
        const lfhZ64 = parseZip64LfhSizes(lfhExtraBuf, lfhNeedUncomp, lfhNeedComp)
        if (lfhZ64 === undefined) return false
        if (lfhZ64.compSize !== undefined && lfhZ64.compSize !== compSize) return false
        if (lfhZ64.uncompSize !== undefined && lfhZ64.uncompSize !== uncompSize) return false
      } else {
        if (lfhCompSize !== compSize) return false
        if (lfhUncompSize !== uncompSize) return false
      }
    }
    if (method === 0 && compSize !== uncompSize) return false

    if (uncompSize > MAX_OOXML_ENTRY_UNCOMPRESSED_BYTES) return false
    if (uncompSize > RATIO_CHECK_MIN_UNCOMPRESSED_BYTES && (compSize === 0 || uncompSize > compSize * MAX_COMPRESSION_RATIO)) {
      return false
    }
    totalUncompressed += uncompSize
    if (totalUncompressed > MAX_OOXML_TOTAL_UNCOMPRESSED_BYTES) return false

    const nameBuf = buf.subarray(pos + 46, pos + 46 + nameLen)
    const lfhNameBuf = buf.subarray(lfhOff + 30, lfhOff + 30 + lfhNameLen)
    if (!lfhNameBuf.equals(nameBuf)) return false
    const rawName = (flags & 0x0800) !== 0 ? nameBuf.toString('utf8') : nameBuf.toString('latin1')
    if (isUnsafeArchiveEntryName(rawName)) return false

    const normalizedLower = rawName.replaceAll('\\', '/').toLowerCase()
    if (seenNames.has(normalizedLower)) return false
    seenNames.add(normalizedLower)
    if (isForbiddenMacroEntry(normalizedLower)) return false

    entrySpans.push([lfhOff, lfhDataStart + compSize])

    if (normalizedLower === '[content_types].xml') {
      totalMetadataBytes += uncompSize
      if (totalMetadataBytes > MAX_TOTAL_METADATA_XML_BYTES) return false
      const xml = extractMetadataEntryText(buf, lfhDataStart, compSize, uncompSize, method)
      if (xml === undefined || !isSafeContentTypesXml(xml)) return false
      hasContentTypes = true
    } else if (normalizedLower.endsWith('.rels')) {
      totalMetadataBytes += uncompSize
      if (totalMetadataBytes > MAX_TOTAL_METADATA_XML_BYTES) return false
      const xml = extractMetadataEntryText(buf, lfhDataStart, compSize, uncompSize, method)
      if (xml === undefined || !isSafeRelsXml(xml)) return false
    } else if (method === 8) {
      let inflatedEntry: Buffer
      try {
        inflatedEntry = inflateRawSync(buf.subarray(lfhDataStart, lfhDataStart + compSize), {
          maxOutputLength: MAX_OOXML_ENTRY_UNCOMPRESSED_BYTES,
        })
      } catch (_badEntryDeflate) {
        // Reject corrupt or bomb deflate payloads whose actual output exceeds declared bounds.
        return false
      }
      if (inflatedEntry.byteLength !== uncompSize) return false
    }
    if (normalizedLower === requiredEntry) hasRequiredEntry = true

    pos = headerEnd
  }

  if (pos !== cdEnd) return false
  if (totalUncompressed > RATIO_CHECK_MIN_UNCOMPRESSED_BYTES && totalUncompressed > totalSize * MAX_COMPRESSION_RATIO) {
    return false
  }
  entrySpans.sort((a, b) => a[0] - b[0])
  for (let i = 1; i < entrySpans.length; i += 1) {
    const prev = entrySpans[i - 1]
    const cur = entrySpans[i]
    if (prev !== undefined && cur !== undefined && prev[1] > cur[0]) return false
  }

  return hasContentTypes && hasRequiredEntry
}
