/**
 * Build `.build/enterprise-host-plugin/` containing `@dsmatrix/plugin-enterprise-host`
 * (host-only ESM bundle, zero Client code, zero `@deepseek-ai/*` or `zod` imports).
 */

import { build } from 'esbuild'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const APP_DIR = fileURLToPath(new URL('..', import.meta.url))
const PKG_DIR = join(APP_DIR, 'packages', 'enterprise-host-plugin')
const OUT_DIR = join(APP_DIR, '.build', 'enterprise-host-plugin')
const LIB_DIR = join(OUT_DIR, 'lib')

export const PLUGIN_PACKAGE_NAME = '@dsmatrix/plugin-enterprise-host'

export async function buildEnterpriseHostPlugin() {
  rmSync(OUT_DIR, { recursive: true, force: true })
  mkdirSync(LIB_DIR, { recursive: true })

  const hostOut = join(LIB_DIR, 'index.js')
  await build({
    entryPoints: [join(PKG_DIR, 'src', 'index.ts')],
    outfile: hostOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node22'],
    minifySyntax: true,
    minifyWhitespace: true,
    minifyIdentifiers: false,
    keepNames: true,
    logLevel: 'warning',
  })

  const imported = await import(pathToFileURL(resolve(hostOut)).href + '?t=' + String(Date.now()))
  if (typeof imported.apply !== 'function') {
    throw new Error('enterprise-host-plugin bundle did not export apply()')
  }

  const sourceManifest = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'))
  const manifest = {
    name: PLUGIN_PACKAGE_NAME,
    version: sourceManifest.version,
    private: true,
    type: 'module',
    main: './lib/index.js',
    exports: {
      '.': './lib/index.js',
      './package.json': './package.json',
    },
  }

  writeFileSync(join(OUT_DIR, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log('[build-enterprise-host-plugin] built', OUT_DIR)
  return OUT_DIR
}

function isDirectRun() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href
  }
}

if (isDirectRun()) {
  await buildEnterpriseHostPlugin()
}
