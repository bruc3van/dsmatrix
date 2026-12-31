// English for the console. Keys are the Chinese source strings, exactly as written in the code.
import { EN_CORE } from './i18n-en/core.ts'
import { EN_MODELS_IDENTITY } from './i18n-en/models-identity.ts'
import { EN_UX_OVERVIEW } from './i18n-en/ux-overview.ts'
import { EN_COPY_POLISH } from './i18n-en/copy-polish.ts'
import { EN_KNOWLEDGE } from './i18n-en/knowledge.ts'
import { EN_SECURITY_NAVIGATION } from './i18n-en/security-navigation.ts'
import { EN_RECENT_FEATURES } from './i18n-en/recent-features.ts'
import { EN_PROFILES_UX } from './i18n-en/profiles-ux.ts'

export const EN: Record<string, string> = {
  ...EN_CORE,
  ...EN_MODELS_IDENTITY,
  ...EN_UX_OVERVIEW,
  ...EN_COPY_POLISH,
  ...EN_KNOWLEDGE,
  ...EN_SECURITY_NAVIGATION,
  ...EN_RECENT_FEATURES,
  ...EN_PROFILES_UX,
}
