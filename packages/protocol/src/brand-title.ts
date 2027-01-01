export const KNOWN_BRAND_TITLES = [
  'DeepSeek Harness',
  'DSH 本地构建',
  'DSH Local Build',
  'Lokaler DSH-Build',
  'Compilación local de DSH',
  'Version locale de DSH',
  'DSHローカルビルド',
  'Versão local do DSH',
  'Локальная сборка DSH',
  'DS矩阵',
  'DSMatrix',
] as const

const BRAND_PREFIX_BOUNDARY = /^[\s—–\-:·|]/u

function hasBrandPrefix(title: string, brand: string): boolean {
  if (!title.startsWith(brand)) return false
  const rest = title.slice(brand.length)
  return rest === '' || BRAND_PREFIX_BOUNDARY.test(rest)
}

export function rewriteBrandTitle(
  title: string,
  targetName: string,
  previousBrandName?: string,
): { title: string; matched: boolean } {
  if (title === targetName || title.endsWith(` — ${targetName}`)) {
    return { title, matched: true }
  }
  const candidates = Array.from(new Set([
    ...KNOWN_BRAND_TITLES,
    ...(previousBrandName !== undefined && previousBrandName !== '' ? [previousBrandName] : []),
  ])).sort((a, b) => b.length - a.length)

  for (const candidate of candidates) {
    if (candidate === targetName) continue
    if (title === candidate) {
      return { title: targetName, matched: true }
    }
  }
  for (const candidate of candidates) {
    if (candidate === targetName) continue
    const suffix = ` — ${candidate}`
    if (title.endsWith(suffix)) {
      return { title: `${title.slice(0, -candidate.length)}${targetName}`, matched: true }
    }
  }
  if (hasBrandPrefix(title, targetName)) {
    return { title, matched: true }
  }
  for (const candidate of candidates) {
    if (candidate === targetName) continue
    if (hasBrandPrefix(title, candidate)) {
      return { title: `${targetName}${title.slice(candidate.length)}`, matched: true }
    }
  }
  return { title, matched: false }
}
