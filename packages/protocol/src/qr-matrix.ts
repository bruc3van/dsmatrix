/**
 * Zero-dependency browser-safe QR Code generator (Byte mode, ECC Level M,
 * versions 1..20) producing a boolean module matrix and single SVG `<path>`.
 * Enables pure DOM SVG rendering under strict `style-src 'self'` CSP with
 * zero external image requests and zero inline styles.
 * Zero `node:*` imports.
 * @module @dsmatrix/protocol/qr-matrix
 */

interface QrVersionSpec {
  readonly version: number
  readonly size: number
  readonly totalDataBytes: number
  readonly ecBytesPerBlock: number
  readonly group1Blocks: number
  readonly group1DataBytes: number
  readonly group2Blocks: number
  readonly group2DataBytes: number
  readonly alignmentCenters: readonly number[]
}

// ISO/IEC 18004 Table 9 & Table E.1 — ECC Level M, versions 1..20 (byte capacity up to 666 bytes).
const QR_SPECS_M: readonly QrVersionSpec[] = [
  { version: 1, size: 21, totalDataBytes: 16, ecBytesPerBlock: 10, group1Blocks: 1, group1DataBytes: 16, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [] },
  { version: 2, size: 25, totalDataBytes: 28, ecBytesPerBlock: 16, group1Blocks: 1, group1DataBytes: 28, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 18] },
  { version: 3, size: 29, totalDataBytes: 44, ecBytesPerBlock: 26, group1Blocks: 1, group1DataBytes: 44, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 22] },
  { version: 4, size: 33, totalDataBytes: 64, ecBytesPerBlock: 18, group1Blocks: 2, group1DataBytes: 32, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 26] },
  { version: 5, size: 37, totalDataBytes: 86, ecBytesPerBlock: 24, group1Blocks: 2, group1DataBytes: 43, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 30] },
  { version: 6, size: 41, totalDataBytes: 108, ecBytesPerBlock: 16, group1Blocks: 4, group1DataBytes: 27, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 34] },
  { version: 7, size: 45, totalDataBytes: 124, ecBytesPerBlock: 18, group1Blocks: 4, group1DataBytes: 31, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, size: 49, totalDataBytes: 154, ecBytesPerBlock: 22, group1Blocks: 2, group1DataBytes: 38, group2Blocks: 2, group2DataBytes: 39, alignmentCenters: [6, 24, 42] },
  { version: 9, size: 53, totalDataBytes: 182, ecBytesPerBlock: 22, group1Blocks: 3, group1DataBytes: 36, group2Blocks: 2, group2DataBytes: 37, alignmentCenters: [6, 26, 46] },
  { version: 10, size: 57, totalDataBytes: 216, ecBytesPerBlock: 26, group1Blocks: 4, group1DataBytes: 43, group2Blocks: 1, group2DataBytes: 44, alignmentCenters: [6, 28, 50] },
  { version: 11, size: 61, totalDataBytes: 254, ecBytesPerBlock: 30, group1Blocks: 1, group1DataBytes: 50, group2Blocks: 4, group2DataBytes: 51, alignmentCenters: [6, 30, 54] },
  { version: 12, size: 65, totalDataBytes: 290, ecBytesPerBlock: 22, group1Blocks: 6, group1DataBytes: 36, group2Blocks: 2, group2DataBytes: 37, alignmentCenters: [6, 32, 58] },
  { version: 13, size: 69, totalDataBytes: 334, ecBytesPerBlock: 22, group1Blocks: 8, group1DataBytes: 37, group2Blocks: 1, group2DataBytes: 38, alignmentCenters: [6, 34, 62] },
  { version: 14, size: 73, totalDataBytes: 365, ecBytesPerBlock: 24, group1Blocks: 4, group1DataBytes: 40, group2Blocks: 5, group2DataBytes: 41, alignmentCenters: [6, 26, 46, 66] },
  { version: 15, size: 77, totalDataBytes: 415, ecBytesPerBlock: 24, group1Blocks: 5, group1DataBytes: 41, group2Blocks: 5, group2DataBytes: 42, alignmentCenters: [6, 26, 48, 70] },
  { version: 16, size: 81, totalDataBytes: 453, ecBytesPerBlock: 28, group1Blocks: 7, group1DataBytes: 45, group2Blocks: 3, group2DataBytes: 46, alignmentCenters: [6, 26, 50, 74] },
  { version: 17, size: 85, totalDataBytes: 507, ecBytesPerBlock: 28, group1Blocks: 10, group1DataBytes: 46, group2Blocks: 1, group2DataBytes: 47, alignmentCenters: [6, 30, 54, 78] },
  { version: 18, size: 89, totalDataBytes: 563, ecBytesPerBlock: 26, group1Blocks: 9, group1DataBytes: 43, group2Blocks: 4, group2DataBytes: 44, alignmentCenters: [6, 30, 56, 82] },
  { version: 19, size: 93, totalDataBytes: 627, ecBytesPerBlock: 26, group1Blocks: 3, group1DataBytes: 44, group2Blocks: 11, group2DataBytes: 45, alignmentCenters: [6, 30, 58, 86] },
  { version: 20, size: 97, totalDataBytes: 669, ecBytesPerBlock: 26, group1Blocks: 3, group1DataBytes: 41, group2Blocks: 13, group2DataBytes: 42, alignmentCenters: [6, 34, 62, 90] },
]

