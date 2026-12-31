import { LAYOUT_BASE_CSS } from './styles/layout-base.ts'
import { FORMS_CONTROLS_CSS } from './styles/forms-controls.ts'
import { MODALS_AND_KB_BROWSER_CSS } from './styles/modals-and-kb-browser.ts'
import { KB_MARKDOWN_AND_SKILLS_CSS } from './styles/kb-markdown-and-skills.ts'
import { BANNERS_AND_SELECTS_CSS } from './styles/banners-and-selects.ts'
import { EXECUTION_AND_IM_CSS } from './styles/execution-and-im.ts'
import { DRAWER_AND_NAV_CSS } from './styles/drawer-and-nav.ts'

const STYLE_ID = 'dsmatrix-workbench-style'

export const CSS = [
  LAYOUT_BASE_CSS,
  FORMS_CONTROLS_CSS,
  MODALS_AND_KB_BROWSER_CSS,
  KB_MARKDOWN_AND_SKILLS_CSS,
  BANNERS_AND_SELECTS_CSS,
  EXECUTION_AND_IM_CSS,
  DRAWER_AND_NAV_CSS,
].join('\n')

export function adoptStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (el === null) {
    el = document.createElement('style')
    el.id = STYLE_ID
    document.head.appendChild(el)
  }
  el.textContent = CSS
  return () => {
    document.getElementById(STYLE_ID)?.remove()
  }
}
