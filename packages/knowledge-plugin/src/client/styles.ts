import { PANEL_AND_CONTROLS_CSS } from './styles/panel-and-controls.ts'
import { TREE_AND_BUTTONS_CSS } from './styles/tree-and-buttons.ts'
import { PREVIEW_AND_MODALS_CSS } from './styles/preview-and-modals.ts'

const STYLE_ID = 'dsmatrix-knowledge-styles'

export const CSS = [
  PANEL_AND_CONTROLS_CSS,
  TREE_AND_BUTTONS_CSS,
  PREVIEW_AND_MODALS_CSS,
].join('\n')

let styleRefCount = 0

export function ensureStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  let el = document.getElementById(STYLE_ID)
  if (el === null) {
    el = document.createElement('style')
    el.id = STYLE_ID
    el.textContent = CSS
    document.head.appendChild(el)
  }
  styleRefCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    styleRefCount = Math.max(0, styleRefCount - 1)
    if (styleRefCount === 0) {
      document.getElementById(STYLE_ID)?.remove()
    }
  }
}