// GF(256) with primitive polynomial 0x11D.
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_EXP[i + 255] = x
    GF_LOG[x] = i
    x <<= 1
    if ((x & 0x100) !== 0) x ^= 0x11d
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i] ?? 1
    for (let j = 0; j < poly.length; j += 1) {
      const coeff = poly[j] ?? 0
      next[j] = (next[j] ?? 0) ^ coeff
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(coeff, factor)
    }
    poly = next
  }
  return poly
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const msg = new Uint8Array(data.length + ecCount)
  msg.set(data, 0)
  for (let i = 0; i < data.length; i += 1) {
    const coef = msg[i] ?? 0
    if (coef === 0) continue
    for (let j = 1; j < gen.length; j += 1) {
      msg[i + j] = (msg[i + j] ?? 0) ^ gfMul(gen[j] ?? 0, coef)
    }
  }
  return msg.subarray(data.length)
}

function pickSpec(byteLength: number): QrVersionSpec {
  for (const spec of QR_SPECS_M) {
    const countBits = spec.version <= 9 ? 8 : 16
    const maxBytes = Math.floor((spec.totalDataBytes * 8 - 4 - countBits) / 8)
    if (byteLength <= maxBytes) return spec
  }
  throw new RangeError(`QR payload too long (${String(byteLength)} bytes; max 666 bytes)`)
}

function pushBits(bits: number[], value: number, width: number): void {
  for (let i = width - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1)
  }
}

function buildCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = []
  pushBits(bits, 0b0100, 4) // Byte mode indicator
  pushBits(bits, bytes.length, spec.version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(bits, b, 8)
  const capacityBits = spec.totalDataBytes * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  for (let i = 0; i < terminator; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const data = new Uint8Array(spec.totalDataBytes)
  const rawBytes = bits.length / 8
  for (let i = 0; i < rawBytes; i += 1) {
    let val = 0
    for (let j = 0; j < 8; j += 1) val = (val << 1) | (bits[i * 8 + j] ?? 0)
    data[i] = val
  }
  const pads = [0xec, 0x11]
  for (let i = rawBytes; i < spec.totalDataBytes; i += 1) {
    data[i] = pads[(i - rawBytes) % 2] ?? 0xec
  }

  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let b = 0; b < spec.group1Blocks; b += 1) {
    const slice = data.subarray(offset, offset + spec.group1DataBytes)
    offset += spec.group1DataBytes
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeEc(slice, spec.ecBytesPerBlock))
  }
  for (let b = 0; b < spec.group2Blocks; b += 1) {
    const slice = data.subarray(offset, offset + spec.group2DataBytes)
    offset += spec.group2DataBytes
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeEc(slice, spec.ecBytesPerBlock))
  }

  const out: number[] = []
  const maxDataLen = Math.max(spec.group1DataBytes, spec.group2DataBytes)
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i] ?? 0)
    }
  }
  for (let i = 0; i < spec.ecBytesPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      if (i < ec.length) out.push(ec[i] ?? 0)
    }
  }
  return new Uint8Array(out)
}

