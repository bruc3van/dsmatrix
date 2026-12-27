// Console language: Chinese source strings, English from a dictionary.
// The choice is remembered per browser; switching reloads the page so module-level labels follow.

export type ConsoleLang = 'zh' | 'en'

const STORAGE_KEY = 'dsmatrix-console-lang'

function readSavedLang(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch (_storageUnavailable) {
    // Storage unavailable in restricted browser contexts: follow browser locale.
    return null
  }
}

function initial(): ConsoleLang {
  const saved = readSavedLang()
  if (saved === 'zh' || saved === 'en') return saved
  return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function syncLangCookie(code: ConsoleLang): void {
  try {
    document.cookie = 'dsmatrix_lang=' + code + '; Path=/; SameSite=Lax'
  } catch (_cookieUnavailable) {
    // Document cookie may be read-only in test shims or sandboxed contexts.
  }
}

export const lang: ConsoleLang = initial()
document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
syncLangCookie(lang)

// Load the English dictionary lazily so Chinese sessions avoid downloading ~436 KB of EN strings.
const EN: Record<string, string> = lang === 'en' ? (await import('./i18n-en.ts')).EN : {}

/** A Chinese source string in the current language. */
export function t(text: string): string {
  return lang === 'en' ? EN[text] ?? text : text
}

/** A template with {name} placeholders, translated first, then filled in. */
export function tf(template: string, values: Record<string, string | number | boolean | null | undefined>): string {
  return t(template).replace(/\{(\w+)\}/g, (match, key: string) => (values[key] === undefined ? match : String(values[key])))
}

export function setLang(next: ConsoleLang): void {
  try {
    localStorage.setItem(STORAGE_KEY, next)
  } catch (_storageUnavailable) {
    // The reload still applies the language cookie for this visit.
  }
  syncLangCookie(next)
  location.reload()
}
