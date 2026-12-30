import { rmSync } from 'node:fs'
import { describe, test } from 'node:test'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { initHarness, scratch } from './checks/pro-extensions/harness.mjs'
import { runHooksAndNetworkPhase } from './checks/pro-extensions/hooks-and-network.mjs'
import { runUpdaterAndFeedsPhase } from './checks/pro-extensions/updater-and-feeds.mjs'
import { runMarketAndRuntimePhase } from './checks/pro-extensions/market-and-runtime.mjs'
import { runDialogsAndPreloadPhase } from './checks/pro-extensions/dialogs-and-preload.mjs'
import { runOverlayAndHardeningPhase } from './checks/pro-extensions/overlay-and-hardening.mjs'
import { runRegressionsPhase } from './checks/pro-extensions/regressions.mjs'

export const PRO_EXTENSIONS_SECTIONS = [
  "hooks-and-network",
  "updater-and-feeds",
  "market-and-runtime",
  "dialogs-and-preload",
  "overlay-and-hardening",
  "regressions"
]

const DEPENDENCIES = {
  'updater-and-feeds': ['hooks-and-network'],
  'market-and-runtime': ['hooks-and-network'],
  'dialogs-and-preload': ['hooks-and-network', 'market-and-runtime'],
  'overlay-and-hardening': ['hooks-and-network'],
  'regressions': ['hooks-and-network', 'overlay-and-hardening'],
}

const { listSections, sections } = parseSectionArgs('check-pro-extensions', PRO_EXTENSIONS_SECTIONS, process.argv.slice(2), DEPENDENCIES)
if (listSections) {
  console.log(PRO_EXTENSIONS_SECTIONS.join('\n'))
} else {
  initHarness()
  describe('pro extensions integration', () => {
    test('pro desktop hooks, data home, network, runtime, updater, shell pages, and Electron 302 updater probe', async () => {
      const ctx = {}
      try {
        if (sections.has('hooks-and-network')) await runHooksAndNetworkPhase(ctx)
        if (sections.has('updater-and-feeds')) await runUpdaterAndFeedsPhase(ctx)
        if (sections.has('market-and-runtime')) await runMarketAndRuntimePhase(ctx)
        if (sections.has('dialogs-and-preload')) await runDialogsAndPreloadPhase(ctx)
        if (sections.has('overlay-and-hardening')) await runOverlayAndHardeningPhase(ctx)
        if (sections.has('regressions')) await runRegressionsPhase(ctx)
        console.log('✓ check-pro-extensions ok')
      } finally {
        if (scratch) rmSync(scratch, { recursive: true, force: true })
      }
    })
  })
}
