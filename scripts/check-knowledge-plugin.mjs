import { rmSync } from 'node:fs'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { initHarness, work } from './checks/knowledge-plugin/harness.mjs'
import { runManifestAndGuardrailsPhase } from './checks/knowledge-plugin/manifest-and-guardrails.mjs'
import { runSyncCorePhase } from './checks/knowledge-plugin/sync-core.mjs'
import { runCordisAndSelectionPhase } from './checks/knowledge-plugin/cordis-and-selection.mjs'
import { runPlaywrightE2ePhase } from './checks/knowledge-plugin/playwright-e2e.mjs'
import { runOverlayAndRegressionsPhase } from './checks/knowledge-plugin/overlay-and-regressions.mjs'
import { runDeliveryLimitsAndToolsPhase } from './checks/knowledge-plugin/delivery-limits-and-tools.mjs'

export const KNOWLEDGE_PLUGIN_SECTIONS = [
  "manifest-and-guardrails",
  "sync-core",
  "cordis-and-selection",
  "playwright-e2e",
  "overlay-and-regressions",
  "delivery-limits-and-tools"
]

const DEPENDENCIES = {
  'sync-core': ['manifest-and-guardrails'],
  'cordis-and-selection': ['sync-core'],
  'overlay-and-regressions': ['sync-core', 'cordis-and-selection'],
}

const { listSections, sections } = parseSectionArgs('check-knowledge-plugin', KNOWLEDGE_PLUGIN_SECTIONS, process.argv.slice(2), DEPENDENCIES)
if (listSections) {
  console.log(KNOWLEDGE_PLUGIN_SECTIONS.join('\n'))
} else {
  initHarness()
  const ctx = {}
  try {
    if (sections.has('manifest-and-guardrails')) await runManifestAndGuardrailsPhase(ctx)
    if (sections.has('sync-core')) await runSyncCorePhase(ctx)
    if (sections.has('cordis-and-selection')) await runCordisAndSelectionPhase(ctx)
    if (sections.has('playwright-e2e')) await runPlaywrightE2ePhase(ctx)
    if (sections.has('overlay-and-regressions')) await runOverlayAndRegressionsPhase(ctx)
    if (sections.has('delivery-limits-and-tools')) await runDeliveryLimitsAndToolsPhase(ctx)
  } finally {
    if (ctx.clientFiber1 !== undefined) await ctx.clientFiber1.dispose()
    if (ctx.hostFiber !== undefined) await ctx.hostFiber.dispose()
    if (ctx.gatewayFiber !== undefined) await ctx.gatewayFiber.dispose()
    if (ctx.typertFiber !== undefined) await ctx.typertFiber.dispose()
    if (ctx.app !== undefined) await ctx.app.close()
    else if (ctx.db !== undefined) await ctx.db.close()
    if (work) rmSync(work, { recursive: true, force: true })
  }
}
