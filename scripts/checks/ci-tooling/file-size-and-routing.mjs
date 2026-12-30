import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseFileSizeCliArgs, verifyFileSize } from '../../check-file-size.mjs'
import { classifyChangedFiles } from '../../detect-ci-scope.mjs'
import { parseSectionArgs } from '../../lib/section-runner.mjs'
import { selectAffectedTasks } from '../../run-ci-checks.mjs'

export function runFileSizeAndRoutingChecks() {
  const kbCheckAffected = selectAffectedTasks(['scripts/checks/knowledge-server/spaces-and-acl.mjs'], 'all')
  assert.equal(kbCheckAffected.full, false)
  assert.ok(kbCheckAffected.contractTaskNames.has('check:knowledge-server'))
  assert.ok(kbCheckAffected.postgresTaskNames.has('pg:knowledge-server'))
  assert.equal(kbCheckAffected.contractTaskNames.has('check:enterprise'), false)

  const serverCheckScope = classifyChangedFiles(['scripts/checks/server/lifecycle-core.mjs'])
  assert.equal(serverCheckScope.run_server, true)
  assert.equal(serverCheckScope.run_client_contracts, false)

  const consoleLogicAffected = selectAffectedTasks(['scripts/checks/console-logic/im-bindings-helpers.mjs'], 'all')
  assert.equal(consoleLogicAffected.full, false)
  assert.ok(consoleLogicAffected.contractTaskNames.has('check:console-logic'))
  const consoleLogicScope = classifyChangedFiles(['scripts/checks/console-logic/im-bindings-helpers.mjs'])
  assert.equal(consoleLogicScope.run_server, true)
  assert.equal(consoleLogicScope.run_client_contracts, false)

  // Split server knowledge modules must still trigger run_client_contracts (check:knowledge-plugin).
  for (const kbServerFile of ['apps/server/src/knowledge/permissions.ts', 'apps/server/src/routes/knowledge-client.ts']) {
    const kbScope = classifyChangedFiles([kbServerFile])
    assert.equal(kbScope.run_server, true, `${kbServerFile} must trigger run_server`)
    assert.equal(kbScope.run_client_contracts, true, `${kbServerFile} must trigger run_client_contracts`)
  }

  // Narrowed server route branches must retain every suite calling their endpoints.
  const routeMarketAffected = selectAffectedTasks(['apps/server/src/routes/market.ts'], 'all')
  assert.ok(routeMarketAffected.contractTaskNames.has('check:web-platform'))
  assert.ok(routeMarketAffected.postgresTaskNames.has('pg:web-platform'))
  assert.ok(routeMarketAffected.contractTaskNames.has('check:market'))

  const routeSkillsAffected = selectAffectedTasks(['apps/server/src/routes/skills-mcps.ts'], 'all')
  assert.ok(routeSkillsAffected.contractTaskNames.has('check:gateway'))
  assert.ok(routeSkillsAffected.contractTaskNames.has('check:gateway-dlp'))
  assert.ok(routeSkillsAffected.contractTaskNames.has('check:automation-server'))
  assert.ok(routeSkillsAffected.contractTaskNames.has('check:runner'))
  assert.ok(routeSkillsAffected.postgresTaskNames.has('pg:gateway'))

  const routeIdAffected = selectAffectedTasks(['apps/server/src/routes/admin-identity.ts'], 'all')
  assert.equal(routeIdAffected.needsConsoleBuild, true)
  assert.ok(routeIdAffected.contractTaskNames.has('check:console-routes'))
  assert.ok(routeIdAffected.contractTaskNames.has('check:gateway'))
  assert.ok(routeIdAffected.contractTaskNames.has('check:knowledge-server'))
  assert.ok(routeIdAffected.contractTaskNames.has('check:market'))
  assert.ok(routeIdAffected.postgresTaskNames.has('pg:gateway'))

  const routeSecAffected = selectAffectedTasks(['apps/server/src/routes/security.ts'], 'all')
  assert.ok(routeSecAffected.contractTaskNames.has('check:console-routes'))

  const routeGwAffected = selectAffectedTasks(['apps/server/src/routes/gateway-usage.ts'], 'all')
  assert.ok(routeGwAffected.contractTaskNames.has('check:automation-server'))
  assert.ok(routeGwAffected.contractTaskNames.has('check:runner'))
  assert.ok(routeGwAffected.postgresTaskNames.has('pg:runner'))

  const routeKbAffected = selectAffectedTasks(['apps/server/src/routes/knowledge-client.ts'], 'all')
  assert.ok(routeKbAffected.contractTaskNames.has('check:automation-server'))
  assert.ok(routeKbAffected.contractTaskNames.has('check:console-routes'))
  assert.ok(routeKbAffected.contractTaskNames.has('check:directory'))
  assert.ok(routeKbAffected.postgresTaskNames.has('pg:automation-server'))
  assert.ok(routeKbAffected.postgresTaskNames.has('pg:directory'))

  // section-runner and check-file-size CLI validation.
  assert.throws(() => parseSectionArgs('test-suite', ['a', 'b'], ['--section']), /requires at least one section name/u)
  assert.throws(() => parseSectionArgs('test-suite', ['a', 'b'], ['--section', '--list-sections']), /requires at least one section name/u)
  assert.throws(() => parseSectionArgs('test-suite', ['a', 'b'], ['--section=']), /requires at least one section name/u)
  assert.throws(() => parseSectionArgs('test-suite', ['a', 'b'], ['--section=,']), /requires at least one section name/u)
  assert.throws(() => parseSectionArgs('test-suite', ['a', 'b'], ['--section=a'], { a: ['missing'] }), /unknown dependency section/u)
  assert.throws(() => parseSectionArgs('test-suite', ['a', 'b'], ['--section=a'], { a: ['b'], b: ['a'] }), /cyclic section dependency/u)
  assert.throws(() => parseSectionArgs('test-suite', ['a', 'b'], ['--section=a'], { a: ['a'] }), /cyclic section dependency/u)
  assert.throws(() => parseFileSizeCliArgs(['--write-baseline']), /unknown argument/u)
  assert.throws(() => parseFileSizeCliArgs(['--prun']), /unknown argument/u)

  // Verify check-file-size ratchet semantics in an isolated temporary git repository.
  const fsRepo = mkdtempSync(join(tmpdir(), 'dsmatrix-file-size-test-'))
  try {
    const initRes = spawnSync('git', ['init'], { cwd: fsRepo, stdio: 'ignore' })
    assert.equal(initRes.status, 0, 'git init must succeed in temporary file-size test repo')
    const writeLines = (rel, count, eol = '\n') => {
      const full = join(fsRepo, rel)
      mkdirSync(resolve(full, '..'), { recursive: true })
      writeFileSync(full, `${Array.from({ length: count }, (_, i) => `export const v${i} = ${i}`).join(eol)}${eol}`, 'utf8')
    }
    writeLines('a.ts', 5)
    writeLines('big.ts', 12)
    writeLines('scripts/tool.mjs', 14, '\r\n')
    writeLines('apps/console/theme.css', 10, '\r\n')
    writeLines('dist/ignored.js', 50)
    writeFileSync(join(fsRepo, 'baseline.json'), JSON.stringify({ 'big.ts': 12 }, null, 2) + '\n', 'utf8')
    const opts = { baselinePath: 'baseline.json', productionLimit: 10, scriptLimit: 15, hardMaxLines: 20, requireAllAreas: false }

    assert.equal(verifyFileSize(fsRepo, opts).baselined, 1)

    writeLines('scripts/tool.mjs', 16, '\r\n')
    assert.throws(() => verifyFileSize(fsRepo, opts), /new oversized file/u)
    writeLines('scripts/tool.mjs', 14, '\r\n')

    writeLines('apps/console/theme.css', 11, '\r\n')
    assert.throws(() => verifyFileSize(fsRepo, opts), /new oversized file/u)
    writeLines('apps/console/theme.css', 10, '\r\n')

    writeLines('new-big.ts', 11)
    assert.throws(() => verifyFileSize(fsRepo, opts), /new oversized file/u)
    rmSync(join(fsRepo, 'new-big.ts'))

    writeLines('big.ts', 13)
    assert.throws(() => verifyFileSize(fsRepo, opts), /grew past ratchet/u)

    writeLines('big.ts', 21)
    writeFileSync(join(fsRepo, 'baseline.json'), JSON.stringify({ 'big.ts': 25 }, null, 2) + '\n', 'utf8')
    assert.throws(() => verifyFileSize(fsRepo, opts), /hard ceiling/u)

    writeLines('big.ts', 15)
    writeFileSync(join(fsRepo, 'baseline.json'), JSON.stringify({ 'big.ts': 25 }, null, 2) + '\n', 'utf8')
    assert.throws(() => verifyFileSize(fsRepo, opts), /exceeds hard ceiling/u)

    writeFileSync(join(fsRepo, 'baseline.json'), JSON.stringify({ 'big.ts': 10 }, null, 2) + '\n', 'utf8')
    assert.throws(() => verifyFileSize(fsRepo, opts), /does not exceed limit/u)

    writeFileSync(join(fsRepo, 'baseline.json'), JSON.stringify({ 'big.ts': 15 }, null, 2) + '\n', 'utf8')
    writeLines('big.ts', 12)
    assert.equal(verifyFileSize(fsRepo, opts).shrunk, 1)
    assert.equal(verifyFileSize(fsRepo, { ...opts, prune: true }).shrunk, 1)
    assert.deepEqual(JSON.parse(readFileSync(join(fsRepo, 'baseline.json'), 'utf8')), { 'big.ts': 12 })

    writeLines('big.ts', 10)
    assert.throws(() => verifyFileSize(fsRepo, opts), /retired baseline entry/u)
    assert.equal(verifyFileSize(fsRepo, { ...opts, allowStale: true }).retired, 1)
    assert.equal(verifyFileSize(fsRepo, { ...opts, prune: true }).pruned, 1)
    assert.deepEqual(JSON.parse(readFileSync(join(fsRepo, 'baseline.json'), 'utf8')), {})
  } finally {
    rmSync(fsRepo, { recursive: true, force: true })
  }
}
