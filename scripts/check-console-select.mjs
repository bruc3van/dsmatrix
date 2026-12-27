/**
 * Regression checks for customizable <select>: Chromium shows picker contents
 * inline when picker layout is styled without :open, and the closed control
 * needs selectedcontent to clip long option labels instead of overflowing.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const ui = readFileSync('apps/console/src/ui.ts', 'utf8')
const css = readFileSync('apps/console/style.css', 'utf8')
const models = readFileSync('apps/console/src/page-models.ts', 'utf8')

assert.match(ui, /h\('select',[\s\S]*h\('button', \{\}, h\('selectedcontent'\)\)[\s\S]*options\.map/)
assert.match(css, /select > button > selectedcontent \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/)
assert.match(css, /select \{[^}]*overflow: clip;[^}]*white-space: nowrap;/)
assert.match(css, /select:open::picker\(select\) \{\s*width: max-content;/)
assert.equal(css.includes('select::picker(select) {\n      width: max-content;'), false)
assert.match(models, /const pickerButton(?::\s*[^=]+)?\s*=\s*h\('button', \{\}, h\('selectedcontent'\)\)/)
const replaceCalls = models.match(/picker\.replaceChildren\([^\n]+/g) ?? []
assert.equal(replaceCalls.length >= 4, true)
assert.equal(replaceCalls.every(call => call.startsWith('picker.replaceChildren(pickerButton')), true)

console.log('console-select: PASS (closed selects clip labels and picker layout is open-only)')
