import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArchitectureCliArgs, parseComposeServices } from './check-architecture-boundaries.mjs'
import { runBuildOptimizationChecks } from './checks/ci-tooling/build-optimization.mjs'
import { runFileSizeAndRoutingChecks } from './checks/ci-tooling/file-size-and-routing.mjs'
import { runOfflineTemplateChecks } from './checks/ci-tooling/offline-templates.mjs'
import { classifyChangedFiles, CROSS_BOUNDARY_SERVER_FILES, readChangedFiles, SERVER_CONSOLE_ONLY_FILES } from './detect-ci-scope.mjs'
import { canExtendRuntimeOnHost } from './extend-primary-runtime.mjs'
import { artifactName, RELEASE_TARGETS } from './release-artifacts.mjs'
import { readExpectedFingerprint, readPinnedFingerprint } from './sign-mac.mjs'
import { buildUpdateFeed } from './write-update-feed.mjs'
import {
  buildPostgresTasks,
  CLIENT_TASKS,
  collectPostgresDatabases,
  collectRegisteredCheckScripts,
  normalizePgBaseUrl,
  orderTasksByWeight,
  parseCliArgs as parseRunCiArgs,
  parsePgConnectionTemplate,
  POSTGRES_TASK_SPECS,
  resolveDefaultConcurrency,
  resolvePgAdminCandidates,
  runTask,
  selectAffectedTasks,
  SERVER_ONLY_CHECK_SCRIPTS,
  SERVER_TASKS,
  STANDALONE_CHECK_SCRIPTS,
  STATIC_TASKS,
} from './run-ci-checks.mjs'
import { resolveConsoleBrowserEngine } from './lib/console-e2e-harness.mjs'
import { parseDockerSmokeArgs, parseDockerMappedPort } from './smoke-server-docker.mjs'
import { assertMachOArch, assertProOverlayDisabledEntries, readAsarHeader, readAsarText, resolveSmokeTarget, resolveSmokeTargetArch } from './smoke-upstream-desktop.mjs'
import { resolveSignatureTargetArgs } from './check-mac-signature.mjs'

const ROOT_DIR = resolve(import.meta.dirname, '..')

