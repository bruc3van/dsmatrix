/**
 * End-to-end integration test for `@dsmatrix/runner` against a real SQLite server,
 * real Ed25519 signing, real local control bridge, real `@dsmatrix/plugin-enterprise-host`
 * child bundle, real Skill CAS cache, safe symlink-aware cleanup, orthogonal timeout
 * reporting (`SIGTERM` + exit 0 -> `timed_out`), and heartbeat cancellation.
 */

import { describe } from 'node:test'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { registerCoreLifecycleTests } from './checks/runner/core-lifecycle.mjs'
import { registerHostSessionAndExecutorTests } from './checks/runner/host-session-and-executor.mjs'
import { registerReadinessAndHardeningTests } from './checks/runner/readiness-and-hardening.mjs'
import { registerRunnerAuditHardeningTests } from './checks/runner/audit-hardening.mjs'
import { registerRegressionsRc7Tests } from './checks/runner/regressions-rc7.mjs'
import { registerRegressionsArtifactsTelemetryTests } from './checks/runner/regressions-artifacts-telemetry.mjs'
import { registerRemoteUserQuestionsTests } from './checks/runner/remote-user-questions.mjs'

export const RUNNER_SECTIONS = [
  'core-lifecycle',
  'host-session-and-executor',
  'readiness-and-hardening',
  'regressions-rc7',
  'regressions-artifacts-telemetry',
  'remote-user-questions',
]

const { listSections, sections } = parseSectionArgs('check-runner', RUNNER_SECTIONS)
if (listSections) {
  console.log(RUNNER_SECTIONS.join('\n'))
} else {
  describe('@dsmatrix/runner end-to-end integration', () => {
    if (sections.has('core-lifecycle')) registerCoreLifecycleTests()
    if (sections.has('host-session-and-executor')) registerHostSessionAndExecutorTests()
    if (sections.has('readiness-and-hardening')) {
      registerReadinessAndHardeningTests()
      registerRunnerAuditHardeningTests()
    }
    if (sections.has('regressions-rc7')) registerRegressionsRc7Tests()
    if (sections.has('regressions-artifacts-telemetry')) registerRegressionsArtifactsTelemetryTests()
    if (sections.has('remote-user-questions')) registerRemoteUserQuestionsTests()
  })
}
