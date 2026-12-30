import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const APP_DIR = fileURLToPath(new URL('../../..', import.meta.url))
export const PLUGIN_DIR = join(APP_DIR, '.build', 'workbench-plugin')
export let manifest = null
export let clientBundle = ''
export let tempDir = ''
export function initHarness() {
  if (tempDir !== '') return
  assert.ok(existsSync(join(PLUGIN_DIR, 'package.json')), 'missing .build/workbench-plugin/package.json (run npm run build)')
  assert.ok(existsSync(join(PLUGIN_DIR, 'lib', 'index.js')), 'missing .build/workbench-plugin/lib/index.js')
  assert.ok(existsSync(join(PLUGIN_DIR, 'lib', 'client.js')), 'missing .build/workbench-plugin/lib/client.js')
  manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
  clientBundle = readFileSync(join(PLUGIN_DIR, 'lib', 'client.js'), 'utf8')
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-workbench-plugin-check-'))
}
export const loadHostModule = () => import(pathToFileURL(join(PLUGIN_DIR, 'lib', 'index.js')).href)
