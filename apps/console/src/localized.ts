// LocalizedText values shared by market, MCP presets, and profile pickers.
import { lang } from './i18n.ts'

export type LocalizedText = string | Record<string, string | undefined> | null | undefined

/** One language of an index's LocalizedText. */
export function loc(value: LocalizedText): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  return (lang === 'en' ? value.en : value.zh ?? value['zh-cn'] ?? value['zh-hans']) ?? value.en ?? Object.values(value)[0] ?? ''
}
