/**
 * Phase 2 end-to-end integration test (zero mocks, SQLite + PostgreSQL compatible).
 */

import { describe } from 'node:test'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { registerOrchestratorDriversTests } from './checks/web-platform/orchestrator-drivers.mjs'
import { registerPhase2FlowTests } from './checks/web-platform/phase2-flow-core.mjs'
import { registerWorkspaceHostTests } from './checks/web-platform/workspace-host.mjs'
import { registerTieringAndBrowserPoolTests } from './checks/web-platform/tiering-and-browser-pool.mjs'
import { registerReclamationAndProxyTests } from './checks/web-platform/reclamation-and-proxy.mjs'
import { registerRegressionsTests } from './checks/web-platform/regressions.mjs'
import { registerWebPlatformAuditHardeningTests } from './checks/web-platform/audit-hardening.mjs'

export const WEB_PLATFORM_SECTIONS = [
  'orchestrator-drivers',
  'phase2-flow',
  'workspace-host',
  'tiering-and-browser-pool',
  'reclamation-and-proxy',
  'regressions',
]

const { listSections, sections } = parseSectionArgs('check-web-platform', WEB_PLATFORM_SECTIONS)
if (listSections) {
  console.log(WEB_PLATFORM_SECTIONS.join('\n'))
} else {
  describe('Phase 2 web platform, orchestrator, reverse proxy, and cross-surface sync', () => {
    if (sections.has('orchestrator-drivers')) registerOrchestratorDriversTests()
    if (sections.has('phase2-flow')) registerPhase2FlowTests()
    if (sections.has('workspace-host')) registerWorkspaceHostTests()
    if (sections.has('tiering-and-browser-pool')) registerTieringAndBrowserPoolTests()
    if (sections.has('reclamation-and-proxy')) registerReclamationAndProxyTests()
    if (sections.has('regressions')) {
      registerRegressionsTests()
      registerWebPlatformAuditHardeningTests()
    }
  })
}
