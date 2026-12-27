import { build } from 'esbuild'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PRO_WELCOME_BRAND_SVG } from '../src/pro/brand-mark.ts'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const BUILD_DIR = join(ROOT_DIR, '.build')
const UPSTREAM_DESKTOP_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop')

function assertSandboxedPreloadBundle(bundlePath) {
  const code = readFileSync(bundlePath, 'utf8')
  const disallowed = []
  for (const match of code.matchAll(/\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/gu)) {
    if (match[1] !== 'electron') disallowed.push(match[1])
  }
  if (disallowed.length > 0) {
    throw new Error(
      `sandboxed preload bundle ${bundlePath} contains non-electron require()/import(): ${[...new Set(disallowed)].join(', ')}`,
    )
  }
}

export async function buildProArtifacts({ stageToUpstreamLib = true } = {}) {
  mkdirSync(BUILD_DIR, { recursive: true })
  rmSync(join(BUILD_DIR, 'policy-plugin.mjs'), { force: true })

  await Promise.all([
    build({
      entryPoints: [join(ROOT_DIR, 'src', 'pro', 'extension.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['electron', 'node:*'],
      outfile: join(BUILD_DIR, 'pro-extension.mjs'),
    }),
    build({
      entryPoints: [join(ROOT_DIR, 'src', 'pro', 'preload-addon.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'es2024',
      external: ['electron'],
      outfile: join(BUILD_DIR, 'pro-preload.cjs'),
    }),
    build({
      entryPoints: [join(ROOT_DIR, 'src', 'pro', 'shell-preload.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'es2024',
      external: ['electron'],
      outfile: join(BUILD_DIR, 'pro-shell-preload.cjs'),
    }),
    build({
      entryPoints: [join(ROOT_DIR, 'src', 'pro', 'enterprise', 'plugin-manager-guard.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      external: ['node:*'],
      outfile: join(BUILD_DIR, 'pro-plugin-manager-guard.cjs'),
    }),
  ])

  assertSandboxedPreloadBundle(join(BUILD_DIR, 'pro-preload.cjs'))
  assertSandboxedPreloadBundle(join(BUILD_DIR, 'pro-shell-preload.cjs'))
  writeFileSync(join(BUILD_DIR, 'welcome-brand.svg'), PRO_WELCOME_BRAND_SVG, 'utf8')

  const buildWorkbenchScript = join(ROOT_DIR, 'scripts', 'build-workbench-plugin.mjs')
  if (existsSync(buildWorkbenchScript)) {
    const { buildWorkbenchPlugin } = await import('./build-workbench-plugin.mjs')
    await buildWorkbenchPlugin()
  }
  const buildKnowledgeScript = join(ROOT_DIR, 'scripts', 'build-knowledge-plugin.mjs')
  if (existsSync(buildKnowledgeScript)) {
    const { buildKnowledgePlugin } = await import('./build-knowledge-plugin.mjs')
    await buildKnowledgePlugin()
  }
  const buildEnterpriseHostScript = join(ROOT_DIR, 'scripts', 'build-enterprise-host-plugin.mjs')
  if (existsSync(buildEnterpriseHostScript)) {
    const { buildEnterpriseHostPlugin } = await import('./build-enterprise-host-plugin.mjs')
    await buildEnterpriseHostPlugin()
  }

  if (stageToUpstreamLib && existsSync(UPSTREAM_DESKTOP_DIR)) {
    const upstreamLibDir = join(UPSTREAM_DESKTOP_DIR, 'lib')
    const upstreamTypesDir = join(UPSTREAM_DESKTOP_DIR, 'lib', 'types')
    mkdirSync(upstreamLibDir, { recursive: true })
    mkdirSync(upstreamTypesDir, { recursive: true })
    copyFileSync(join(BUILD_DIR, 'pro-extension.mjs'), join(upstreamLibDir, 'pro-extension.mjs'))
    copyFileSync(join(BUILD_DIR, 'pro-preload.cjs'), join(upstreamLibDir, 'pro-preload.cjs'))
    copyFileSync(join(BUILD_DIR, 'pro-shell-preload.cjs'), join(upstreamLibDir, 'pro-shell-preload.cjs'))
    copyFileSync(join(BUILD_DIR, 'pro-plugin-manager-guard.cjs'), join(upstreamLibDir, 'pro-plugin-manager-guard.cjs'))
    copyFileSync(join(BUILD_DIR, 'pro-preload.cjs'), join(upstreamTypesDir, 'pro-preload.cjs'))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await buildProArtifacts()
  console.log('build:pro ok')
}
