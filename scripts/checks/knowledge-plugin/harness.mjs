import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const root = process.cwd()
export const pluginDir = join(root, '.build', 'knowledge-plugin')
export let work = ''
export function initHarness() {
  if (work === '') {
    work = mkdtempSync(join(tmpdir(), 'dsmatrix-kb-plugin-'))
  }
}
