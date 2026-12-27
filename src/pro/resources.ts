import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import { BUNDLED_PLUGIN_NAME } from './bundled-market/index.ts'

export { writeAtomicFile } from './atomic-file.ts'
export { PRO_WELCOME_BRAND_SVG } from './brand-mark.ts'

export function shellPreloadPath(moduleUrl: string): string {
  const adjacent = fileURLToPath(new URL('./pro-shell-preload.cjs', moduleUrl))
  if (existsSync(adjacent)) return adjacent
  if (!app.isPackaged) {
    return join(process.cwd(), '.build', 'pro-shell-preload.cjs')
  }
  return adjacent
}

export function resolveResourceDirs(): {
  readonly resourcesDir: string
  readonly workbenchPluginDir: string
  readonly workbenchPluginEntry: string | undefined
  readonly knowledgePluginDir: string
  readonly knowledgePluginEntry: string | undefined
  readonly enterpriseHostPluginDir: string
  readonly enterpriseHostPluginEntry: string | undefined
  readonly iconsDir: string
  readonly bundledMarketDir: string | undefined
  readonly bundledOverlayFile: string | undefined
} {
  const packaged = app.isPackaged
  const resourcesDir = packaged && typeof process.resourcesPath === 'string'
    ? process.resourcesPath
    : process.cwd()
  const packagedWorkbench = join(resourcesDir, 'workbench-plugin')
  const devWorkbench = join(process.cwd(), '.build', 'workbench-plugin')
  const workbenchPluginDir = existsSync(join(packagedWorkbench, 'package.json'))
    ? packagedWorkbench
    : !packaged && existsSync(join(devWorkbench, 'package.json'))
      ? devWorkbench
      : packagedWorkbench

  const entryCandidate = join(workbenchPluginDir, 'lib', 'index.js')
  const workbenchPluginEntry = existsSync(entryCandidate) ? entryCandidate : undefined

  const packagedKnowledge = join(resourcesDir, 'knowledge-plugin')
  const devKnowledge = join(process.cwd(), '.build', 'knowledge-plugin')
  const knowledgePluginDir = existsSync(join(packagedKnowledge, 'package.json'))
    ? packagedKnowledge
    : !packaged && existsSync(join(devKnowledge, 'package.json'))
      ? devKnowledge
      : packagedKnowledge
  const knowledgeEntryCandidate = join(knowledgePluginDir, 'lib', 'index.js')
  const knowledgePluginEntry = existsSync(knowledgeEntryCandidate) ? knowledgeEntryCandidate : undefined

  const packagedEnterpriseHost = join(resourcesDir, 'enterprise-host-plugin')
  const devEnterpriseHost = join(process.cwd(), '.build', 'enterprise-host-plugin')
  const enterpriseHostPluginDir = existsSync(join(packagedEnterpriseHost, 'package.json'))
    ? packagedEnterpriseHost
    : !packaged && existsSync(join(devEnterpriseHost, 'package.json'))
      ? devEnterpriseHost
      : packagedEnterpriseHost
  const enterpriseHostEntryCandidate = join(enterpriseHostPluginDir, 'lib', 'index.js')
  const enterpriseHostPluginEntry = existsSync(enterpriseHostEntryCandidate) ? enterpriseHostEntryCandidate : undefined

  const packagedIcons = join(resourcesDir, 'pro-icons')
  const devIcons = join(process.cwd(), 'resources')
  const iconsDir = existsSync(packagedIcons) || packaged ? packagedIcons : devIcons

  const packagedMarketNested = join(resourcesDir, 'bundled-plugins', BUNDLED_PLUGIN_NAME)
  const packagedMarketFlat = join(resourcesDir, BUNDLED_PLUGIN_NAME)
  const devBuiltMarket = join(process.cwd(), '.build', 'bundled-plugins', BUNDLED_PLUGIN_NAME)
  const devMarket = join(process.cwd(), 'bundled-plugins', BUNDLED_PLUGIN_NAME)
  const bundledMarketDir = existsSync(join(packagedMarketNested, 'package.json'))
    ? packagedMarketNested
    : existsSync(join(packagedMarketFlat, 'package.json'))
      ? packagedMarketFlat
      : !packaged && existsSync(join(devBuiltMarket, 'package.json'))
        ? devBuiltMarket
        : !packaged && existsSync(join(devMarket, 'package.json'))
          ? devMarket
          : undefined

  const packagedOverlay = join(resourcesDir, 'pro-overlay.patch.yml')
  const devOverlay = join(process.cwd(), 'src', 'pro', 'pro-overlay.patch.yml')
  const bundledOverlayFile = existsSync(packagedOverlay)
    ? packagedOverlay
    : !packaged && existsSync(devOverlay)
      ? devOverlay
      : undefined

  return { resourcesDir, workbenchPluginDir, workbenchPluginEntry, knowledgePluginDir, knowledgePluginEntry, enterpriseHostPluginDir, enterpriseHostPluginEntry, iconsDir, bundledMarketDir, bundledOverlayFile }
}

export function readPackageVersion(): string {
  try {
    const manifestPath = join(app.getAppPath(), 'package.json')
    if (existsSync(manifestPath)) {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.trim() !== '') {
        return parsed.version.trim()
      }
    }
  } catch {
    // fallback to Electron app.getVersion()
  }
  return app.getVersion()
}

export function resolveKeychainRuntimeRoot(runtimeAnchor: string): string {
  const candidates = [
    runtimeAnchor ? dirname(dirname(dirname(runtimeAnchor))) : '',
    join(app.getAppPath(), 'dsh'),
    app.getAppPath(),
    ...(app.isPackaged ? [] : [process.cwd()]),
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(join(candidate, 'package.json'))) {
      return candidate
    }
  }
  return app.isPackaged ? app.getAppPath() : process.cwd()
}
