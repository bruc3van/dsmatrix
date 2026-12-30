import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

export const ROOT_DIR = resolve(import.meta.dirname, '../../..')
export let scratch = ''

export function initHarness() {
  if (scratch === '') {
    scratch = mkdtempSync(join(tmpdir(), 'dsmatrix-pro-ext-'))
  }
}

export async function bundleAndImport(relPath, outName, extraOptions = {}) {
  const out = join(scratch, `${outName}.mjs`)
  await build({
    entryPoints: [join(ROOT_DIR, relPath)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['electron'],
    outfile: out,
    logLevel: 'silent',
    ...extraOptions,
  })
  return import(pathToFileURL(out).href)
}
