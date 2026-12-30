/**
 * The enterprise reconciler and managed sources, without Electron.
 *
 * Reconcile: idempotent, drift-correcting, never touching what it did not
 * write, and fully removable. Sources: personal / file / server / invalid,
 * signed file mode, and fail-closed handling of broken files.
 */
import { rmSync } from 'node:fs'
import { after, describe } from 'node:test'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { initHarness, work } from './checks/enterprise-reconcile/harness.mjs'
import { registerCoreReconcileTests } from './checks/enterprise-reconcile/core-reconcile.mjs'
import { registerOfflineAndSyncTests } from './checks/enterprise-reconcile/offline-and-sync.mjs'
import { registerGuardsAndDriftTests } from './checks/enterprise-reconcile/guards-and-drift.mjs'
import { registerPluginPoliciesTests } from './checks/enterprise-reconcile/plugin-policies.mjs'
import { registerControllerLifecycleTests } from './checks/enterprise-reconcile/controller-lifecycle.mjs'
import { registerReconcilerPhasesTests } from './checks/enterprise-reconcile/reconciler-phases.mjs'
import { registerCloudAndTiersTests } from './checks/enterprise-reconcile/cloud-and-tiers.mjs'

export const ENTERPRISE_RECONCILE_SECTIONS = [
  'core-reconcile',
  'offline-and-sync',
  'guards-and-drift',
  'plugin-policies',
  'controller-lifecycle',
  'reconciler-phases',
  'cloud-and-tiers',
]

const { listSections, sections } = parseSectionArgs('check-enterprise-reconcile', ENTERPRISE_RECONCILE_SECTIONS)
if (listSections) {
  console.log(ENTERPRISE_RECONCILE_SECTIONS.join('\n'))
} else {
  initHarness()
  describe('enterprise reconcile and controller', () => {
    after(() => {
      if (work) rmSync(work, { recursive: true, force: true })
    })
    if (sections.has('core-reconcile')) registerCoreReconcileTests()
    if (sections.has('offline-and-sync')) registerOfflineAndSyncTests()
    if (sections.has('guards-and-drift')) registerGuardsAndDriftTests()
    if (sections.has('plugin-policies')) registerPluginPoliciesTests()
    if (sections.has('controller-lifecycle')) registerControllerLifecycleTests()
    if (sections.has('reconciler-phases')) registerReconcilerPhasesTests()
    if (sections.has('cloud-and-tiers')) registerCloudAndTiersTests()
  })
}
