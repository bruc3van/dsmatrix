/**
 * Server mode end to end, without Electron.
 */
import { describe } from 'node:test'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { registerLifecycleTests } from './checks/server/lifecycle-core.mjs'
import { registerLegacyMigrationTests } from './checks/server/legacy-migration.mjs'
import { registerTlsAndAuditHardeningTests } from './checks/server/tls-and-audit-hardening.mjs'

export const SERVER_CHECK_SECTIONS = [
  'lifecycle',
  'legacy-migration',
  'tls-and-audit-hardening',
]

const { listSections, sections } = parseSectionArgs('check-server', SERVER_CHECK_SECTIONS)
if (listSections) {
  console.log(SERVER_CHECK_SECTIONS.join('\n'))
} else {
  describe('management server integration', () => {
    if (sections.has('lifecycle')) registerLifecycleTests()
    if (sections.has('legacy-migration')) registerLegacyMigrationTests()
    if (sections.has('tls-and-audit-hardening')) registerTlsAndAuditHardeningTests()
  })
}
