import { ZH_CORE } from './locales/zh-core.ts'
import { ZH_FEATURES } from './locales/zh-features.ts'
import { EN_CORE } from './locales/en-core.ts'
import { EN_FEATURES } from './locales/en-features.ts'

export const zh: Record<string, string> = {
  ...ZH_CORE,
  ...ZH_FEATURES,
}

export const en: Record<string, string> = {
  ...EN_CORE,
  ...EN_FEATURES,
}
