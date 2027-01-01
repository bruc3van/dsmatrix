const ZERO_WIDTH_TEST_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/u

function isZeroWidthCodeUnit(code: number): boolean {
  return code === 0x200b
    || code === 0x200c
    || code === 0x200d
    || code === 0x2060
    || code === 0xfeff
    || code === 0x00ad
}

export function hasZeroWidthChars(input: string): boolean {
  return ZERO_WIDTH_TEST_RE.test(input)
}

export function stripZeroWidthWithMap(input: string): {
  readonly clean: string
  readonly toOrigIndex: Int32Array
} {
  const chars: string[] = []
  const indices: number[] = []
  for (let i = 0; i < input.length; i += 1) {
    if (isZeroWidthCodeUnit(input.charCodeAt(i))) continue
    chars.push(input.charAt(i))
    indices.push(i)
  }
  const toOrigIndex = new Int32Array(indices.length + 1)
  for (let i = 0; i < indices.length; i += 1) {
    toOrigIndex[i] = indices[i] ?? 0
  }
  toOrigIndex[indices.length] = input.length
  return {
    clean: chars.join(''),
    toOrigIndex,
  }
}

export function mapCleanSpanToOrig(
  toOrigIndex: Int32Array,
  cleanStart: number,
  cleanEnd: number,
  origLength: number,
): { readonly start: number; readonly end: number } {
  const start = toOrigIndex[cleanStart] ?? origLength
  const end = cleanEnd > cleanStart
    ? (toOrigIndex[cleanEnd - 1] ?? (origLength - 1)) + 1
    : start
  return { start, end }
}