function bchRemainder(value: number, generator: number, genBits: number): number {
  let v = value << (genBits - 1)
  for (let i = 31; i >= genBits - 1; i -= 1) {
    if (((v >>> i) & 1) !== 0) {
      v ^= generator << (i - (genBits - 1))
    }
  }
  return v
}

function createEmptyGrid(size: number): { modules: boolean[][]; reserved: boolean[][] } {
  const modules: boolean[][] = []
  const reserved: boolean[][] = []
  for (let r = 0; r < size; r += 1) {
    modules.push(new Array<boolean>(size).fill(false))
    reserved.push(new Array<boolean>(size).fill(false))
  }
  return { modules, reserved }
}

function setModule(
  modules: boolean[][],
  reserved: boolean[][],
  row: number,
  col: number,
  dark: boolean,
): void {
  const mRow = modules[row]
  const rRow = reserved[row]
  if (mRow === undefined || rRow === undefined || col < 0 || col >= mRow.length) return
  mRow[col] = dark
  rRow[col] = true
}

function placeFinder(modules: boolean[][], reserved: boolean[][], top: number, left: number): void {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr
      const c = left + dc
      if (r < 0 || c < 0 || r >= modules.length || c >= modules.length) continue
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
      const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
      const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
      setModule(modules, reserved, r, c, inOuter && (onBorder || inCenter))
    }
  }
}

function placeAlignment(modules: boolean[][], reserved: boolean[][], centerR: number, centerC: number): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
      setModule(modules, reserved, centerR + dr, centerC + dc, dark)
    }
  }
}

function placeFormatInfo(modules: boolean[][], reserved: boolean[][], mask: number): void {
  const size = modules.length
  // ECC Level M format indicator = 00.
  const data = (0b00 << 3) | (mask & 0x7)
  const bits = ((data << 10) | bchRemainder(data, 0x537, 11)) ^ 0x5412
  for (let i = 0; i < 15; i += 1) {
    const dark = ((bits >>> i) & 1) === 1
    if (i < 6) setModule(modules, reserved, i, 8, dark)
    else if (i < 8) setModule(modules, reserved, i + 1, 8, dark)
    else setModule(modules, reserved, size - 15 + i, 8, dark)

    if (i < 8) setModule(modules, reserved, 8, size - i - 1, dark)
    else if (i < 9) setModule(modules, reserved, 8, 15 - i, dark)
    else setModule(modules, reserved, 8, 15 - i - 1, dark)
  }
  setModule(modules, reserved, size - 8, 8, true)
}

function placeVersionInfo(modules: boolean[][], reserved: boolean[][], version: number): void {
  if (version < 7) return
  const size = modules.length
  const bits = (version << 12) | bchRemainder(version, 0x1f25, 13)
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) === 1
    const r = Math.floor(i / 3)
    const c = i % 3
    setModule(modules, reserved, size - 11 + c, r, dark)
    setModule(modules, reserved, r, size - 11 + c, dark)
  }
}

function maskMatches(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

function scorePenalty(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length
  let penalty = 0
  const evalRun = (length: number): number => (length >= 5 ? 3 + (length - 5) : 0)

  for (let r = 0; r < size; r += 1) {
    const row = modules[r]
    if (row === undefined) continue
    let run = 1
    for (let c = 1; c < size; c += 1) {
      if (row[c] === row[c - 1]) {
        run += 1
      } else {
        penalty += evalRun(run)
        run = 1
      }
    }
    penalty += evalRun(run)
  }

  for (let c = 0; c < size; c += 1) {
    let run = 1
    for (let r = 1; r < size; r += 1) {
      if (modules[r]?.[c] === modules[r - 1]?.[c]) {
        run += 1
      } else {
        penalty += evalRun(run)
        run = 1
      }
    }
    penalty += evalRun(run)
  }

  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const a = modules[r]?.[c]
      if (a === modules[r]?.[c + 1] && a === modules[r + 1]?.[c] && a === modules[r + 1]?.[c + 1]) {
        penalty += 3
      }
    }
  }

  // Penalty Rule 3: 1:1:3:1:1 finder-like pattern preceded or followed by 4 light modules.
  const hasRule3Pattern = (line: readonly boolean[]): boolean => {
    const n = line.length
    for (let i = 0; i <= n - 11; i += 1) {
      const a = line[i] === true && line[i + 1] === false && line[i + 2] === true && line[i + 3] === true && line[i + 4] === true && line[i + 5] === false && line[i + 6] === true
        && line[i + 7] === false && line[i + 8] === false && line[i + 9] === false && line[i + 10] === false
      const b = line[i] === false && line[i + 1] === false && line[i + 2] === false && line[i + 3] === false
        && line[i + 4] === true && line[i + 5] === false && line[i + 6] === true && line[i + 7] === true && line[i + 8] === true && line[i + 9] === false && line[i + 10] === true
      if (a || b) return true
    }
    return false
  }
  for (let r = 0; r < size; r += 1) {
    const row = modules[r]
    if (row !== undefined && hasRule3Pattern(row)) penalty += 40
  }
  for (let c = 0; c < size; c += 1) {
    const col: boolean[] = []
    for (let r = 0; r < size; r += 1) col.push(modules[r]?.[c] === true)
    if (hasRule3Pattern(col)) penalty += 40
  }

  let darkCount = 0
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]?.[c] === true) darkCount += 1
    }
  }
  const percent = (darkCount * 100) / (size * size)
  penalty += Math.floor(Math.abs(percent - 50) / 5) * 10
  return penalty
}

