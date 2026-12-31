/**
 * Build `.build/knowledge-plugin/` containing `@dsmatrix/plugin-knowledge`
 * (ESM host entry with `minifyIdentifiers: false` + ModuleLoader-wrapped React
 * CJS client bundle + manifest derived from `packages/knowledge-plugin/package.json`).
 */

import { build } from 'esbuild'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const APP_DIR = fileURLToPath(new URL('..', import.meta.url))
const PKG_DIR = join(APP_DIR, 'packages', 'knowledge-plugin')
const OUT_DIR = join(APP_DIR, '.build', 'knowledge-plugin')
const LIB_DIR = join(OUT_DIR, 'lib')

export const PLUGIN_PACKAGE_NAME = '@dsmatrix/plugin-knowledge'

const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]
const CLIENT_EXTERNAL_SET = new Set(CLIENT_EXTERNALS)

export async function buildKnowledgePlugin() {
  rmSync(OUT_DIR, { recursive: true, force: true })
  mkdirSync(LIB_DIR, { recursive: true })

  const hostOut = join(LIB_DIR, 'index.js')
  await build({
    entryPoints: [join(PKG_DIR, 'src', 'host', 'index.ts')],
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
    throw new Error('knowledge-plugin host bundle did not export apply()')
  }

  const clientOut = join(LIB_DIR, 'client.js')
  await build({
    entryPoints: [join(PKG_DIR, 'src', 'client', 'index.ts')],
    outfile: clientOut,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    keepNames: true,
    jsx: 'automatic',
    external: CLIENT_EXTERNALS,
    banner: {
      js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_PACKAGE_NAME)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`,
    },
    footer: {
      js: 'return module.exports; } });',
    },
    logLevel: 'warning',
  })

  const builtClientCode = readFileSync(clientOut, 'utf8')
  const unknownClientRequires = [...builtClientCode.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/gu)]
    .map((m) => m[1])
    .filter((spec) => !CLIENT_EXTERNAL_SET.has(spec))
  if (unknownClientRequires.length > 0) {
    throw new Error(`knowledge-plugin client bundle emitted non-platform require(s): ${[...new Set(unknownClientRequires)].join(', ')}`)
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
      './client': './lib/client.js',
      './package.json': './package.json',
    },
    dsh: sourceManifest.dsh,
  }

  writeFileSync(join(OUT_DIR, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log('[build-knowledge-plugin] built', OUT_DIR)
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
  await buildKnowledgePlugin()
}
