import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const STATIC_ASSETS = ['index.html', 'tokens.css', 'style.css', 'logo.svg']

function loadEsbuild(rootDir) {
  const candidates = [
    join(rootDir, 'apps', 'console', 'package.json'),
    join(rootDir, 'package.json'),
  ]
  for (const anchor of candidates) {
    if (!existsSync(anchor)) continue
    try {
      return createRequire(anchor)('esbuild')
    } catch (_resolveFailed) {
      // Try next workspace resolution anchor.
    }
  }
  throw new Error('build-console: could not resolve esbuild from apps/console or workspace root')
}

function tryRemoveDir(dirPath) {
  try {
    rmSync(dirPath, { recursive: true, force: true })
  } catch (_cleanupFailed) {
    // Best-effort cleanup of staging or backup build directory.
  }
}

function tryRestoreBackup(backupDir, distDir) {
  try {
    renameSync(backupDir, distDir)
  } catch (_restoreFailed) {
    // Best-effort rollback of previous console dist directory.
  }
}

export async function buildConsole({ rootDir = ROOT_DIR } = {}) {
  const consoleDir = join(rootDir, 'apps', 'console')
  const srcDir = join(consoleDir, 'src')
  const distDir = join(consoleDir, 'dist')

  const appEntry = join(srcDir, 'app.ts')
  if (!existsSync(appEntry)) {
    throw new Error(`build-console: missing entry point ${appEntry}`)
  }
  const entryPoints = [appEntry]

  const nonce = `${String(process.pid)}-${randomBytes(6).toString('hex')}`
  const stagingDir = join(consoleDir, `.dist-staging-${nonce}`)
  const backupDir = join(consoleDir, `.dist-old-${nonce}`)

  mkdirSync(stagingDir, { recursive: true })
  try {
    const { build } = loadEsbuild(rootDir)
    await build({
      entryPoints,
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      outdir: stagingDir,
      entryNames: '[name]',
      chunkNames: 'chunk-[name]-[hash]',
      logLevel: 'warning',
    })

    for (const asset of STATIC_ASSETS) {
      const src = join(consoleDir, asset)
      if (!existsSync(src)) {
        throw new Error(`build-console: missing static asset ${src}`)
      }
      copyFileSync(src, join(stagingDir, asset))
    }

    // Enforce flat single-level output compatible with `/console/:file` static route.
    const entries = readdirSync(stagingDir, { withFileTypes: true })
    const nestedDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    if (nestedDirs.length > 0) {
      throw new Error(`build-console: apps/console/dist must stay flat, found directories: ${nestedDirs.join(', ')}`)
    }
    const appBundle = join(stagingDir, 'app.js')
    if (!existsSync(appBundle)) {
      throw new Error('build-console: missing compiled apps/console/dist/app.js')
    }
    if (!readFileSync(appBundle, 'utf8').includes('DSMatrix')) {
      throw new Error('build-console: compiled apps/console/dist/app.js must retain DSMatrix brand string')
    }

    let backedUp = false
    if (existsSync(distDir)) {
      renameSync(distDir, backupDir)
      backedUp = true
    }
    try {
      renameSync(stagingDir, distDir)
    } catch (swapError) {
      if (backedUp && !existsSync(distDir)) {
        tryRestoreBackup(backupDir, distDir)
      }
      throw swapError
    }
    if (backedUp) tryRemoveDir(backupDir)

    return { distDir, entryCount: entryPoints.length, assetCount: entries.length }
  } catch (error) {
    tryRemoveDir(stagingDir)
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const result = await buildConsole()
  console.log(`build:console ok (${result.entryCount} entries -> ${result.assetCount} flat files in apps/console/dist)`)
}