// 1. Verify every `scripts/check-*.mjs` is registered in `run-ci-checks.mjs` (or STANDALONE_CHECK_SCRIPTS) and `package.json`.
{
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'))
  const pkgScriptCommands = Object.values(pkg.scripts ?? {}).join('\n')
  const registeredInCi = collectRegisteredCheckScripts()
  const diskCheckFiles = readdirSync(join(ROOT_DIR, 'scripts'))
    .filter((name) => name.startsWith('check-') && name.endsWith('.mjs'))
    .map((name) => `scripts/${name}`)
    .sort()

  for (const relScript of diskCheckFiles) {
    assert.ok(
      pkgScriptCommands.includes(relScript),
      `${relScript} must be wired into package.json scripts`,
    )
    if (!STANDALONE_CHECK_SCRIPTS.has(relScript)) {
      assert.ok(
        registeredInCi.has(relScript),
        `${relScript} must be registered in scripts/run-ci-checks.mjs (or explicitly listed in STANDALONE_CHECK_SCRIPTS)`,
      )
    }
  }

  for (const relScript of registeredInCi) {
    assert.ok(existsSync(join(ROOT_DIR, relScript)), `registered CI check script does not exist: ${relScript}`)
  }

  // Prevent Windows ERR_UNSUPPORTED_ESM_URL_SCHEME (`protocol 'd:'`) from unwrapped filesystem path dynamic imports.
  const bareDynamicImportViolations = []
  const scanScriptsForBareImports = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        scanScriptsForBareImports(fullPath)
      } else if (/\.(?:mjs|js|ts)$/u.test(entry.name)) {
        const src = readFileSync(fullPath, 'utf8')
        if (/\bimport\(\s*(?:join|resolve)\s*\(/u.test(src)) {
          bareDynamicImportViolations.push(fullPath.slice(ROOT_DIR.length + 1).replace(/\\/gu, '/'))
        }
      }
    }
  }
  scanScriptsForBareImports(join(ROOT_DIR, 'scripts'))
  assert.deepEqual(
    bareDynamicImportViolations,
    [],
    `dynamic import() of filesystem paths must wrap in pathToFileURL(...).href for Windows ESM compatibility: ${bareDynamicImportViolations.join(', ')}`,
  )

  for (const serverOnlyScript of SERVER_ONLY_CHECK_SCRIPTS) {
    assert.ok(
      SERVER_CONSOLE_ONLY_FILES.has(serverOnlyScript),
      `detect-ci-scope SERVER_CONSOLE_ONLY_FILES must include server-only check script ${serverOnlyScript}`,
    )
    const classified = classifyChangedFiles([serverOnlyScript])
    assert.equal(classified.run_server, true)
    assert.equal(classified.run_client_contracts, false, `${serverOnlyScript} must not trigger client contracts matrix`)
  }

  assert.equal(
    classifyChangedFiles(['scripts/check-protocol.mjs']).run_client_contracts,
    true,
    'shared check-protocol.mjs must still trigger client contracts',
  )

  // M12-1: check scripts that directly import apps/server/ must be covered by STATIC_TASKS/SERVER_TASKS
  // or explicitly accounted for via cross-boundary server files that trigger run_client_contracts.
  const serverAndStaticScripts = new Set(
    [...STATIC_TASKS, ...SERVER_TASKS].map((task) => task.relScript).filter(Boolean),
  )
  assert.ok(serverAndStaticScripts.has('scripts/check-security-controls.mjs'), 'SERVER_TASKS must include check-security-controls.mjs')
  assert.ok(serverAndStaticScripts.has('scripts/check-role-workflows.mjs'), 'SERVER_TASKS must include check-role-workflows.mjs')
  const crossBoundaryClientChecks = new Set([
    'scripts/check-knowledge-plugin.mjs',
    'scripts/check-pro-extensions.mjs',
  ])
  for (const relScript of diskCheckFiles) {
    if (STANDALONE_CHECK_SCRIPTS.has(relScript) || relScript === 'scripts/check-ci-tooling.mjs') continue
    const sources = [readFileSync(join(ROOT_DIR, relScript), 'utf8')]
    const suiteName = relScript.slice('scripts/check-'.length, -'.mjs'.length)
    const suiteDir = join(ROOT_DIR, 'scripts', 'checks', suiteName)
    if (existsSync(suiteDir)) {
      for (const entry of readdirSync(suiteDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.mjs')) {
          sources.push(readFileSync(join(suiteDir, entry.name), 'utf8'))
        }
      }
    }
    const importsServer = sources.some((src) => /(?:from\s+['"](?:\.\.\/)+apps\/server\/|import\(\s*['"](?:\.\.\/)+apps\/server\/)/u.test(src))
    if (!importsServer) continue
    assert.ok(
      serverAndStaticScripts.has(relScript) || crossBoundaryClientChecks.has(relScript),
      `${relScript} (or scripts/checks/${suiteName}/*) imports apps/server/ and must be registered in SERVER_TASKS (or covered via CROSS_BOUNDARY_SERVER_FILES)`,
    )
  }
  const checksSubdirs = readdirSync(join(ROOT_DIR, 'scripts', 'checks'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  for (const dirName of checksSubdirs) {
    const expectedEntry = `scripts/check-${dirName}.mjs`
    assert.ok(
      diskCheckFiles.includes(expectedEntry),
      `scripts/checks/${dirName}/ must have matching entry script ${expectedEntry} so import-boundary, --affected routing, and CI scope classification stay aligned`,
    )
  }
  for (const crossFile of CROSS_BOUNDARY_SERVER_FILES) {
    const scope = classifyChangedFiles([crossFile])
    assert.equal(scope.run_server, true, `${crossFile} must trigger run_server`)
    assert.equal(scope.run_server_docker, true, `${crossFile} must trigger run_server_docker`)
    assert.equal(scope.run_client_contracts, true, `${crossFile} must trigger run_client_contracts`)
  }

  // M12-8: resolvePgAdminCandidates must exclude target databases to avoid 55006 cannot drop open database.
  assert.deepEqual(
    resolvePgAdminCandidates('check_server', ['check_server', 'check_gateway']),
    ['dsmatrix', 'postgres'],
  )
  assert.deepEqual(
    resolvePgAdminCandidates('custom_admin', ['check_server']),
    ['custom_admin', 'dsmatrix', 'postgres'],
  )
  assert.deepEqual(
    resolvePgAdminCandidates('dsmatrix', ['dsmatrix']),
    ['postgres'],
  )

  // M12-11: pg:directory isolated DB list must match startServer(..., '<name>') calls in check-directory.mjs.
  const directorySrc = readFileSync(join(ROOT_DIR, 'scripts', 'check-directory.mjs'), 'utf8')
  const expectedDirDbs = [...new Set(
    [...directorySrc.matchAll(/await\s+startServer\(\{[^}]*\},\s*'([a-z0-9_]+)'\s*\)/gu)].map((m) => `check_directory_${m[1]}`),
  )].sort()
  const configuredDirDbs = [...(POSTGRES_TASK_SPECS.find((s) => s.name === 'pg:directory')?.databases ?? [])].sort()
  assert.deepEqual(configuredDirDbs, expectedDirDbs, 'pg:directory databases must stay synchronized with scripts/check-directory.mjs')

  const pgDbs = collectPostgresDatabases()
  assert.ok(pgDbs.length >= 18, `expected >= 18 isolated PostgreSQL databases, got ${String(pgDbs.length)}`)
  assert.ok(POSTGRES_TASK_SPECS.some((s) => s.relScript === 'scripts/check-scale-guards.mjs'))
  assert.ok(POSTGRES_TASK_SPECS.some((s) => s.relScript === 'scripts/check-skill-submissions.mjs'))
  assert.equal(normalizePgBaseUrl('postgres://dsmatrix:dsmatrix@127.0.0.1:5432/dsmatrix/'), 'postgres://dsmatrix:dsmatrix@127.0.0.1:5432')
  assert.equal(
    normalizePgBaseUrl('postgres://dsmatrix:dsmatrix@127.0.0.1:5432/custom_admin?sslmode=require'),
    'postgres://dsmatrix:dsmatrix@127.0.0.1:5432?sslmode=require',
  )
  const pgTmpl = parsePgConnectionTemplate('postgres://u:p@db.example:5433/admin_db?sslmode=require&connect_timeout=5')
  assert.equal(pgTmpl.explicitDb, 'admin_db')
  assert.equal(pgTmpl.urlForDb('check_server'), 'postgres://u:p@db.example:5433/check_server?sslmode=require&connect_timeout=5')
  const pgBuiltTasks = buildPostgresTasks('postgres://u:p@db.example:5433/admin_db?sslmode=require')
  assert.equal(
    pgBuiltTasks.find((t) => t.name === 'pg:server')?.env.DSMATRIX_CHECK_DATABASE_URL,
    'postgres://u:p@db.example:5433/check_server?sslmode=require',
  )
  assert.equal(CLIENT_TASKS[0].name, 'check:enterprise', 'heaviest client task should start first')
  assert.equal(SERVER_TASKS[0].name, 'check:server', 'heaviest server task should start first')
  assert.equal(parseRunCiArgs(['--suite', 'static', '--task-timeout-ms=45000']).taskTimeoutMs, 45_000)

  // Verify global LPT task weighting, smart concurrency resolution, and --affected/--filter/--cache CLI parsing.
  const combinedOrdered = orderTasksByWeight([...CLIENT_TASKS, ...SERVER_TASKS])
  assert.equal(combinedOrdered[0].name, 'check:knowledge-console', 'global LPT ordering must schedule heaviest task first')
  assert.equal(combinedOrdered[1].name, 'check:console-security', 'second heaviest task must follow immediately')
  assert.equal(resolveDefaultConcurrency(14, {}), 12, 'local 14-thread workstation should default to 12 workers')
  assert.equal(resolveDefaultConcurrency(4, {}), 4, 'local 4-thread host should keep floor of 4 workers')
  assert.equal(resolveDefaultConcurrency(16, { CI: 'true' }), 6, 'CI environment should cap default concurrency at 6')
  assert.equal(resolveDefaultConcurrency(14, { DSMATRIX_CI_CONCURRENCY: '7' }), 7, 'explicit DSMATRIX_CI_CONCURRENCY must override default')

  const parsedAffected = parseRunCiArgs([
    '--suite', 'all', '--affected', '--base=HEAD~1', '--head', 'HEAD', '--filter=console,knowledge', '--cache', '--browser-concurrency=3',
  ])
  assert.equal(parsedAffected.affected, true)
  assert.equal(parsedAffected.base, 'HEAD~1')
  assert.equal(parsedAffected.head, 'HEAD')
  assert.deepEqual(parsedAffected.filters, ['console', 'knowledge'])
  assert.equal(parsedAffected.cache, true)
  assert.equal(parsedAffected.browserConcurrency, 3)

  const docsAffected = selectAffectedTasks(['docs/roadmap.md', 'AGENTS.md'], 'all')
  assert.equal(docsAffected.full, false)
  assert.equal(docsAffected.docsOnly, true)
  assert.equal(docsAffected.contractTaskNames.size, 0)

  const consoleAffected = selectAffectedTasks(['apps/console/src/page-knowledge.ts'], 'all')
  assert.equal(consoleAffected.full, false)
  assert.equal(consoleAffected.needsConsoleBuild, true)
  assert.equal(consoleAffected.needsProBuild, false)
  assert.ok(consoleAffected.contractTaskNames.has('check:knowledge-console'))
  assert.ok(consoleAffected.staticTaskNames.has('typecheck+unbound:console'))
  assert.equal(consoleAffected.contractTaskNames.has('check:enterprise'), false)

  const serverKbAffected = selectAffectedTasks(['apps/server/src/knowledge-store.ts'], 'all')
  assert.equal(serverKbAffected.full, false)
  assert.ok(serverKbAffected.contractTaskNames.has('check:knowledge-server'))
  assert.ok(serverKbAffected.contractTaskNames.has('check:knowledge-console'))
  assert.ok(serverKbAffected.contractTaskNames.has('check:knowledge-plugin'))

  const serverRouteKbAffected = selectAffectedTasks(['apps/server/src/routes/knowledge-client.ts'], 'all')
  assert.equal(serverRouteKbAffected.full, false)
  assert.ok(serverRouteKbAffected.contractTaskNames.has('check:knowledge-server'))
  assert.ok(serverRouteKbAffected.postgresTaskNames.has('pg:knowledge-server'))
  assert.equal(serverRouteKbAffected.contractTaskNames.has('check:im-gateway'), false)

  const serverRouteImAffected = selectAffectedTasks(['apps/server/src/routes/im.ts'], 'all')
  assert.equal(serverRouteImAffected.full, false)
  assert.ok(serverRouteImAffected.contractTaskNames.has('check:im-gateway'))
  assert.ok(serverRouteImAffected.postgresTaskNames.has('pg:im-gateway'))
  assert.equal(serverRouteImAffected.contractTaskNames.has('check:knowledge-server'), false)

  const serverRouteAutoAffected = selectAffectedTasks(['apps/server/src/routes/automation-admin.ts'], 'all')
  assert.equal(serverRouteAutoAffected.full, false)
  assert.ok(serverRouteAutoAffected.contractTaskNames.has('check:automation-server'))
  assert.ok(serverRouteAutoAffected.contractTaskNames.has('check:runner'))
  assert.ok(serverRouteAutoAffected.contractTaskNames.has('check:im-gateway'))
  assert.equal(serverRouteAutoAffected.contractTaskNames.has('check:knowledge-server'), false)

  const serverRouteSecAffected = selectAffectedTasks(['apps/server/src/routes/security.ts'], 'all')
  assert.equal(serverRouteSecAffected.full, false)
  assert.equal(serverRouteSecAffected.needsConsoleBuild, true)
  assert.ok(serverRouteSecAffected.contractTaskNames.has('check:gateway-dlp'))
  assert.ok(serverRouteSecAffected.contractTaskNames.has('check:console-security'))

  const serverRouteGwAffected = selectAffectedTasks(['apps/server/src/routes/gateway-usage.ts'], 'all')
  assert.equal(serverRouteGwAffected.full, false)
  assert.ok(serverRouteGwAffected.contractTaskNames.has('check:gateway'))
  assert.ok(serverRouteGwAffected.contractTaskNames.has('check:mcp-gateway'))

  const serverRouteMarketAffected = selectAffectedTasks(['apps/server/src/routes/skills-mcps.ts'], 'all')
  assert.equal(serverRouteMarketAffected.full, false)
  assert.equal(serverRouteMarketAffected.needsConsoleBuild, true)
  assert.ok(serverRouteMarketAffected.contractTaskNames.has('check:market'))
  assert.ok(serverRouteMarketAffected.contractTaskNames.has('check:mcp-gateway'))
  assert.ok(serverRouteMarketAffected.contractTaskNames.has('check:console-skills-batch'))

  const serverRouteIdAffected = selectAffectedTasks(['apps/server/src/routes/admin-identity.ts'], 'all')
  assert.equal(serverRouteIdAffected.full, false)
  assert.ok(serverRouteIdAffected.contractTaskNames.has('check:oidc'))
  assert.ok(serverRouteIdAffected.contractTaskNames.has('check:directory'))

  const deployAffected = selectAffectedTasks(['deploy/Dockerfile.web'], 'all')
  assert.equal(deployAffected.full, false)
  assert.ok(deployAffected.contractTaskNames.has('check:web-platform'))
  assert.equal(deployAffected.needsProBuild, false)

  assert.equal(selectAffectedTasks(['package.json'], 'all').full, true, 'root config must fail-closed to full suite')
  assert.equal(selectAffectedTasks(['unknown-root-file.xyz'], 'all').full, true, 'unrecognized file must fail-closed to full suite')

  // Verify console E2E browser engine resolution.
  assert.deepEqual(
    resolveConsoleBrowserEngine({ env: { DSMATRIX_CONSOLE_E2E_ENGINE: 'electron' }, pathExists: () => true }),
    { mode: 'electron', engine: 'electron' },
  )
  assert.deepEqual(
    resolveConsoleBrowserEngine({
      env: { DSMATRIX_CONSOLE_E2E_ENGINE: 'auto', DSMATRIX_CONSOLE_E2E_WS_ENDPOINT: 'ws://127.0.0.1:9222/abc' },
      pathExists: () => false,
    }),
    { mode: 'ws', engine: 'auto', wsEndpoint: 'ws://127.0.0.1:9222/abc' },
  )
  assert.deepEqual(
    resolveConsoleBrowserEngine({
      env: { DSMATRIX_CONSOLE_E2E_ENGINE: 'auto' },
      platform: 'linux',
      playwrightChromiumPath: '',
      pathExists: (p) => p === '/usr/bin/google-chrome',
    }),
    { mode: 'chromium', engine: 'auto', executablePath: '/usr/bin/google-chrome' },
  )
  assert.deepEqual(
    resolveConsoleBrowserEngine({
      env: { DSMATRIX_CONSOLE_E2E_ENGINE: 'auto' },
      platform: 'linux',
      playwrightChromiumPath: '',
      pathExists: () => false,
    }),
    { mode: 'electron', engine: 'auto' },
  )
  assert.throws(
    () => resolveConsoleBrowserEngine({ env: { DSMATRIX_CONSOLE_E2E_ENGINE: 'chromium' }, platform: 'linux', playwrightChromiumPath: '', pathExists: () => false }),
    /no Chromium\/Chrome\/Edge binary was found/u,
  )
  assert.throws(
    () => resolveConsoleBrowserEngine({ env: { DSMATRIX_CONSOLE_E2E_ENGINE: 'safari' } }),
    /invalid DSMATRIX_CONSOLE_E2E_ENGINE/u,
  )
}

// 2. Verify runTask orthogonal timeout reporting preserves buffered output and terminates process trees cleanly.
{
  const timedOutResult = await runTask(
    {
      name: 'synthetic-timeout-probe',
      command: process.execPath,
      args: ['-e', "console.log('before-hang'); setInterval(() => {}, 1000)"],
      env: {},
    },
    { timeoutMs: 120, killGraceMs: 250, settleGraceMs: 250 },
  )
  assert.equal(timedOutResult.ok, false)
  assert.equal(timedOutResult.timedOut, true)
  assert.match(timedOutResult.stdout, /before-hang/u)

  // Verify timeout kills grandchild processes inheriting stdout/stderr without hanging runTask (M12-2).
  const grandchildScript = [
    "const { spawn } = require('node:child_process');",
    "console.log('parent-started');",
    "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
    "process.on('SIGTERM', () => {});",
    "setInterval(() => {}, 1000);",
  ].join(' ')
  const treeResult = await runTask(
    {
      name: 'synthetic-grandchild-timeout-probe',
      command: process.execPath,
      args: ['-e', grandchildScript],
      env: {},
    },
    { timeoutMs: 120, killGraceMs: 250, settleGraceMs: 250 },
  )
  assert.equal(treeResult.ok, false)
  assert.equal(treeResult.timedOut, true)
  assert.match(treeResult.stdout, /parent-started/u)
}

// 3. Verify detect-ci-scope classification rules (including run_server_docker).
assert.deepEqual(
  classifyChangedFiles(['docs/roadmap.md', 'AGENTS.md', 'README.md']),
  {
    docs_only: true,
    run_server: false,
    run_server_docker: false,
    run_execution_docker: false,
    run_client_contracts: false,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 3,
  },
)

assert.deepEqual(
  classifyChangedFiles(['NOTICE']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: false,
    run_execution_docker: false,
    run_client_contracts: true,
    run_upstream_lint: false,
    run_desktop_package: true,
    changed_count: 1,
  },
)

assert.deepEqual(
  classifyChangedFiles(['apps/server/src/main.ts', 'apps/console/style.css']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: true,
    run_execution_docker: false,
    run_client_contracts: false,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 2,
  },
)

assert.deepEqual(
  classifyChangedFiles(['scripts/build-console.mjs']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: true,
    run_execution_docker: false,
    run_client_contracts: false,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 1,
  },
)

assert.deepEqual(
  classifyChangedFiles(['tsconfig.console.json']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: false,
    run_execution_docker: false,
    run_client_contracts: false,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 1,
  },
)

assert.deepEqual(
  classifyChangedFiles(['apps/console/src/app.ts']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: true,
    run_execution_docker: false,
    run_client_contracts: false,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 1,
  },
)

assert.deepEqual(
  classifyChangedFiles(['packages/runtime-reconciler/src/reconcile.ts']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: false,
    run_execution_docker: true,
    run_client_contracts: true,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 1,
  },
)

assert.deepEqual(
  classifyChangedFiles(['scripts/check-gateway-dlp.mjs', 'scripts/check-console-security.mjs', 'scripts/check-console-routes.mjs']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: false,
    run_execution_docker: false,
    run_client_contracts: false,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 3,
  },
)

assert.deepEqual(
  classifyChangedFiles(['src/pro/extension.ts', 'packages/knowledge-plugin/src/host/index.ts']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: false,
    run_execution_docker: false,
    run_client_contracts: true,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 2,
  },
)

assert.deepEqual(
  classifyChangedFiles(['src/pro/preload-addon.ts']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: false,
    run_execution_docker: false,
    run_client_contracts: true,
    run_upstream_lint: false,
    run_desktop_package: true,
    changed_count: 1,
  },
)

assert.deepEqual(
  classifyChangedFiles(['upstream-patches/03-main-and-preload-pro-hooks.patch']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: false,
    run_execution_docker: true,
    run_client_contracts: true,
    run_upstream_lint: true,
    run_desktop_package: true,
    changed_count: 1,
  },
)

assert.equal(classifyChangedFiles(['deploy/Dockerfile.runner']).run_execution_docker, true, 'deploy/Dockerfile.runner must trigger run_execution_docker')
assert.equal(classifyChangedFiles(['packages/orchestrator/src/kubernetes-driver.ts']).run_execution_docker, true, 'packages/orchestrator must trigger run_execution_docker')

for (const pkgScript of [
  'package.json',
  '.github/workflows/ci.yml',
  'scripts/upstream-apply.mjs',
  'scripts/upstream-check.mjs',
  'scripts/setup-linux-ci.sh',
  'scripts/build-workbench-plugin.mjs',
  'scripts/build-knowledge-plugin.mjs',
  'scripts/lib/verify-sandboxed-preload.mjs',
  'scripts/prepare-upstream-host.mjs',
]) {
  assert.equal(classifyChangedFiles([pkgScript]).run_desktop_package, true, `${pkgScript} must trigger desktop packaging`)
}
assert.equal(classifyChangedFiles(['.github/workflows/ci.yml']).run_server_docker, true, '.github/workflows/ci.yml must trigger run_server_docker')
{
  const scopeSrc = readFileSync(join(ROOT_DIR, 'scripts', 'detect-ci-scope.mjs'), 'utf8')
  assert.match(scopeSrc, /'-c',\s*'core\.quotepath=false',\s*'diff',\s*'--no-renames',\s*'--name-only'/u)
  assert.match(scopeSrc, /'-c',\s*'core\.quotepath=false',\s*'diff-tree',\s*'--no-renames',\s*'--no-commit-id',\s*'--name-only',\s*'-r'/u)
}

for (const fallbackScope of [
  classifyChangedFiles([]),
  classifyChangedFiles(['docs/roadmap.md'], { forceFull: true }),
]) {
  assert.equal(fallbackScope.docs_only, false)
  assert.equal(fallbackScope.run_server, true)
  assert.equal(fallbackScope.run_server_docker, true)
  assert.equal(fallbackScope.run_client_contracts, true)
  assert.equal(fallbackScope.run_upstream_lint, true)
  assert.equal(fallbackScope.run_desktop_package, true)
}

// Multi-commit shallow push where explicit `--base` SHA is missing locally or is ZERO_SHA must fail-safe to forceFull, never narrow to HEAD.
assert.deepEqual(
  readChangedFiles({ base: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', head: 'HEAD', event: 'push' }),
  { files: [], forceFull: true },
)
assert.deepEqual(
  readChangedFiles({ base: '0000000000000000000000000000000000000000', head: 'HEAD', event: 'push' }),
  { files: [], forceFull: true },
)
assert.equal(
  classifyChangedFiles(['.gitattributes']).docs_only,
  false,
  '.gitattributes changes affect skill manifest line endings and must not be treated as docs-only',
)
{
  const attrCheck = spawnSync(
    'git',
    ['check-attr', 'text', 'eol', '--', 'apps/server/office-skills/x.sh', 'apps/server/preset-skills/y.sh', 'scripts/package-offline-server.sh'],
    { cwd: ROOT_DIR, encoding: 'utf8' },
  )
  assert.equal(attrCheck.status, 0)
  assert.match(attrCheck.stdout, /apps\/server\/office-skills\/x\.sh: text: unset/u)
  assert.match(attrCheck.stdout, /apps\/server\/office-skills\/x\.sh: eol: unset/u)
  assert.match(attrCheck.stdout, /apps\/server\/preset-skills\/y\.sh: text: unset/u)
  assert.match(attrCheck.stdout, /apps\/server\/preset-skills\/y\.sh: eol: unset/u)
  assert.match(attrCheck.stdout, /scripts\/package-offline-server\.sh: text: set/u)
  assert.match(attrCheck.stdout, /scripts\/package-offline-server\.sh: eol: lf/u)
}

// 4. Verify Docker smoke CLI & port parser helpers.
assert.deepEqual(parseDockerSmokeArgs([]), { image: '', timeoutMs: 30_000, keepImage: false })
assert.deepEqual(parseDockerSmokeArgs(['--image', 'ghcr.io/org/dsmatrix-server:2.1.3', '--timeout-ms=15000']), {
  image: 'ghcr.io/org/dsmatrix-server:2.1.3',
  timeoutMs: 15_000,
  keepImage: true,
})
assert.equal(parseDockerMappedPort('127.0.0.1:49155\n'), 49_155)
assert.throws(() => parseDockerSmokeArgs(['--image']))
assert.throws(() => parseDockerSmokeArgs(['--unknown']))

// 5. Verify baseline-inventory rejects stale retired baseline entries by default when TypeScript is installed.
if (existsSync(join(ROOT_DIR, 'node_modules', 'typescript', 'package.json'))) {
  const { verifyInventory } = await import('./lib/baseline-inventory.mjs')
  const invDir = mkdtempSync(join(tmpdir(), 'dsmatrix-inv-gate-'))
  try {
    writeFileSync(join(invDir, 'baseline.json'), JSON.stringify({ 'src/a.ts': { deadbeef: 1 } }, null, 2))
    const syntheticGate = {
      name: 'check:synthetic',
      baselinePath: 'baseline.json',
      scan: () => [],
      rejection: 'unexpected violation',
      describe: (f) => f.file,
      success: () => 'ok',
    }
    assert.throws(
      () => verifyInventory(syntheticGate, invDir),
      /retired baseline entry\(ies\) remain/u,
    )
    assert.equal(verifyInventory(syntheticGate, invDir, { allowStale: true }).stale, 1)
    assert.equal(verifyInventory(syntheticGate, invDir, { prune: true }).pruned, 1)
    assert.deepEqual(JSON.parse(readFileSync(join(invDir, 'baseline.json'), 'utf8')), {})
  } finally {
    rmSync(invDir, { recursive: true, force: true })
  }
}

assert.deepEqual(canExtendRuntimeOnHost({ platform: 'darwin', arch: 'arm64' }, 'darwin', 'arm64'), {
  allowed: true,
  viaRosetta: false,
})
assert.deepEqual(canExtendRuntimeOnHost({ platform: 'darwin', arch: 'x64' }, 'darwin', 'arm64'), {
  allowed: true,
  viaRosetta: true,
})
assert.deepEqual(canExtendRuntimeOnHost({ platform: 'linux', arch: 'x64' }, 'darwin', 'arm64'), {
  allowed: false,
  viaRosetta: false,
})
assert.deepEqual(canExtendRuntimeOnHost({ platform: 'darwin', arch: 'arm64' }, 'darwin', 'x64'), {
  allowed: false,
  viaRosetta: false,
})

assert.deepEqual(resolveSmokeTarget(['--target', 'mac-x64'], {}, 'darwin', 'arm64'), { target: 'mac-x64', platform: 'darwin', arch: 'x64' })
assert.deepEqual(resolveSmokeTarget(['--target=win-x64'], {}, 'darwin', 'arm64'), { target: 'win-x64', platform: 'win32', arch: 'x64' })
assert.deepEqual(resolveSmokeTarget(['--target=linux-x64'], {}, 'darwin', 'arm64'), { target: 'linux-x64', platform: 'linux', arch: 'x64' })
assert.deepEqual(resolveSmokeTarget([], { DSH_DESKTOP_TARGET_PLATFORM: 'linux', DSH_DESKTOP_TARGET_ARCH: 'x64' }, 'darwin', 'arm64'), { target: 'linux-x64', platform: 'linux', arch: 'x64' })
assert.deepEqual(resolveSmokeTarget([], {}, 'win32', 'x64'), { target: 'win-x64', platform: 'win32', arch: 'x64' })
assert.throws(() => resolveSmokeTarget(['--target', 'freebsd-x64'], {}, 'linux', 'x64'))
assert.throws(() => resolveSmokeTarget(['--target'], {}, 'linux', 'x64'))

assert.equal(resolveSmokeTargetArch(['--target', 'mac-x64'], {}, 'arm64'), 'x64')
assert.equal(resolveSmokeTargetArch(['--target=mac-arm64'], {}, 'x64'), 'arm64')
assert.equal(resolveSmokeTargetArch([], { DSH_DESKTOP_TARGET_ARCH: 'x64' }, 'arm64'), 'x64')
assert.equal(resolveSmokeTargetArch([], {}, 'arm64'), 'arm64')
assert.throws(() => resolveSmokeTargetArch(['--target', 'win-x64'], {}, 'arm64'))
assert.throws(() => resolveSmokeTargetArch(['--target'], {}, 'arm64'))

assert.deepEqual(resolveSignatureTargetArgs(['--target', 'mac-x64'], {}, 'arm64'), {
  targetArch: 'x64',
  explicitPath: undefined,
})
assert.deepEqual(resolveSignatureTargetArgs(['--target=mac-x64', '/tmp/DSMatrix.app'], {}, 'arm64'), {
  targetArch: 'x64',
  explicitPath: '/tmp/DSMatrix.app',
})
assert.deepEqual(resolveSignatureTargetArgs([], { DSH_DESKTOP_TARGET_ARCH: 'x64' }, 'arm64'), {
  targetArch: 'x64',
  explicitPath: undefined,
})
assert.deepEqual(resolveSignatureTargetArgs(['--', '/tmp/DSMatrix.app'], {}, 'arm64'), {
  targetArch: 'arm64',
  explicitPath: '/tmp/DSMatrix.app',
})
assert.throws(() => resolveSignatureTargetArgs(['--target', 'linux-x64'], {}, 'arm64'))
const testSha1 = '0123456789abcdef0123456789abcdef01234567'
assert.deepEqual(
  resolveSignatureTargetArgs(['--target', 'mac-arm64', '--expected-sha1', testSha1.toUpperCase()], {}, 'arm64'),
  { targetArch: 'arm64', explicitPath: undefined, expectedSha1: testSha1 },
)
assert.throws(() => resolveSignatureTargetArgs(['--expected-sha1', testSha1], { DSH_PRO_RELEASE: '1' }, 'arm64'))
assert.throws(() => resolveSignatureTargetArgs(['--expected-sha1', 'not-a-sha1'], {}, 'arm64'))
assert.equal(readExpectedFingerprint({ DSH_MAC_SIGN_TEST_SHA1: testSha1.toUpperCase() }), testSha1)
assert.equal(readExpectedFingerprint({}), readPinnedFingerprint())
assert.throws(() => readExpectedFingerprint({ DSH_PRO_RELEASE: '1', DSH_MAC_SIGN_TEST_SHA1: testSha1 }))

assert.deepEqual(parseArchitectureCliArgs(['--unbound-methods-only=tsconfig.json', '--with-typecheck']), {
  skipUnboundMethods: false,
  unboundMethodsOnly: 'tsconfig.json',
  withTypecheck: true,
})
assert.throws(() => parseArchitectureCliArgs(['--unbound-methods-only']))
assert.throws(() => parseArchitectureCliArgs(['--unknown']))

const work = mkdtempSync(join(tmpdir(), 'dsmatrix-ci-tooling-'))
try {
  const arm64Bin = join(work, 'arm64-bin')
  const arm64Header = Buffer.alloc(32)
  arm64Header.writeUInt32LE(0xfeedfacf, 0)
  arm64Header.writeUInt32LE(0x0100000c, 4)
  writeFileSync(arm64Bin, arm64Header)
  assertMachOArch(arm64Bin, 'arm64')
  assert.throws(() => assertMachOArch(arm64Bin, 'x64'), /Mach-O arch mismatch/u)

  const x64Bin = join(work, 'x64-bin')
  const x64Header = Buffer.alloc(32)
  x64Header.writeUInt32LE(0xfeedfacf, 0)
  x64Header.writeUInt32LE(0x01000007, 4)
  writeFileSync(x64Bin, x64Header)
  assertMachOArch(x64Bin, 'x64')
  assert.throws(() => assertMachOArch(x64Bin, 'arm64'), /Mach-O arch mismatch/u)

  const fatBin = join(work, 'fat-bin')
  const fatHeader = Buffer.alloc(8 + 2 * 20)
  fatHeader.writeUInt32BE(0xcafebabe, 0)
  fatHeader.writeUInt32BE(2, 4)
  fatHeader.writeUInt32BE(0x0100000c, 8)
  fatHeader.writeUInt32BE(0x01000007, 28)
  writeFileSync(fatBin, fatHeader)
  assertMachOArch(fatBin, 'arm64')
  assertMachOArch(fatBin, 'x64')

  // Verify Chromium Pickle 4-byte alignment across all headerSize % 4 remainders.
  const prevBytes = Buffer.from('}\n}\n', 'utf8')
  const preloadBytes = Buffer.from('//preload-start\nmodule.exports = {}\n', 'utf8')
  for (let pad = 0; pad < 4; pad++) {
    const headerObj = {
      files: {
        lib: {
          files: {
            'prev.js': { size: prevBytes.length, offset: '0' },
            'preload-app.cjs': { size: preloadBytes.length, offset: String(prevBytes.length) },
          },
        },
      },
    }
    const baseJson = JSON.stringify(headerObj)
    const rawHeader = Buffer.from(baseJson + ' '.repeat(pad), 'utf8')
    const alignedLen = (rawHeader.length + 3) & ~3
    const prefix = Buffer.alloc(16 + alignedLen)
    prefix.writeUInt32LE(4, 0)
    prefix.writeUInt32LE(alignedLen + 8, 4)
    prefix.writeUInt32LE(alignedLen + 4, 8)
    prefix.writeUInt32LE(rawHeader.length, 12)
    rawHeader.copy(prefix, 16)
    const asarPath = join(work, `aligned-${pad}.asar`)
    writeFileSync(asarPath, Buffer.concat([prefix, prevBytes, preloadBytes]))
    const asar = readAsarHeader(asarPath)
    assert.equal(readAsarText(asar, ['lib', 'preload-app.cjs']), preloadBytes.toString('utf8'))
  }

  // Verify buildUpdateFeed strict vs --allow-incomplete single-platform rerun behavior.
  const partialFeedDir = join(work, 'feed-partial')
  const fullFeedDir = join(work, 'feed-full')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(partialFeedDir, { recursive: true })
  mkdirSync(fullFeedDir, { recursive: true })
  writeFileSync(join(partialFeedDir, artifactName('2.2.0', RELEASE_TARGETS[0])), 'mac-arm64-bytes')
  assert.throws(
    () => buildUpdateFeed({ dir: partialFeedDir, version: '2.2.0', allowIncomplete: false }),
    /refusing to write an incomplete update feed/u,
  )
  const skipped = buildUpdateFeed({ dir: partialFeedDir, version: '2.2.0', allowIncomplete: true })
  assert.equal(skipped.written, false)
  assert.equal(skipped.found.length, 1)
  assert.equal(skipped.missing.length, RELEASE_TARGETS.length - 1)
  for (const target of RELEASE_TARGETS) {
    writeFileSync(join(fullFeedDir, artifactName('2.2.0', target)), `bytes-${target.key}`)
  }
  const complete = buildUpdateFeed({ dir: fullFeedDir, version: '2.2.0', allowIncomplete: true, notes: 'release notes' })
  assert.equal(complete.written, true)
  assert.equal(complete.missing.length, 0)
  assert.equal(Object.keys(complete.feed.platforms).length, RELEASE_TARGETS.length)

  // M12-9: write-update-feed.mjs CLI with --allow-incomplete must remove stale pre-existing --out file.
  const staleFeedOut = join(partialFeedDir, 'dsmatrix-latest.json')
  writeFileSync(staleFeedOut, '{"version":"0.0.1-stale"}\n')
  const feedCli = spawnSync(
    process.execPath,
    [
      join(ROOT_DIR, 'scripts', 'write-update-feed.mjs'),
      '--dir',
      partialFeedDir,
      '--version',
      '2.2.0',
      '--out',
      staleFeedOut,
      '--allow-incomplete',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(feedCli.status, 0, `write-update-feed CLI failed: ${feedCli.stderr}`)
  assert.equal(existsSync(staleFeedOut), false, 'write-update-feed --allow-incomplete must delete stale --out file when incomplete')
} finally {
  rmSync(work, { recursive: true, force: true })
}

// M12-5: YAML parser validation of pro-overlay.patch.yml (when js-yaml is installed).
if (existsSync(join(ROOT_DIR, 'node_modules', 'js-yaml', 'package.json'))) {
  const realOverlay = readFileSync(join(ROOT_DIR, 'src', 'pro', 'pro-overlay.patch.yml'), 'utf8')
  await assertProOverlayDisabledEntries(realOverlay)
  const tamperedOverlay = realOverlay.replace(/id:\s*otel\r?\n\s*disabled:\s*true/u, 'id: otel\n  disabled: false')
  await assert.rejects(
    () => assertProOverlayDisabledEntries(tamperedOverlay),
    /overlay entry otel must have disabled: true/u,
  )
}

// M12-7, M12-12, M12-13: packaging & workflow hygiene guards.
{
  const debInstall = readFileSync(join(ROOT_DIR, 'resources', 'deb-after-install.sh'), 'utf8')
  const debRemove = readFileSync(join(ROOT_DIR, 'resources', 'deb-after-remove.sh'), 'utf8')
  assert.equal(debInstall.includes('\r'), false, 'resources/deb-after-install.sh must use LF line endings')
  assert.equal(debRemove.includes('\r'), false, 'resources/deb-after-remove.sh must use LF line endings')
  assert.match(debInstall, /PATH="\/usr\/sbin:\/sbin:\$PATH"/u)
  assert.match(debRemove, /PATH="\/usr\/sbin:\/sbin:\$PATH"/u)
  assert.match(debInstall, /case "\$\{1:-configure\}" in/u)
  assert.match(debInstall, /command -v ischroot >\/dev\/null 2>&1 && ! ischroot/u)
  assert.match(debRemove, /command -v ischroot >\/dev\/null 2>&1 && ! ischroot/u)
  assert.match(debInstall, /if \[ -f '\/opt\/DSMatrix\/chrome-sandbox' \]; then\s+chmod 0755 '\/opt\/DSMatrix\/chrome-sandbox'/u)

  const signMacSrc = readFileSync(join(ROOT_DIR, 'scripts', 'sign-mac.mjs'), 'utf8')
  assert.match(signMacSrc, /import\(pathToFileURL\(.+\)\.href\)/u, 'scripts/sign-mac.mjs must wrap dynamic import path in pathToFileURL')

  const releaseYml = readFileSync(join(ROOT_DIR, '.github', 'workflows', 'release.yml'), 'utf8')
  assert.match(
    releaseYml,
    /Verify macOS signing identity[\s\S]{0,220}DSH_PRO_RELEASE:\s*"1"/u,
    'release.yml Verify macOS signing identity must set DSH_PRO_RELEASE: "1"',
  )

  const dockerignore = readFileSync(join(ROOT_DIR, '.dockerignore'), 'utf8')
  assert.equal(/^!patches\b/mu.test(dockerignore), false, '.dockerignore must not keep obsolete !patches entry')
  assert.equal(/^!dsh-runtime\/package\.json\b/mu.test(dockerignore), false, '.dockerignore must not keep obsolete !dsh-runtime/package.json entry')

  const dockerfile = readFileSync(join(ROOT_DIR, 'apps', 'server', 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\$\{PORT:-8080\}\/healthz/u, 'Dockerfile HEALTHCHECK must honor PORT env var')

  const lintUpstreamSrc = readFileSync(join(ROOT_DIR, 'scripts', 'lint-upstream-patched.mjs'), 'utf8')
  assert.equal(/shell:\s*(?:true|process\.platform)/u.test(lintUpstreamSrc), false, 'scripts/lint-upstream-patched.mjs must not trigger Node DEP0190 via shell: true with args')

  // Verify orchestrator env var names stay aligned across compose manifests, .env.example, Dockerfile.orchestrator, and CLI.
  const requiredOrchEnvs = [
    'DSMATRIX_ORCHESTRATOR_HOST',
    'DSMATRIX_ORCHESTRATOR_PORT',
    'DSMATRIX_ORCHESTRATOR_TOKEN',
    'DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES',
    'DSMATRIX_CONTAINER_RUNTIME',
    'DSMATRIX_EXEC_NETWORK',
    'DSMATRIX_ORCHESTRATOR_MAX_ACTIVE',
  ]
  const orchCliSrc = readFileSync(join(ROOT_DIR, 'packages', 'orchestrator', 'src', 'cli.ts'), 'utf8')
  const orchDockerfileSrc = readFileSync(join(ROOT_DIR, 'deploy', 'Dockerfile.orchestrator'), 'utf8')
  const envExampleSrc = readFileSync(join(ROOT_DIR, 'deploy', '.env.example'), 'utf8')
  for (const composeRel of ['deploy/docker-compose.yml', 'deploy/offline/compose.yaml']) {
    const composeSrc = readFileSync(join(ROOT_DIR, composeRel), 'utf8')
    for (const envName of requiredOrchEnvs) {
      assert.ok(composeSrc.includes(envName), `${composeRel} must declare ${envName}`)
      assert.ok(orchCliSrc.includes(envName), `packages/orchestrator/src/cli.ts must read ${envName}`)
    }
    assert.equal(composeSrc.includes('DSMATRIX_DOCKER_NETWORK'), false, `${composeRel} must use DSMATRIX_EXEC_NETWORK instead of stale DSMATRIX_DOCKER_NETWORK`)
    for (const role of ['server', 'postgres', 'orchestrator', 'runner']) {
      assert.ok(
        composeSrc.includes(`container_name: \${DSMATRIX_CONTAINER_PREFIX:-dsmatrix}-${role}`),
        `${composeRel} must set standardized container_name for ${role}`,
      )
    }
    if (composeRel === 'deploy/docker-compose.yml') {
      assert.ok(
        composeSrc.includes('container_name: ${DSMATRIX_CONTAINER_PREFIX:-dsmatrix}-litellm'),
        `${composeRel} must set standardized container_name for litellm`,
      )
    }
  }
  for (const envName of ['DSMATRIX_ORCHESTRATOR_HOST', 'DSMATRIX_ORCHESTRATOR_PORT']) {
    assert.ok(orchDockerfileSrc.includes(envName), `deploy/Dockerfile.orchestrator must declare ${envName}`)
  }
  for (const envName of requiredOrchEnvs.filter((k) => k !== 'DSMATRIX_ORCHESTRATOR_HOST' && k !== 'DSMATRIX_ORCHESTRATOR_PORT')) {
    assert.ok(envExampleSrc.includes(envName), `deploy/.env.example must document ${envName}`)
  }
}

function resolvePython3() {
  for (const [bin, prefixArgs] of [['python3', []], ['python', []], ['py', ['-3']]]) {
    const res = spawnSync(bin, [...prefixArgs, '--version'], { encoding: 'utf8' })
    const output = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim()
    if (res.status === 0 && output.startsWith('Python 3')) return { bin, prefixArgs }
  }
  return null
}

// Verify publish-r2-release.py stays aligned with release-artifacts.mjs and handles checksum/retention edge cases.
{
  const expectedSuffixes = RELEASE_TARGETS.map((target) => `${target.os}-${target.arch}.${target.ext}`)
  const r2ScriptPath = join(ROOT_DIR, 'scripts', 'publish-r2-release.py')
  const r2ScriptSrc = readFileSync(r2ScriptPath, 'utf8')
  const suffixesMatch = /DESKTOP_SUFFIXES\s*=\s*\(([^)]+)\)/u.exec(r2ScriptSrc)
  assert.ok(suffixesMatch, 'publish-r2-release.py must define DESKTOP_SUFFIXES')
  const actualSuffixes = [...suffixesMatch[1].matchAll(/'([^']+)'/gu)].map((match) => match[1])
  assert.deepEqual(actualSuffixes, expectedSuffixes, 'publish-r2-release.py DESKTOP_SUFFIXES must match release-artifacts.mjs')

  const python3 = resolvePython3()
  assert.ok(python3, 'python3 runtime is required to verify publish-r2-release.py')

  const pyTest = spawnSync(
    python3.bin,
    [
      ...python3.prefixArgs,
      '-B',
      '-c',
      `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('publish_r2_release', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

sums = mod.parse_sha256sums('\\n' + 'A'*64 + ' *./dsmatrix-2.0.9-mac-arm64.dmg\\n' + 'b'*64 + '  dsmatrix-2.0.9-win-x64.exe\\n\\n')
assert sums == {
    'dsmatrix-2.0.9-mac-arm64.dmg': 'a'*64,
    'dsmatrix-2.0.9-win-x64.exe': 'b'*64,
}, sums

assert mod.parse_release_key('desktop', 'desktop/v2.0.9/0123456789abcdef/a.dmg') == ('v2.0.9', (2, 0, 9), '0123456789abcdef')
assert mod.parse_release_key('desktop', 'desktop/v2.0.9-rc.1/0123456789abcdef/a.dmg') is None
assert mod.parse_release_key('desktop', 'desktop/manual-notes.txt') is None
assert mod.parse_release_key('server', 'server/console-v2.0.9/abcdef0123456789/pkg.tar.gz') == ('console-v2.0.9', (2, 0, 9), 'abcdef0123456789')
assert mod.extract_active_ref('desktop', {'checksumsUrl': 'https://downloads.dsmatrix.app/desktop/v2.0.8/0123456789abcdef/SHA256SUMS.txt'}) == ('v2.0.8', '0123456789abcdef')
assert mod.extract_active_ref('server', {'url': 'https://downloads.dsmatrix.app/server/console-v2.0.8/abcdef0123456789/pkg.tar.gz'}) == ('console-v2.0.8', 'abcdef0123456789')

objs = [
    {'Key': 'desktop/dsmatrix-latest.json', 'LastModified': '2026-12-22T10:00:00Z'},
    {'Key': 'desktop/v2.0.6-rc.1/0000000000000001/ignored.dmg', 'LastModified': '2026-12-20T00:00:00Z'},
    {'Key': 'desktop/v2.0.7/aaaaaaaaaaaaaaaa/old.dmg', 'LastModified': '2026-12-20T10:00:00Z'},
    {'Key': 'desktop/v2.0.8/bbbbbbbbbbbbbbbb/prev-old.dmg', 'LastModified': '2026-12-21T08:00:00Z'},
    {'Key': 'desktop/v2.0.8/cccccccccccccccc/prev-new.dmg', 'LastModified': '2026-12-21T12:00:00Z'},
    {'Key': 'desktop/v2.0.9/dddddddddddddddd/cur-old.dmg', 'LastModified': '2026-12-22T08:00:00Z'},
]
pre_del = mod.select_keys_to_delete('desktop', objs, 'v2.0.9', 'eeeeeeeeeeeeeeee', current_active=('v2.0.8', 'bbbbbbbbbbbbbbbb'))
assert pre_del == [
    'desktop/v2.0.7/aaaaaaaaaaaaaaaa/old.dmg',
    'desktop/v2.0.8/cccccccccccccccc/prev-new.dmg',
    'desktop/v2.0.9/dddddddddddddddd/cur-old.dmg',
], pre_del

objs_after = objs + [{'Key': 'desktop/v2.0.9/eeeeeeeeeeeeeeee/cur-new.dmg', 'LastModified': '2026-12-22T14:00:00Z'}]
post_del = mod.select_keys_to_delete('desktop', objs_after, 'v2.0.9', 'eeeeeeeeeeeeeeee', current_active=('v2.0.9', 'eeeeeeeeeeeeeeee'))
assert post_del == [
    'desktop/v2.0.7/aaaaaaaaaaaaaaaa/old.dmg',
    'desktop/v2.0.8/bbbbbbbbbbbbbbbb/prev-old.dmg',
    'desktop/v2.0.9/dddddddddddddddd/cur-old.dmg',
], post_del

# Backfilling an older version below the top 2 must delete it after skipping promotion.
backfill_objs = [
    {'Key': 'desktop/v2.0.9/eeeeeeeeeeeeeeee/v209.dmg', 'LastModified': '2026-12-22T14:00:00Z'},
    {'Key': 'desktop/v2.0.8/cccccccccccccccc/v208.dmg', 'LastModified': '2026-12-21T12:00:00Z'},
    {'Key': 'desktop/v2.0.7/aaaaaaaaaaaaaaaa/v207.dmg', 'LastModified': '2026-12-22T15:00:00Z'},
]
backfill_del = mod.select_keys_to_delete(
    'desktop', backfill_objs, 'v2.0.7', 'aaaaaaaaaaaaaaaa',
    current_active=('v2.0.9', 'eeeeeeeeeeeeeeee'), protect_target=False,
)
assert backfill_del == ['desktop/v2.0.7/aaaaaaaaaaaaaaaa/v207.dmg'], backfill_del
`,
      r2ScriptPath,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(pyTest.status, 0, `publish-r2-release.py checks failed:\n${pyTest.stdout}\n${pyTest.stderr}`)
}

// Verify deploy/Dockerfile.virtual-desktop pins cua-driver-rs-v0.28.0, commit SHA, 64-hex tarball SHA256 with unconditional sha256sum -c, and checks `cua-driver --version`.
{
  const vdDockerfile = readFileSync(join(ROOT_DIR, 'deploy', 'Dockerfile.virtual-desktop'), 'utf8')
  assert.ok(vdDockerfile.includes('cua-driver-rs-v0.28.0'), 'Dockerfile.virtual-desktop must pin cua-driver-rs-v0.28.0')
  assert.ok(vdDockerfile.includes('1b50c02e2d34734f64d2d22f54eb76cc97b4a663'), 'Dockerfile.virtual-desktop must pin commit 1b50c02e2d34734f64d2d22f54eb76cc97b4a663')
  assert.match(vdDockerfile, /ARG\s+CUA_DRIVER_TARBALL_SHA256=[0-9a-f]{64}\b/u, 'Dockerfile.virtual-desktop must pin a 64-hex CUA_DRIVER_TARBALL_SHA256')
  assert.ok(vdDockerfile.includes('sha256sum -c'), 'Dockerfile.virtual-desktop must unconditionally verify tarball with sha256sum -c')
  assert.ok(vdDockerfile.includes('tini'), 'Dockerfile.virtual-desktop must install tini entrypoint')
  assert.ok(vdDockerfile.includes('cua-driver --version'), 'Dockerfile.virtual-desktop must verify cua-driver --version during build')
  assert.ok(existsSync(join(ROOT_DIR, 'deploy', 'Dockerfile.virtual-desktop.dockerignore')), 'Dockerfile.virtual-desktop.dockerignore must exist')

  for (const rel of ['Dockerfile.web.dockerignore', 'Dockerfile.virtual-desktop.dockerignore', 'Dockerfile.runner.dockerignore']) {
    const ignore = readFileSync(join(ROOT_DIR, 'deploy', rel), 'utf8')
    const lines = ignore.split(/\r?\n/u)
    for (const pattern of [
      '**/node_modules',
      '**/.build',
      '**/.desktop-build',
      '**/target',
      'upstream/deepseek-harness/native/**/bin',
      'upstream/deepseek-harness/native/**/lib',
      'upstream/deepseek-harness/native/**/.release',
      '**/.env',
      '**/.env.*',
      '!**/*.env.example',
      'deploy/litellm.env',
    ]) {
      assert.ok(
        lines.includes(pattern),
        `deploy/${rel} must include ${pattern} to avoid copying host artifacts or secrets into Docker context`,
      )
    }
  }

  for (const rel of ['docker-compose.yml', 'offline/compose.yaml']) {
    const composeText = readFileSync(join(ROOT_DIR, 'deploy', rel), 'utf8')
    assert.ok(
      composeText.includes('DSMATRIX_DOCKER_GID:-0'),
      `deploy/${rel} orchestrator must declare group_add with DSMATRIX_DOCKER_GID:-0 so non-root dsmatrix can access /var/run/docker.sock`,
    )
  }
  for (const rel of ['offline/.env.example', 'offline/README.zh.md']) {
    const text = readFileSync(join(ROOT_DIR, 'deploy', rel), 'utf8')
    assert.ok(
      text.includes('DSMATRIX_DOCKER_GID'),
      `deploy/${rel} must document DSMATRIX_DOCKER_GID for Linux hosts using --profile web`,
    )
  }

  // Verify both managed Web and Virtual Desktop images persist user HOME inside /data/workspace/home
  // while keeping WORKDIR at the /data/workspace mount point so OCI runc does not pre-create root-owned home/.
  for (const rel of ['Dockerfile.web', 'Dockerfile.virtual-desktop']) {
    const content = readFileSync(join(ROOT_DIR, 'deploy', rel), 'utf8')
    assert.ok(content.includes('--home-dir /data/workspace/home'), `${rel} must set dsmatrix user home to /data/workspace/home`)
    assert.ok(content.includes('HOME=/data/workspace/home'), `${rel} must export HOME=/data/workspace/home`)
    assert.match(content, /^WORKDIR \/data\/workspace$/mu, `${rel} must keep WORKDIR /data/workspace`)
    assert.equal(content.includes('WORKDIR /data/workspace/home'), false, `${rel} must not set WORKDIR /data/workspace/home`)
    assert.ok(content.includes('mkdir -p /data/workspace /data/workspace/home'), `${rel} must create /data/workspace/home`)
    assert.equal(content.includes('/home/dsmatrix'), false, `${rel} must not use ephemeral /home/dsmatrix`)
    assert.ok(content.includes('COPY --from=agent-node-builder /opt/dsmatrix-pnpm /opt/dsmatrix-pnpm'), `${rel} must copy standalone pnpm into runtime stage`)
    assert.ok(content.includes('/opt/dsmatrix-pnpm/bin'), `${rel} must expose /opt/dsmatrix-pnpm/bin on PATH`)
    assert.match(content, /apt-get install -y --no-install-recommends[\s\S]*\bgit\b/u, `${rel} must install git in runtime stage for git-sourced plugins`)
  }
}

// Verify offline compose manifest, release-console workflow, and Kubernetes manifests stay aligned.
{
  const offlineCompose = readFileSync(join(ROOT_DIR, 'deploy', 'offline', 'compose.yaml'), 'utf8')
  assert.ok(offlineCompose.includes('DSMATRIX_VIRTUAL_DESKTOP_IMAGE'), 'deploy/offline/compose.yaml must expose DSMATRIX_VIRTUAL_DESKTOP_IMAGE')
  assert.ok(offlineCompose.includes('dsmatrix-offline/virtual-desktop:__VERSION__-amd64'), 'deploy/offline/compose.yaml must allow virtual-desktop image')
  assert.ok(offlineCompose.includes('DSMATRIX_BROWSER_POOL_URL'), 'deploy/offline/compose.yaml must expose DSMATRIX_BROWSER_POOL_URL')
  assert.ok(offlineCompose.includes('dsmatrix-offline/browser-pool:__VERSION__-amd64'), 'deploy/offline/compose.yaml must allow browser-pool image')
  assert.ok(offlineCompose.includes("profiles: ['runner']"), 'deploy/offline/compose.yaml must provide optional runner profile')
  assert.ok(existsSync(join(ROOT_DIR, 'deploy', 'Dockerfile.browser-pool')), 'Dockerfile.browser-pool must exist')
  assert.ok(existsSync(join(ROOT_DIR, 'deploy', 'Dockerfile.browser-pool.dockerignore')), 'Dockerfile.browser-pool.dockerignore must exist')
  assert.ok(existsSync(join(ROOT_DIR, 'deploy', 'Dockerfile.im-gateway')), 'Dockerfile.im-gateway must exist')
  assert.ok(existsSync(join(ROOT_DIR, 'deploy', 'Dockerfile.im-gateway.dockerignore')), 'Dockerfile.im-gateway.dockerignore must exist')

  const relConsole = readFileSync(join(ROOT_DIR, '.github', 'workflows', 'release-console.yml'), 'utf8')
  for (const img of ['dsmatrix-server', 'dsmatrix-orchestrator', 'runner', 'web', 'virtual-desktop', 'browser-pool', 'im-gateway']) {
    assert.ok(relConsole.includes(img), `release-console.yml must build/publish ${img}`)
  }
  assert.ok(relConsole.includes('ubuntu-24.04-arm'), 'release-console.yml must build native linux/arm64 images on ubuntu-24.04-arm')
  assert.ok(relConsole.includes('docker buildx imagetools create'), 'release-console.yml must merge amd64 and arm64 manifests via imagetools create')
  assert.ok(relConsole.includes('retry_cmd docker buildx imagetools inspect'), 'release-console.yml must retry imagetools inspect against transient GHCR errors')
  assert.ok(relConsole.includes('dsmatrix-buildcache'), 'release-console.yml must configure BuildKit registry cache')
  assert.ok(relConsole.includes('merge-images'), 'release-console.yml must include merge-images job before publish')

  const ciWorkflow = readFileSync(join(ROOT_DIR, '.github', 'workflows', 'ci.yml'), 'utf8')
  const serverSmokeScript = readFileSync(join(ROOT_DIR, 'scripts', 'ci-smoke-server-docker.sh'), 'utf8')
  assert.ok(ciWorkflow.includes('dsmatrix-buildcache'), 'ci.yml must configure BuildKit registry cache for Docker smoke jobs')
  assert.ok(ciWorkflow.includes('WRITE_CACHE'), 'ci.yml must gate BuildKit registry cache writes to main branch builds')
  assert.equal(
    (ciWorkflow.match(/bash scripts\/ci-smoke-server-docker\.sh/gu) ?? []).length,
    2,
    'ci.yml must run scripts/ci-smoke-server-docker.sh in both server-console and contracts jobs',
  )
  for (const [label, content] of [
    ['release-console.yml', relConsole],
    ['ci.yml', ciWorkflow],
    ['scripts/ci-smoke-server-docker.sh', serverSmokeScript],
  ]) {
    const cacheToMatches = content.match(/--cache-to\s+"[^"]+"/gu) ?? []
    assert.ok(cacheToMatches.length > 0, `${label} must configure at least one --cache-to directive`)
    for (const directive of cacheToMatches) {
      assert.ok(
        directive.includes('ignore-error=true'),
        `${label} --cache-to directive must include ignore-error=true: ${directive}`,
      )
    }
  }

  const mainCompose = readFileSync(join(ROOT_DIR, 'deploy', 'docker-compose.yml'), 'utf8')
  assert.ok(mainCompose.includes('DSMATRIX_IMAGE_PREFIX'), 'deploy/docker-compose.yml must support DSMATRIX_IMAGE_PREFIX for prebuilt registry pulls')
  assert.ok(mainCompose.includes('DSMATRIX_IMAGE_TAG'), 'deploy/docker-compose.yml must support DSMATRIX_IMAGE_TAG for version-pinned pulls')
  assert.ok(
    mainCompose.includes('DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES: ${DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES:-${DSMATRIX_IMAGE_PREFIX:-}dsmatrix-web:${DSMATRIX_IMAGE_TAG:-latest},${DSMATRIX_IMAGE_PREFIX:-}dsmatrix-virtual-desktop:${DSMATRIX_IMAGE_TAG:-latest}}'),
    'deploy/docker-compose.yml must derive DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES from DSMATRIX_IMAGE_PREFIX and DSMATRIX_IMAGE_TAG',
  )
  const bpScope = classifyChangedFiles(['packages/browser-pool/src/pool.ts'])
  assert.equal(bpScope.run_server_docker, true, 'packages/browser-pool/ changes must trigger server docker smoke')
  assert.equal(bpScope.run_execution_docker, true, 'packages/browser-pool/ changes must trigger execution docker smoke')
  const imGwScope = classifyChangedFiles(['packages/im-gateway/src/server.ts'])
  assert.equal(imGwScope.run_server_docker, true, 'packages/im-gateway/ changes must trigger server docker smoke')
  assert.equal(imGwScope.run_execution_docker, true, 'packages/im-gateway/ changes must trigger execution docker smoke')

  for (const rel of ['kustomization.yaml', 'namespace.yaml', 'rbac.yaml', 'network-policy.yaml', 'resource-quota.yaml', 'workloads.yaml', 'README.zh.md']) {
    assert.ok(existsSync(join(ROOT_DIR, 'deploy', 'k8s', rel)), `deploy/k8s/${rel} must exist`)
  }
  const k8sNet = readFileSync(join(ROOT_DIR, 'deploy', 'k8s', 'network-policy.yaml'), 'utf8')
  assert.ok(k8sNet.includes('169.254.0.0/16'), 'deploy/k8s/network-policy.yaml must block cloud metadata CIDR')
  assert.ok(k8sNet.includes('workspaces-default-deny'), 'deploy/k8s/network-policy.yaml must enforce default deny')
  const k8sWorkloads = readFileSync(join(ROOT_DIR, 'deploy', 'k8s', 'workloads.yaml'), 'utf8')
  assert.ok(k8sWorkloads.includes('DSMATRIX_ORCHESTRATOR_DRIVER'), 'deploy/k8s/workloads.yaml must set DSMATRIX_ORCHESTRATOR_DRIVER')
  assert.ok(k8sWorkloads.includes('automountServiceAccountToken: false'), 'deploy/k8s/workloads.yaml must disable SA token automount for non-orchestrator pods')
  // Verify Dockerfiles that spawn child processes install tini and use it as PID 1 entrypoint,
  // and Compose runner services enable `init: true` so zombie children are reaped under pids_limit.
  for (const rel of ['Dockerfile.web', 'Dockerfile.runner', 'Dockerfile.virtual-desktop']) {
    const content = readFileSync(join(ROOT_DIR, 'deploy', rel), 'utf8')
    assert.ok(content.includes('tini'), `${rel} must install tini`)
    assert.ok(
      content.includes('ENTRYPOINT ["/usr/bin/tini", "--", "node", "/repo/packages/runner/src/cli.ts"]'),
      `${rel} must use /usr/bin/tini as PID 1 entrypoint`,
    )
    for (const stage of ['agent-python-builder', 'agent-node-builder', 'upstream-builder', 'pro-builder']) {
      assert.ok(content.includes(`AS ${stage}`), `${rel} must isolate ${stage} stage for BuildKit layer caching`)
    }
    assert.equal(/^\s*COPY\s+\.\s+\.\s*$/mu.test(content), false, `${rel} must not use broad COPY . . before heavy build stages`)
    assert.equal(content.includes('uv pip install') && content.includes('--no-cache'), false, `${rel} must not pass --no-cache to uv pip install`)
    assert.ok(content.includes('--mount=type=cache'), `${rel} must configure BuildKit --mount=type=cache`)
  }
  for (const rel of ['docker-compose.yml', 'offline/compose.yaml']) {
    const composeText = readFileSync(join(ROOT_DIR, 'deploy', rel), 'utf8')
    const runnerStart = composeText.indexOf('\n  runner:')
    assert.ok(runnerStart >= 0, `deploy/${rel} must define runner service`)
    const rest = composeText.slice(runnerStart + 1)
    const nextServiceMatch = /\n  [a-z][a-z0-9_-]*:/u.exec(rest.slice(10))
    const runnerBlock = nextServiceMatch !== null ? rest.slice(0, 10 + nextServiceMatch.index) : rest
    assert.ok(runnerBlock.includes('init: true'), `deploy/${rel} runner service must set init: true`)
  }
}

// Verify zero-install architecture boundary script stays dependency-free and parseComposeServices handles YAML variants.
{
  const parsed = parseComposeServices(`
name: sample
services:
  server:
    volumes:
      - server-data:/data # persistent
      - '/opt/cfg:/etc/cfg:ro'
    networks:
      dsmatrix-im-net:
        aliases:
          - api
      dsmatrix-app-net: {}
    ports: ["8080:8080", '9090:9090'] # public
  im-gateway:
    networks: [dsmatrix-im-net]
    ports: []
    volumes:
      - "/tmp:/tmp:rw"
  proxy:
    networks: { dsmatrix-app-net: {}, dsmatrix-extra-net: { aliases: [edge, gw] } }
networks:
  dsmatrix-im-net:
    driver: bridge
`)
  assert.deepEqual(parsed.server, {
    volumes: ['server-data:/data', '/opt/cfg:/etc/cfg:ro'],
    networks: ['dsmatrix-im-net', 'dsmatrix-app-net'],
    ports: ['8080:8080', '9090:9090'],
  })
  assert.deepEqual(parsed['im-gateway'], {
    volumes: ['/tmp:/tmp:rw'],
    networks: ['dsmatrix-im-net'],
    ports: [],
  })
  assert.deepEqual(parsed.proxy, {
    volumes: [],
    networks: ['dsmatrix-app-net', 'dsmatrix-extra-net'],
    ports: [],
  })

  const archSrc = readFileSync(join(ROOT_DIR, 'scripts', 'check-architecture-boundaries.mjs'), 'utf8')
  const staticImports = [...archSrc.matchAll(/^\s*import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/gmu)].map((m) => m[1])
  for (const spec of staticImports) {
    assert.ok(
      spec.startsWith('node:') || spec.startsWith('.'),
      `scripts/check-architecture-boundaries.mjs must not statically import third-party package: ${spec}`,
    )
  }
  const dynamicImports = [...archSrc.matchAll(/\bawait\s+import\(\s*['"]([^'"]+)['"]\s*\)/gu)].map((m) => m[1])
  assert.deepEqual(
    dynamicImports,
    ['typescript'],
    `scripts/check-architecture-boundaries.mjs may only dynamically import 'typescript' (inside checkUnboundMethods), got ${JSON.stringify(dynamicImports)}`,
  )
}

runOfflineTemplateChecks(ROOT_DIR)
runFileSizeAndRoutingChecks()
runBuildOptimizationChecks(ROOT_DIR)

console.log('✓ check-ci-tooling passed')
