import { rmSync } from 'node:fs'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { initHarness, tempDir } from './checks/workbench-plugin/harness.mjs'
import { runHostAndAssetsPhase } from './checks/workbench-plugin/host-and-assets.mjs'
import { runDesktopPanelsCorePhase } from './checks/workbench-plugin/desktop-panels-core.mjs'
import { runDesktopPanelsModalsPhase } from './checks/workbench-plugin/desktop-panels-modals.mjs'
import { runDesktopPanelsTabsPhase } from './checks/workbench-plugin/desktop-panels-tabs.mjs'
import { runWebManagedModePhase } from './checks/workbench-plugin/web-managed-mode.mjs'
import { runUiGuardrailsAndTabsPhase } from './checks/workbench-plugin/ui-guardrails-and-tabs.mjs'
import { runImAndRegressionsPhase } from './checks/workbench-plugin/im-and-regressions.mjs'

export const WORKBENCH_PLUGIN_SECTIONS = [
  "host-and-assets",
  "desktop-panels-core",
  "desktop-panels-modals",
  "desktop-panels-tabs",
  "web-managed-mode",
  "ui-guardrails-and-tabs",
  "im-and-regressions"
]

const DEPENDENCIES = {
  'desktop-panels-modals': ['desktop-panels-core'],
  'desktop-panels-tabs': ['desktop-panels-core', 'desktop-panels-modals'],
  'web-managed-mode': ['desktop-panels-core'],
  'ui-guardrails-and-tabs': ['host-and-assets', 'desktop-panels-core', 'desktop-panels-modals'],
  'im-and-regressions': ['desktop-panels-core', 'ui-guardrails-and-tabs'],
}

const { listSections, sections } = parseSectionArgs('check-workbench-plugin', WORKBENCH_PLUGIN_SECTIONS, process.argv.slice(2), DEPENDENCIES)
if (listSections) {
  console.log(WORKBENCH_PLUGIN_SECTIONS.join('\n'))
} else {
  initHarness()
  const ctx = {
    _runImAndRegressions: sections.has('im-and-regressions') ? runImAndRegressionsPhase : null,
  }
  try {
    if (sections.has('host-and-assets')) await runHostAndAssetsPhase(ctx)
    if (sections.has('desktop-panels-core')) await runDesktopPanelsCorePhase(ctx)
    if (sections.has('desktop-panels-modals')) await runDesktopPanelsModalsPhase(ctx)
    if (sections.has('desktop-panels-tabs')) await runDesktopPanelsTabsPhase(ctx)
    if (sections.has('web-managed-mode')) await runWebManagedModePhase(ctx)
    if (sections.has('ui-guardrails-and-tabs')) await runUiGuardrailsAndTabsPhase(ctx)
    console.log('✓ client bundle runtime smoke check passed for unified enterprise and personal panels (including Agent runtime onboarding, KnowledgeTab, DiagnosticsSection, SecurityGuardrailsSection & ConfirmModal)')
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }
}