function buildMatrixWithMask(spec: QrVersionSpec, codewords: Uint8Array, mask: number): boolean[][] {
  const { modules, reserved } = createEmptyGrid(spec.size)
  placeFinder(modules, reserved, 0, 0)
  placeFinder(modules, reserved, 0, spec.size - 7)
  placeFinder(modules, reserved, spec.size - 7, 0)

  for (let i = 8; i < spec.size - 8; i += 1) {
    const dark = i % 2 === 0
    if (reserved[6]?.[i] !== true) setModule(modules, reserved, 6, i, dark)
    if (reserved[i]?.[6] !== true) setModule(modules, reserved, i, 6, dark)
  }

  const centers = spec.alignmentCenters
  for (const r of centers) {
    for (const c of centers) {
      const nearTopLeft = r < 9 && c < 9
      const nearTopRight = r < 9 && c > spec.size - 10
      const nearBottomLeft = r > spec.size - 10 && c < 9
      if (nearTopLeft || nearTopRight || nearBottomLeft) continue
      placeAlignment(modules, reserved, r, c)
    }
  }

  placeFormatInfo(modules, reserved, mask)
  placeVersionInfo(modules, reserved, spec.version)

  const totalBits = codewords.length * 8
  let bitIdx = 0
  let upward = true
  for (let right = spec.size - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1
    for (let vert = 0; vert < spec.size; vert += 1) {
      const r = upward ? spec.size - 1 - vert : vert
      for (let j = 0; j < 2; j += 1) {
        const c = right - j
        if (reserved[r]?.[c] === true) continue
        let dark = false
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >>> 3] ?? 0
          dark = ((byte >>> (7 - (bitIdx & 7))) & 1) === 1
          bitIdx += 1
        }
        if (maskMatches(mask, r, c)) dark = !dark
        const mRow = modules[r]
        if (mRow !== undefined) mRow[c] = dark
      }
    }
    upward = !upward
  }
  return modules
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const spec = pickSpec(bytes.length)
  const codewords = buildCodewords(bytes, spec)
  let best: boolean[][] | undefined
  let bestPenalty = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = buildMatrixWithMask(spec, codewords, mask)
    const penalty = scorePenalty(candidate)
    if (penalty < bestPenalty) {
      bestPenalty = penalty
      best = candidate
    }
  }
  return best ?? buildMatrixWithMask(spec, codewords, 0)
}

export function qrMatrixToSvgPath(
  matrix: readonly (readonly boolean[])[],
  quietZone = 4,
): { size: number; pathData: string } {
  const n = matrix.length
  const parts: string[] = []
  for (let r = 0; r < n; r += 1) {
    const row = matrix[r]
    if (row === undefined) continue
    let c = 0
    while (c < n) {
      if (row[c] !== true) {
        c += 1
        continue
      }
      const start = c
      while (c < n && row[c] === true) c += 1
      const width = c - start
      parts.push(`M${String(start + quietZone)},${String(r + quietZone)}h${String(width)}v1h-${String(width)}z`)
    }
  }
  return { size: n + quietZone * 2, pathData: parts.join('') }
}
