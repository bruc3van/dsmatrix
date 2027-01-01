import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { availableParallelism, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const OXLINT_BIN = join(ROOT_DIR, 'node_modules', 'oxlint', 'bin', 'oxlint')
const CHECK_CACHE_FILE = join(ROOT_DIR, '.build', 'check-cache', 'v1.json')

const ALLOWED_SUITES = new Set(['static', 'client', 'server', 'all', 'postgres'])
const DEFAULT_TASK_TIMEOUT_MS = 180_000
const DEFAULT_BROWSER_CONCURRENCY = 4

export const CONSOLE_E2E_TASKS = new Set([
  'check:knowledge-console',
  'check:console-security',
  'check:console-login',
  'check:console-skills-batch',
  'check:console-routes',
])

export const HEAVY_BROWSER_TASKS = new Set([
  ...CONSOLE_E2E_TASKS,
  'check:pro',
  'check:workbench-plugin',
  'check:knowledge-plugin',
])

export const TASK_WEIGHT_SECONDS = {
  'check:knowledge-console': 105,
  'check:console-security': 65,
  'check:knowledge-plugin': 64,
  'pg:server': 60,
  'check:console-login': 42,
  'check:runner': 42,
  'pg:runner': 42,
  'check:pro': 41,
  'check:console-skills-batch': 36,
  'check:console-routes': 34,
  'check:enterprise': 25,
  'pg:gateway': 16,
  'pg:web-platform': 16,
  'check:server': 16,
  'check:workbench-plugin': 15,
  'check:web-platform': 14,
  'pg:scale-guards': 10,
  'check:security': 10,
  'check:legacy-import': 9,
  'check:im-gateway': 9,
  'pg:knowledge-server': 9,
  'pg:directory': 8,
  'typecheck+unbound:root': 8,
  'pg:im-gateway': 8,
  'pg:phase3-autonomous': 8,
  'check:scale-guards': 6,
}

export function orderTasksByWeight(tasks) {
  return tasks
    .map((task, index) => ({ task, index, weight: TASK_WEIGHT_SECONDS[task.name] ?? 5 }))
    .sort((a, b) => (b.weight - a.weight) || (a.index - b.index))
    .map((entry) => entry.task)
}

export function resolveDefaultConcurrency(cpuCount = availableParallelism(), env = process.env) {
  const overrideRaw = (env.DSMATRIX_CI_CONCURRENCY ?? '').trim()
  if (overrideRaw !== '') {
    const parsed = Number.parseInt(overrideRaw, 10)
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed
  }
  const safeCpus = Math.max(1, Number.isSafeInteger(cpuCount) ? cpuCount : 4)
  if (env.CI === 'true' || env.GITHUB_ACTIONS === 'true') {
    return Math.min(Math.max(4, safeCpus), 6)
  }
  return Math.max(4, Math.min(12, safeCpus - 2))
}

export const STANDALONE_CHECK_SCRIPTS = new Set([
  'scripts/check-dco.mjs',
  'scripts/check-mac-signature.mjs',
])

function nodeTask(name, relScript, args = [], extraEnv = {}) {
  return {
    name,
    relScript,
    command: process.execPath,
    args: [join(ROOT_DIR, relScript), ...args],
    env: extraEnv,
  }
}

function toolTask(name, binPath, args) {
  return {
    name,
    relScript: null,
    command: process.execPath,
    args: [binPath, ...args],
    env: {},
  }
}

export const STATIC_TASKS = [
  nodeTask('typecheck+unbound:root', 'scripts/check-architecture-boundaries.mjs', ['--unbound-methods-only=tsconfig.json', '--with-typecheck']),
  nodeTask('typecheck+unbound:workbench-plugin', 'scripts/check-architecture-boundaries.mjs', ['--unbound-methods-only=tsconfig.workbench-plugin.json', '--with-typecheck']),
  nodeTask('typecheck+unbound:knowledge-plugin', 'scripts/check-architecture-boundaries.mjs', ['--unbound-methods-only=tsconfig.knowledge-plugin.json', '--with-typecheck']),
  nodeTask('typecheck+unbound:console', 'scripts/check-architecture-boundaries.mjs', ['--unbound-methods-only=tsconfig.console.json', '--with-typecheck']),
  toolTask('lint:own', OXLINT_BIN, ['-c', '.oxlintrc.json', 'src', 'scripts', 'packages', 'apps']),
  nodeTask('check:architecture', 'scripts/check-architecture-boundaries.mjs', ['--skip-unbound-methods']),
  nodeTask('check:empty-catch', 'scripts/check-empty-catch.mjs'),
  nodeTask('check:no-unknown-casts', 'scripts/check-no-unknown-casts.mjs'),
  nodeTask('check:file-size', 'scripts/check-file-size.mjs'),
  nodeTask('check:identity', 'scripts/check-identity.mjs'),
  nodeTask('check:env-catalog', 'scripts/check-env-catalog.mjs'),
  nodeTask('check:console-tokens', 'scripts/check-console-tokens.mjs'),
  nodeTask('check:ci-tooling', 'scripts/check-ci-tooling.mjs'),
]

// Ordered from heaviest to lightest to prevent worker-pool tail stalls.
export const CLIENT_TASKS = [
  nodeTask('check:enterprise', 'scripts/check-enterprise-reconcile.mjs'),
  nodeTask('check:pro', 'scripts/check-pro-extensions.mjs'),
  nodeTask('check:workbench-plugin', 'scripts/check-workbench-plugin.mjs'),
  nodeTask('check:knowledge-plugin', 'scripts/check-knowledge-plugin.mjs'),
  nodeTask('check:legacy-import', 'scripts/check-legacy-import.mjs'),
  nodeTask('check:security', 'scripts/check-security-controls.mjs'),
  nodeTask('check:workbench-security', 'scripts/check-workbench-security.mjs'),
  nodeTask('check:role-workflows', 'scripts/check-role-workflows.mjs'),
  nodeTask('check:protocol', 'scripts/check-protocol.mjs'),
  nodeTask('check:security-policy', 'scripts/check-security-policy.mjs'),
  nodeTask('check:diagnostics', 'scripts/check-diagnostics.mjs'),
  nodeTask('check:mac-folder-access', 'scripts/check-mac-folder-access.mjs'),
  nodeTask('check:web-to-desktop-migration', 'scripts/check-web-to-desktop-migration.mjs'),
  nodeTask('check:runtime-network', 'scripts/check-runtime-network.mjs'),
  nodeTask('check:legacy-update-feed', 'scripts/check-legacy-update-feed.mjs'),
  nodeTask('check:upstream-cordis-seams', 'scripts/check-upstream-cordis-seams.mjs'),
  nodeTask('check:runner', 'scripts/check-runner.mjs'),
]

// Ordered from heaviest integration / browser suites to fast pure checks.
export const SERVER_TASKS = [
  nodeTask('check:server', 'scripts/check-server.mjs'),
  nodeTask('check:knowledge-server', 'scripts/check-knowledge-server.mjs'),
  nodeTask('check:console-routes', 'scripts/check-console-routes.mjs'),
  nodeTask('check:knowledge-console', 'scripts/check-knowledge-console.mjs'),
  nodeTask('check:console-skills-batch', 'scripts/check-console-skills-batch.mjs'),
  nodeTask('check:console-security', 'scripts/check-console-security.mjs'),
  nodeTask('check:console-login', 'scripts/check-console-login.mjs'),
  nodeTask('check:gateway', 'scripts/check-gateway.mjs'),
  nodeTask('check:mcp-gateway', 'scripts/check-mcp-gateway.mjs'),
  nodeTask('check:gateway-dlp', 'scripts/check-gateway-dlp.mjs'),
  nodeTask('check:skill-submissions', 'scripts/check-skill-submissions.mjs'),
  nodeTask('check:market', 'scripts/check-market.mjs'),
  nodeTask('check:security', 'scripts/check-security-controls.mjs'),
  nodeTask('check:role-workflows', 'scripts/check-role-workflows.mjs'),
  nodeTask('check:scale-guards', 'scripts/check-scale-guards.mjs'),
  nodeTask('check:directory', 'scripts/check-directory.mjs'),
  nodeTask('check:console-logic', 'scripts/check-console-logic.mjs'),
  nodeTask('check:protocol', 'scripts/check-protocol.mjs'),
  nodeTask('check:preset-catalog', 'scripts/check-preset-catalog.mjs'),
  nodeTask('check:oidc', 'scripts/check-oidc.mjs'),
  nodeTask('check:office-catalog', 'scripts/check-office-catalog.mjs'),
  nodeTask('check:console-select', 'scripts/check-console-select.mjs'),
  nodeTask('check:automation-server', 'scripts/check-automation-server.mjs'),
  nodeTask('check:web-platform', 'scripts/check-web-platform.mjs'),
  nodeTask('check:phase3-autonomous', 'scripts/check-phase3-autonomous.mjs'),
  nodeTask('check:im-gateway', 'scripts/check-im-gateway.mjs'),
  nodeTask('check:runner', 'scripts/check-runner.mjs'),
]

export const POSTGRES_TASK_SPECS = [
  {
    name: 'pg:server',
    relScript: 'scripts/check-server.mjs',
    databases: ['check_server', 'check_server_migrate'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_server'),
      DSMATRIX_CHECK_MIGRATE_DATABASE_URL: urlForDb('check_server_migrate'),
    }),
  },
  {
    name: 'pg:knowledge-server',
    relScript: 'scripts/check-knowledge-server.mjs',
    databases: ['check_knowledge'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_knowledge'),
    }),
  },
  {
    name: 'pg:gateway',
    relScript: 'scripts/check-gateway.mjs',
    databases: ['check_gateway'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_gateway'),
    }),
  },
  {
    name: 'pg:mcp-gateway',
    relScript: 'scripts/check-mcp-gateway.mjs',
    databases: ['check_mcp_gateway'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_mcp_gateway'),
    }),
  },
  {
    name: 'pg:gateway-dlp',
    relScript: 'scripts/check-gateway-dlp.mjs',
    databases: ['check_gateway_dlp'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_gateway_dlp'),
    }),
  },
  {
    name: 'pg:skill-submissions',
    relScript: 'scripts/check-skill-submissions.mjs',
    databases: ['check_skill_submissions'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_skill_submissions'),
    }),
  },
  {
    name: 'pg:market',
    relScript: 'scripts/check-market.mjs',
    databases: ['check_market'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_market'),
    }),
  },
  {
    name: 'pg:scale-guards',
    relScript: 'scripts/check-scale-guards.mjs',
    databases: ['check_scale_guards', 'check_scale_guards_legacy', 'check_scale_guards_ha'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_scale_guards'),
      DSMATRIX_CHECK_LEGACY_DATABASE_URL: urlForDb('check_scale_guards_legacy'),
      DSMATRIX_CHECK_HA_DATABASE_URL: urlForDb('check_scale_guards_ha'),
    }),
  },
  {
    name: 'pg:directory',
    relScript: 'scripts/check-directory.mjs',
    databases: [
      'check_directory_feishu',
      'check_directory_dingtalk',
      'check_directory_wecom',
      'check_directory_three_admin_dir',
      'check_directory_std_recover',
    ],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_directory'),
    }),
  },
  {
    name: 'pg:preset-catalog',
    relScript: 'scripts/check-preset-catalog.mjs',
    databases: ['check_preset_catalog'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_preset_catalog'),
    }),
  },
  {
    name: 'pg:oidc',
    relScript: 'scripts/check-oidc.mjs',
    databases: ['check_oidc'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_oidc'),
    }),
  },
  {
    name: 'pg:office-catalog',
    relScript: 'scripts/check-office-catalog.mjs',
    databases: ['check_office_catalog'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_office_catalog'),
    }),
  },
  {
    name: 'pg:automation-server',
    relScript: 'scripts/check-automation-server.mjs',
    databases: ['check_automation'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_automation'),
    }),
  },
  {
    name: 'pg:web-platform',
    relScript: 'scripts/check-web-platform.mjs',
    databases: ['check_web_platform'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_web_platform'),
    }),
  },
  {
    name: 'pg:phase3-autonomous',
    relScript: 'scripts/check-phase3-autonomous.mjs',
    databases: ['check_phase3_autonomous'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_phase3_autonomous'),
    }),
  },
  {
    name: 'pg:im-gateway',
    relScript: 'scripts/check-im-gateway.mjs',
    databases: ['check_im_gateway'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_im_gateway'),
    }),
  },
  {
    name: 'pg:runner',
    relScript: 'scripts/check-runner.mjs',
    databases: ['check_runner'],
    buildEnv: (urlForDb) => ({
      DSMATRIX_CHECK_DATABASE_URL: urlForDb('check_runner'),
    }),
  },
]

const nonServerOnlyScripts = new Set(
  [...STATIC_TASKS, ...CLIENT_TASKS]
    .map((task) => task.relScript)
    .filter(Boolean),
)

export const SERVER_ONLY_CHECK_SCRIPTS = new Set(
  SERVER_TASKS
    .map((task) => task.relScript)
    .filter((rel) => Boolean(rel) && !nonServerOnlyScripts.has(rel)),
)

export function collectRegisteredCheckScripts() {
  return new Set(
    [...STATIC_TASKS, ...CLIENT_TASKS, ...SERVER_TASKS]
      .map((task) => task.relScript)
      .filter(Boolean),
  )
}

export function collectPostgresDatabases() {
  const out = []
  const seen = new Set()
  for (const spec of POSTGRES_TASK_SPECS) {
    for (const db of spec.databases) {
      if (!/^[a-z][a-z0-9_]*$/u.test(db)) {
        throw new Error(`run-ci-checks: invalid PostgreSQL database identifier ${JSON.stringify(db)}`)
      }
      if (!seen.has(db)) {
        seen.add(db)
        out.push(db)
      }
    }
  }
  return out
}

function dedupeTasks(tasks) {
  const seen = new Set()
  return tasks.filter((task) => {
    if (seen.has(task.name)) return false
    seen.add(task.name)
    return true
  })
}

const AFFECTED_DOCS_FILES = new Set([
  'AGENTS.md',
  'README.md',
  'README_EN.md',
  'CHANGELOG.md',
  'apps/console/CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'LICENSE.zh.md',
  'scripts/setup-win-dev-perf.ps1',
])

const AFFECTED_GLOBAL_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.oxlintrc.json',
  'tsconfig.json',
  'tsconfig.workbench-plugin.json',
  'tsconfig.knowledge-plugin.json',
  'tsconfig.console.json',
  'scripts/run-ci-checks.mjs',
  'scripts/detect-ci-scope.mjs',
  'scripts/build-pro.mjs',
  'scripts/build-workbench-plugin.mjs',
  'scripts/build-knowledge-plugin.mjs',
  'scripts/build-enterprise-host-plugin.mjs',
  'upstream/deepseek-harness',
  '.gitmodules',
])

function normalizeRelPath(filePath) {
  return filePath.replace(/\\/gu, '/').replace(/^\.\//u, '').trim()
}

function isAffectedDocPath(rel) {
  return rel.startsWith('docs/') || AFFECTED_DOCS_FILES.has(rel)
}

function isAffectedGlobalPath(rel) {
  return AFFECTED_GLOBAL_FILES.has(rel) || rel.startsWith('upstream-patches/')
}

const CONSOLE_ALL_TASKS = [
  ...CONSOLE_E2E_TASKS,
  'check:console-logic',
  'check:console-select',
]

export function selectAffectedTasks(changedFiles, suite = 'all') {
  const normalized = changedFiles.map(normalizeRelPath).filter(Boolean)
  const fullResult = {
    full: true,
    docsOnly: false,
    staticTaskNames: null,
    contractTaskNames: null,
    postgresTaskNames: null,
    needsProBuild: true,
    needsConsoleBuild: true,
  }
  if (normalized.length === 0) return fullResult
  if (normalized.some(isAffectedGlobalPath)) return fullResult

  const nonDocs = normalized.filter((rel) => !isAffectedDocPath(rel))
  if (nonDocs.length === 0) {
    return {
      full: false,
      docsOnly: true,
      staticTaskNames: new Set(['check:identity', 'check:env-catalog', 'check:ci-tooling']),
      contractTaskNames: new Set(),
      postgresTaskNames: new Set(),
      needsProBuild: false,
      needsConsoleBuild: false,
    }
  }

  const staticTaskNames = new Set([
    'lint:own', 'check:architecture', 'check:empty-catch', 'check:no-unknown-casts',
    'check:file-size', 'check:env-catalog', 'check:ci-tooling',
  ])
  const contractTaskNames = new Set()
  const postgresTaskNames = new Set()
  let needsProBuild = false
  let needsConsoleBuild = false

  const addContracts = (names) => {
    for (const name of names) contractTaskNames.add(name)
  }
  const addPostgres = (names) => {
    for (const name of names) postgresTaskNames.add(name)
  }

  const allRegisteredTasks = [...STATIC_TASKS, ...CLIENT_TASKS, ...SERVER_TASKS]
  const clientTaskNameSet = new Set(CLIENT_TASKS.map((t) => t.name))
  const consoleTaskNameSet = new Set(CONSOLE_ALL_TASKS)

  for (const rel of nonDocs) {
    if (rel.startsWith('packages/protocol/')) {
      return fullResult
    }
    if (rel.startsWith('apps/console/') || rel === 'scripts/build-console.mjs') {
      staticTaskNames.add('typecheck+unbound:console')
      staticTaskNames.add('check:console-tokens')
      addContracts(CONSOLE_ALL_TASKS)
      needsConsoleBuild = true
      continue
    }
    if (rel.startsWith('apps/server/src/knowledge') || rel.startsWith('apps/server/src/routes/knowledge')) {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:knowledge-server', 'check:knowledge-console', 'check:knowledge-plugin', 'check:automation-server', 'check:console-routes', 'check:directory', 'check:server', 'check:security'])
      addPostgres(['pg:knowledge-server', 'pg:automation-server', 'pg:directory', 'pg:server'])
      needsProBuild = true
      needsConsoleBuild = true
      continue
    }
    if (rel.startsWith('apps/server/src/im/') || rel === 'apps/server/src/routes/im.ts') {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:im-gateway', 'check:phase3-autonomous', 'check:console-routes', 'check:server'])
      addPostgres(['pg:im-gateway', 'pg:phase3-autonomous', 'pg:server'])
      needsConsoleBuild = true
      continue
    }
    if (/^apps\/server\/src\/(?:automation|routes\/(?:automation-admin|runner|member-workspace-nodes|member-runs|member-approvals)\.ts$)/u.test(rel)) {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:automation-server', 'check:phase3-autonomous', 'check:web-platform', 'check:runner', 'check:im-gateway', 'check:console-routes', 'check:server'])
      addPostgres(['pg:automation-server', 'pg:phase3-autonomous', 'pg:web-platform', 'pg:runner', 'pg:im-gateway', 'pg:server'])
      needsConsoleBuild = true
      continue
    }
    if (rel === 'apps/server/src/routes/security.ts') {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:security', 'check:security-policy', 'check:gateway-dlp', 'check:console-security', 'check:console-routes', 'check:im-gateway', 'check:web-platform', 'check:server'])
      addPostgres(['pg:gateway-dlp', 'pg:im-gateway', 'pg:web-platform', 'pg:server'])
      needsConsoleBuild = true
      continue
    }
    if (rel === 'apps/server/src/routes/gateway-usage.ts') {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:gateway', 'check:gateway-dlp', 'check:mcp-gateway', 'check:automation-server', 'check:runner', 'check:scale-guards', 'check:security', 'check:console-routes', 'check:server'])
      addPostgres(['pg:gateway', 'pg:gateway-dlp', 'pg:mcp-gateway', 'pg:automation-server', 'pg:runner', 'pg:scale-guards', 'pg:server'])
      needsConsoleBuild = true
      continue
    }
    if (rel === 'apps/server/src/routes/market.ts' || rel === 'apps/server/src/routes/skills-mcps.ts') {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:market', 'check:skill-submissions', 'check:office-catalog', 'check:preset-catalog', 'check:console-skills-batch', 'check:gateway', 'check:gateway-dlp', 'check:mcp-gateway', 'check:automation-server', 'check:runner', ...(rel === 'apps/server/src/routes/market.ts' ? ['check:web-platform'] : []), 'check:role-workflows', 'check:scale-guards', 'check:security', 'check:console-routes', 'check:server'])
      addPostgres(['pg:market', 'pg:skill-submissions', 'pg:office-catalog', 'pg:preset-catalog', 'pg:gateway', 'pg:gateway-dlp', 'pg:mcp-gateway', 'pg:automation-server', 'pg:runner', ...(rel === 'apps/server/src/routes/market.ts' ? ['pg:web-platform'] : []), 'pg:scale-guards', 'pg:server'])
      needsConsoleBuild = true
      continue
    }
    if (rel === 'apps/server/src/routes/admin-identity.ts') {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:oidc', 'check:directory', 'check:console-routes', 'check:gateway', 'check:gateway-dlp', 'check:knowledge-server', 'check:market', 'check:mcp-gateway', 'check:security', 'check:scale-guards', 'check:role-workflows', 'check:server'])
      addPostgres(['pg:oidc', 'pg:directory', 'pg:gateway', 'pg:gateway-dlp', 'pg:knowledge-server', 'pg:market', 'pg:mcp-gateway', 'pg:scale-guards', 'pg:server'])
      needsConsoleBuild = true
      continue
    }
    if (rel.startsWith('apps/server/')) {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(SERVER_TASKS.map((t) => t.name))
      addPostgres(POSTGRES_TASK_SPECS.map((s) => s.name))
      needsConsoleBuild = true
      if (rel === 'apps/server/src/pages.ts') {
        addContracts(['check:pro'])
        needsProBuild = true
      }
      continue
    }
    if (rel.startsWith('packages/security-policy/')) {
      staticTaskNames.add('typecheck+unbound:root')
      staticTaskNames.add('typecheck+unbound:console')
      staticTaskNames.add('typecheck+unbound:workbench-plugin')
      addContracts([
        'check:security-policy',
        'check:security',
        'check:gateway-dlp',
        'check:workbench-security',
        'check:console-security',
        'check:enterprise',
      ])
      addPostgres(['pg:gateway-dlp'])
      needsProBuild = true
      needsConsoleBuild = true
      continue
    }
    if (rel.startsWith('packages/knowledge-plugin/')) {
      staticTaskNames.add('typecheck+unbound:knowledge-plugin')
      staticTaskNames.add('typecheck+unbound:root')
      staticTaskNames.add('check:upstream-cordis-seams')
      addContracts(['check:knowledge-plugin', 'check:knowledge-server', 'check:pro'])
      addPostgres(['pg:knowledge-server'])
      needsProBuild = true
      continue
    }
    if (rel.startsWith('packages/enterprise-host-plugin/') || rel.startsWith('packages/runtime-reconciler/')) {
      staticTaskNames.add('typecheck+unbound:root')
      staticTaskNames.add('check:upstream-cordis-seams')
      addContracts(['check:enterprise', 'check:pro', 'check:runner', 'check:web-platform'])
      addPostgres(['pg:runner', 'pg:web-platform'])
      needsProBuild = true
      continue
    }
    if (rel.startsWith('packages/runner/')) {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:runner', 'check:web-platform', 'check:phase3-autonomous'])
      addPostgres(['pg:runner', 'pg:web-platform', 'pg:phase3-autonomous'])
      continue
    }
    if (rel.startsWith('packages/orchestrator/') || rel.startsWith('packages/browser-pool/')) {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:web-platform', 'check:phase3-autonomous', 'check:runner'])
      addPostgres(['pg:web-platform', 'pg:phase3-autonomous', 'pg:runner'])
      continue
    }
    if (rel.startsWith('packages/im-adapters/') || rel.startsWith('packages/im-gateway/')) {
      staticTaskNames.add('typecheck+unbound:root')
      addContracts(['check:im-gateway', 'check:automation-server'])
      addPostgres(['pg:im-gateway', 'pg:automation-server'])
      continue
    }
    if (rel.startsWith('src/workbench-plugin/')) {
      staticTaskNames.add('typecheck+unbound:workbench-plugin')
      staticTaskNames.add('check:upstream-cordis-seams')
      addContracts(['check:workbench-plugin', 'check:workbench-security', 'check:pro'])
      needsProBuild = true
      continue
    }
    if (rel.startsWith('src/pro/')) {
      staticTaskNames.add('typecheck+unbound:root')
      staticTaskNames.add('typecheck+unbound:workbench-plugin')
      staticTaskNames.add('check:upstream-cordis-seams')
      if (rel.startsWith('src/pro/shell-pages/')) staticTaskNames.add('check:console-tokens')
      addContracts(CLIENT_TASKS.map((t) => t.name))
      needsProBuild = true
      continue
    }
    if (rel.startsWith('deploy/')) {
      addContracts(['check:web-platform'])
      addPostgres(['pg:web-platform'])
      continue
    }
    if (rel === 'scripts/lib/console-e2e-harness.mjs') {
      addContracts(CONSOLE_E2E_TASKS)
      needsConsoleBuild = true
      continue
    }
    const checksMatch = /^scripts\/checks\/([a-z0-9-]+)\//u.exec(rel)
    const mappedCheckRel = checksMatch ? `scripts/check-${checksMatch[1]}.mjs` : rel
    if (mappedCheckRel.startsWith('scripts/check-') && mappedCheckRel.endsWith('.mjs')) {
      const matched = allRegisteredTasks.filter((t) => t.relScript === mappedCheckRel)
      const matchedPg = POSTGRES_TASK_SPECS.filter((s) => s.relScript === mappedCheckRel)
      if (matched.length === 0 && matchedPg.length === 0 && !STANDALONE_CHECK_SCRIPTS.has(mappedCheckRel)) {
        return fullResult
      }
      for (const t of matched) {
        if (STATIC_TASKS.some((st) => st.name === t.name)) {
          staticTaskNames.add(t.name)
        } else {
          contractTaskNames.add(t.name)
        }
        if (clientTaskNameSet.has(t.name)) needsProBuild = true
        if (consoleTaskNameSet.has(t.name)) needsConsoleBuild = true
      }
      for (const s of matchedPg) postgresTaskNames.add(s.name)
      continue
    }
    return fullResult
  }

  return {
    full: false,
    docsOnly: false,
    suite,
    staticTaskNames,
    contractTaskNames,
    postgresTaskNames,
    needsProBuild,
    needsConsoleBuild,
  }
}

function readLocalChangedFiles({ base = '', head = '' } = {}) {
  if (base) {
    const args = ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', base]
    if (head) args.push(head)
    const res = spawnSync('git', args, { cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    if (res.status !== 0) return null
    return res.stdout.split(/\r?\n/u).map(normalizeRelPath).filter(Boolean)
  }
  const diffRes = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', 'HEAD'],
    { cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const untrackedRes = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'],
    { cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  if (diffRes.status !== 0 || untrackedRes.status !== 0) return null
  return [...new Set([
    ...diffRes.stdout.split(/\r?\n/u),
    ...untrackedRes.stdout.split(/\r?\n/u),
  ].map(normalizeRelPath).filter(Boolean))]
}

function buildRepoFileFingerprintMap() {
  const lsRes = spawnSync('git', ['ls-files', '-s', '-z'], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (lsRes.status !== 0) return null
  const map = new Map()
  for (const entry of lsRes.stdout.split('\0')) {
    if (!entry) continue
    const tabIdx = entry.indexOf('\t')
    if (tabIdx < 0) continue
    const meta = entry.slice(0, tabIdx).split(' ')
    const rel = normalizeRelPath(entry.slice(tabIdx + 1))
    if (meta[1] && rel) map.set(rel, meta[1])
  }

  const statusRes = spawnSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (statusRes.status !== 0) return null
  const tokens = statusRes.stdout.split('\0')
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const statusCode = entry.slice(0, 2)
    const rel = normalizeRelPath(entry.slice(3))
    if (statusCode.includes('R') || statusCode.includes('C')) {
      const origRaw = tokens[i + 1]
      i += 1
      const origRel = origRaw ? normalizeRelPath(origRaw) : ''
      if (origRel && !origRel.startsWith('.build/')) {
        const origFull = join(ROOT_DIR, origRel)
        if (!existsSync(origFull)) map.delete(origRel)
      }
    }
    if (!rel || rel.startsWith('.build/')) continue
    const fullPath = join(ROOT_DIR, rel)
    if (!existsSync(fullPath)) {
      map.delete(rel)
      continue
    }
    const content = tryReadFileBuffer(fullPath)
    if (content !== null) {
      const digest = createHash('sha256').update(content).digest('hex')
      map.set(rel, `wt:${digest}`)
    }
  }
  return map
}

function tryReadFileBuffer(filePath) {
  try {
    return readFileSync(filePath)
  } catch (_unreadableEntry) {
    // Directory or submodule entry; keep index blob hash if present.
    return null
  }
}

function loadStoredCheckCache() {
  if (!existsSync(CHECK_CACHE_FILE)) return {}
  let raw = ''
  try {
    raw = readFileSync(CHECK_CACHE_FILE, 'utf8')
  } catch (_unreadableCacheFile) {
    // Ignore unreadable local cache file and rebuild on next passing run.
    return {}
  }
  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch (_corruptCacheFile) {
    // Ignore corrupt local cache JSON and rebuild cleanly on next passing run.
    return {}
  }
  if (parsed && typeof parsed === 'object' && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
    return { ...parsed.entries }
  }
  return {}
}

function persistCheckCache(entries) {
  const payload = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries }, null, 2) + '\n'
  try {
    mkdirSync(dirname(CHECK_CACHE_FILE), { recursive: true })
  } catch (_cacheDirCreateFailed) {
    // Local check cache directory creation failure must not fail passing checks.
    return false
  }
  try {
    writeFileSync(CHECK_CACHE_FILE, payload, 'utf8')
  } catch (_cacheWriteFailed) {
    // Local check cache persistence must never fail a passing verification run.
    return false
  }
  return true
}

function createTaskCache(enabled) {
  if (!enabled || process.env.CI === 'true') {
    return { enabled: false, entries: {}, dirty: false, computeKey: () => null, flush: () => {} }
  }
  const repoMap = buildRepoFileFingerprintMap()
  if (!repoMap) {
    return { enabled: false, entries: {}, dirty: false, computeKey: () => null, flush: () => {} }
  }
  const sortedEntries = [...repoMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  const repoTreeHash = createHash('sha256')
  for (const [rel, hash] of sortedEntries) {
    repoTreeHash.update(rel)
    repoTreeHash.update('\0')
    repoTreeHash.update(hash)
    repoTreeHash.update('\n')
  }
  const globalRepoDigest = repoTreeHash.digest('hex')
  const stored = loadStoredCheckCache()

  return {
    enabled: true,
    entries: stored,
    dirty: false,
    computeKey(task) {
      const envEntries = Object.entries(task.env ?? {})
        .filter(([k]) => k !== 'DSMATRIX_CONSOLE_E2E_WS_ENDPOINT')
        .sort((a, b) => a[0].localeCompare(b[0]))
      return createHash('sha256')
        .update(JSON.stringify({
          node: process.version,
          platform: process.platform,
          name: task.name,
          args: task.args,
          env: envEntries,
          repo: globalRepoDigest,
        }))
        .digest('hex')
    },
    flush() {
      if (!this.dirty) return
      if (persistCheckCache(this.entries)) {
        this.dirty = false
      }
    },
  }
}

export function parsePgConnectionTemplate(pgBaseUrl) {
  const parsed = new URL(pgBaseUrl)
  const explicitDb = decodeURIComponent(parsed.pathname.replace(/^\/+|\/+$/gu, ''))
  const search = parsed.search
  parsed.pathname = ''
  parsed.search = ''
  parsed.hash = ''
  const originBase = parsed.toString().replace(/\/+$/u, '')
  return {
    originBase,
    explicitDb,
    search,
    urlForDb: (dbName) => `${originBase}/${dbName}${search}`,
  }
}

export function normalizePgBaseUrl(pgBaseUrl) {
  const { originBase, search } = parsePgConnectionTemplate(pgBaseUrl)
  return `${originBase}${search}`
}

export function buildPostgresTasks(pgBaseUrl) {
  const { urlForDb } = parsePgConnectionTemplate(pgBaseUrl)
  return POSTGRES_TASK_SPECS.map((spec) =>
    nodeTask(spec.name, spec.relScript, [], spec.buildEnv(urlForDb)),
  )
}

export function resolvePgAdminCandidates(explicitDb, dbNames = []) {
  const targetSet = new Set(dbNames)
  return [...new Set([
    ...(explicitDb && !targetSet.has(explicitDb) ? [explicitDb] : []),
    'dsmatrix',
    'postgres',
  ].filter((db) => !targetSet.has(db)))]
}

export async function ensurePostgresDatabases(
  pgBaseUrl,
  dbNames = collectPostgresDatabases(),
  { allowLocalRoleFallback = false } = {},
) {
  const primaryTemplate = parsePgConnectionTemplate(pgBaseUrl)
  const candidateTemplates = [primaryTemplate]
  if (allowLocalRoleFallback) {
    let localUser = ''
    try {
      localUser = userInfo().username
    } catch (_userInfoUnavailable) {
      // Containerized environments without passwd entry skip OS username fallback.
    }
    if (localUser) {
      candidateTemplates.push(
        parsePgConnectionTemplate(`postgres://${encodeURIComponent(localUser)}@127.0.0.1:5432${primaryTemplate.search}`),
      )
    }
    candidateTemplates.push(
      parsePgConnectionTemplate(`postgres://postgres@127.0.0.1:5432${primaryTemplate.search}`),
    )
  }

  const serverRequire = createRequire(join(ROOT_DIR, 'apps', 'server', 'package.json'))
  const { Client } = serverRequire('pg')

  let client = null
  let resolvedUrl = pgBaseUrl
  let lastConnectError = null
  const seenOrigins = new Set()

  outer: for (const tmpl of candidateTemplates) {
    if (seenOrigins.has(tmpl.originBase)) continue
    seenOrigins.add(tmpl.originBase)
    const adminCandidates = resolvePgAdminCandidates(tmpl.explicitDb, dbNames)
    for (const adminDb of adminCandidates) {
      const candidate = new Client({ connectionString: tmpl.urlForDb(adminDb) })
      try {
        await candidate.connect()
        client = candidate
        resolvedUrl = tmpl.explicitDb ? tmpl.urlForDb(tmpl.explicitDb) : `${tmpl.originBase}${tmpl.search}`
        break outer
      } catch (error) {
        lastConnectError = error
        try {
          await candidate.end()
        } catch (_ignoreEndError) {
          // Failed connection cleanup does not mask lastConnectError.
        }
        if (error?.code === '3D000') continue
        if (allowLocalRoleFallback && (error?.code === '28000' || error?.code === '28P01')) break
        throw error
      }
    }
  }
  if (!client) {
    throw lastConnectError ?? new Error('run-ci-checks: could not connect to PostgreSQL admin database')
  }

  try {
    for (const dbName of dbNames) {
      if (!/^[a-z][a-z0-9_]*$/u.test(dbName)) {
        throw new Error(`run-ci-checks: invalid PostgreSQL database identifier ${JSON.stringify(dbName)}`)
      }
      try {
        await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      } catch (dropError) {
        if (dropError?.code === '42601') {
          await client.query(`DROP DATABASE IF EXISTS "${dbName}"`)
        } else {
          throw dropError
        }
      }
      await client.query(`CREATE DATABASE "${dbName}"`)
    }
  } finally {
    await client.end()
  }
  return resolvedUrl
}

export async function dropPostgresDatabases(pgBaseUrl, dbNames = collectPostgresDatabases()) {
  const tmpl = parsePgConnectionTemplate(pgBaseUrl)
  const serverRequire = createRequire(join(ROOT_DIR, 'apps', 'server', 'package.json'))
  const { Client } = serverRequire('pg')
  let client = null
  const adminCandidates = resolvePgAdminCandidates(tmpl.explicitDb, dbNames)
  for (const adminDb of adminCandidates) {
    const candidate = new Client({ connectionString: tmpl.urlForDb(adminDb) })
    try {
      await candidate.connect()
      client = candidate
      break
    } catch (error) {
      try {
        await candidate.end()
      } catch (_ignoreEndError) {
        // Ignore cleanup failure on failed admin connect.
      }
      if (error?.code !== '3D000') throw error
    }
  }
  if (!client) return
  try {
    for (const dbName of dbNames) {
      if (!/^[a-z][a-z0-9_]*$/u.test(dbName)) continue
      try {
        await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      } catch (_dropFallback) {
        await client.query(`DROP DATABASE IF EXISTS "${dbName}"`)
      }
    }
  } finally {
    await client.end()
  }
}

function tailLines(text, maxLines = 100) {
  const trimmed = text.trimEnd()
  if (!trimmed) return ''
  const lines = trimmed.split(/\r?\n/u)
  if (lines.length <= maxLines) return trimmed
  return `... (${lines.length - maxLines} earlier line(s) omitted)\n${lines.slice(-maxLines).join('\n')}`
}

export function runTask(
  task,
  { timeoutMs = DEFAULT_TASK_TIMEOUT_MS, killGraceMs = 5_000, settleGraceMs = 2_000 } = {},
) {
  const startedAt = performance.now()
  const isPosix = process.platform !== 'win32'
  return new Promise((resolveTask) => {
    const child = spawn(task.command, task.args, {
      cwd: ROOT_DIR,
      env: { ...process.env, ...task.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: isPosix,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let killTimer = null
    let forceSettleTimer = null
    let settled = false

    const signalProcessGroup = (sig) => {
      if (typeof child.pid !== 'number') return
      try {
        process.kill(-child.pid, sig)
      } catch (err) {
        if (err?.code !== 'ESRCH') {
          try {
            child.kill(sig)
          } catch (_ignoreChildKill) {
            // Child exited between process-group signal failure and fallback direct kill.
          }
        }
      }
    }

    const finish = (payload) => {
      if (settled) return
      settled = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      if (forceSettleTimer) clearTimeout(forceSettleTimer)
      resolveTask(payload)
    }

    const scheduleForceSettle = () => {
      forceSettleTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish({
          name: task.name,
          ok: false,
          timedOut: true,
          forcedSettle: true,
          seconds: (performance.now() - startedAt) / 1000,
          stdout,
          stderr,
          status: child.exitCode,
          signal: child.signalCode ?? null,
        })
      }, settleGraceMs)
      forceSettleTimer.unref()
    }

    const timeoutTimer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          if (!isPosix && typeof child.pid === 'number') {
            spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
            scheduleForceSettle()
            return
          }
          signalProcessGroup('SIGTERM')
          killTimer = setTimeout(() => {
            signalProcessGroup('SIGKILL')
            scheduleForceSettle()
          }, killGraceMs)
          killTimer.unref()
        }, timeoutMs)
      : null
    timeoutTimer?.unref()

    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.once('error', (error) => {
      finish({
        name: task.name,
        ok: false,
        timedOut,
        seconds: (performance.now() - startedAt) / 1000,
        stdout,
        stderr: `${stderr}\n${error.message}`.trim(),
        status: null,
        signal: null,
      })
    })
    child.once('close', (code, signal) => {
      finish({
        name: task.name,
        ok: !timedOut && code === 0 && signal === null,
        timedOut,
        seconds: (performance.now() - startedAt) / 1000,
        stdout,
        stderr,
        status: code,
        signal: signal ?? null,
      })
    })
  })
}

async function runPool(label, tasks, concurrency, taskOptions = {}) {
  const startedAt = performance.now()
  if (tasks.length === 0) {
    console.log(`[run-ci-checks] ${label}: 0 task(s)`)
    return { failed: [], wallSeconds: 0, cpuSeconds: 0 }
  }
  const cache = taskOptions.cache
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length))
  const browserLimit = Math.max(1, Math.min(workerCount, taskOptions.browserConcurrency ?? DEFAULT_BROWSER_CONCURRENCY))

  const results = new Array(tasks.length)
  const uncachedIndices = []
  let cachedCount = 0

  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i]
    if (cache?.enabled) {
      const key = cache.computeKey(task)
      if (key !== null && cache.entries[task.name] === key) {
        results[i] = {
          name: task.name,
          ok: true,
          cached: true,
          timedOut: false,
          seconds: 0,
          stdout: '',
          stderr: '',
          status: 0,
          signal: null,
        }
        cachedCount += 1
        console.log(`↺ ${task.name} (cached)`)
        continue
      }
    }
    uncachedIndices.push(i)
  }

  let sharedBrowserServer = null
  const uncachedConsoleCount = uncachedIndices.filter((idx) => CONSOLE_E2E_TASKS.has(tasks[idx].name)).length
  if (uncachedConsoleCount >= 2 && (process.env.DSMATRIX_CONSOLE_E2E_ENGINE ?? 'auto').trim().toLowerCase() !== 'electron') {
    const { launchSharedConsoleBrowserServer } = await import('./lib/console-e2e-harness.mjs')
    sharedBrowserServer = await launchSharedConsoleBrowserServer()
  }
  const sharedWsEndpoint = sharedBrowserServer?.wsEndpoint() ?? ''

  const effectiveTasks = tasks.map((task) => {
    if (sharedWsEndpoint && CONSOLE_E2E_TASKS.has(task.name)) {
      return {
        ...task,
        env: { ...task.env, DSMATRIX_CONSOLE_E2E_WS_ENDPOINT: sharedWsEndpoint },
      }
    }
    return task
  })

  const claimed = new Set()
  let activeBrowserCount = 0
  const slotWaiters = []

  const notifyBrowserSlot = () => {
    while (slotWaiters.length > 0 && activeBrowserCount < browserLimit) {
      const wake = slotWaiters.shift()
      wake()
    }
  }

  const pickNextIndex = () => {
    let hasPendingBrowser = false
    for (const idx of uncachedIndices) {
      if (claimed.has(idx)) continue
      const isBrowser = HEAVY_BROWSER_TASKS.has(effectiveTasks[idx].name)
      if (!isBrowser || activeBrowserCount < browserLimit) {
        claimed.add(idx)
        if (isBrowser) activeBrowserCount += 1
        return { idx, isBrowser, wait: false }
      }
      hasPendingBrowser = true
    }
    return { idx: -1, isBrowser: false, wait: hasPendingBrowser }
  }

  async function worker() {
    while (true) {
      const picked = pickNextIndex()
      if (picked.idx === -1) {
        if (!picked.wait) return
        await new Promise((resolveWait) => { slotWaiters.push(resolveWait) })
        continue
      }
      const { idx, isBrowser } = picked
      const task = effectiveTasks[idx]
      let result
      try {
        result = await runTask(task, taskOptions)
      } finally {
        if (isBrowser) {
          activeBrowserCount -= 1
          notifyBrowserSlot()
        }
      }
      results[idx] = result
      if (result.ok) {
        if (cache?.enabled) {
          const key = cache.computeKey(tasks[idx])
          if (key !== null) {
            cache.entries[tasks[idx].name] = key
            cache.dirty = true
          }
        }
        console.log(`✓ ${result.name} (${result.seconds.toFixed(2)}s)`)
      } else {
        const exitDesc = result.timedOut
          ? `TIMED OUT after ${result.seconds.toFixed(2)}s, exit=${String(result.status ?? result.signal)}${result.forcedSettle ? ', forcedSettle=true' : ''}`
          : `${result.seconds.toFixed(2)}s, exit=${String(result.status ?? result.signal)}`
        console.error(`✗ ${result.name} (${exitDesc})`)
        const outTail = result.timedOut ? tailLines(result.stdout) : result.stdout.trimEnd()
        const errTail = result.timedOut ? tailLines(result.stderr) : result.stderr.trimEnd()
        if (outTail) console.error(outTail)
        if (errTail) console.error(errTail)
      }
    }
  }

  try {
    if (uncachedIndices.length > 0) {
      const actualWorkers = Math.max(1, Math.min(workerCount, uncachedIndices.length))
      const sharedNote = sharedWsEndpoint ? ', sharedChromium=on' : ''
      console.log(
        `[run-ci-checks] ${label}: ${uncachedIndices.length} task(s)${cachedCount > 0 ? ` (+${cachedCount} cached)` : ''}, concurrency=${actualWorkers}, browserLimit=${browserLimit}${sharedNote}`,
      )
      await Promise.all(Array.from({ length: actualWorkers }, () => worker()))
    } else {
      console.log(`[run-ci-checks] ${label}: ${cachedCount}/${tasks.length} task(s) served from cache`)
    }
  } finally {
    if (sharedBrowserServer !== null) {
      try {
        await sharedBrowserServer.close()
      } catch (_ignoreSharedServerClose) {
        // Shared browser server shutdown is best-effort after pool completion.
      }
    }
    cache?.flush()
  }

  const wallSeconds = (performance.now() - startedAt) / 1000
  const cpuSeconds = results.reduce((sum, item) => sum + item.seconds, 0)
  const failed = results.filter((item) => !item.ok)
  console.log(
    `[run-ci-checks] ${label} done: passed=${results.length - failed.length}/${results.length}${cachedCount > 0 ? ` (cached=${cachedCount})` : ''}, wall=${wallSeconds.toFixed(2)}s, cumulative=${cpuSeconds.toFixed(2)}s`,
  )
  return { failed, wallSeconds, cpuSeconds }
}

function hasBuildArtifacts() {
  return (
    existsSync(join(ROOT_DIR, '.build', 'pro-extension.mjs'))
    && existsSync(join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'))
    && existsSync(join(ROOT_DIR, '.build', 'knowledge-plugin', 'lib', 'index.js'))
    && existsSync(join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'))
  )
}

function hasConsoleBuildArtifacts() {
  return existsSync(join(ROOT_DIR, 'apps', 'console', 'dist', 'index.html'))
}

function applyTaskFilter(tasks, filters) {
  if (!filters || filters.length === 0) return tasks
  return tasks.filter((task) => {
    const lower = task.name.toLowerCase()
    return filters.some((pattern) => lower.includes(pattern))
  })
}

export function parseCliArgs(argv) {
  const envTimeout = process.env.DSMATRIX_CI_TASK_TIMEOUT_MS
    ? Number.parseInt(process.env.DSMATRIX_CI_TASK_TIMEOUT_MS, 10)
    : DEFAULT_TASK_TIMEOUT_MS
  const options = {
    suite: '',
    concurrency: resolveDefaultConcurrency(),
    browserConcurrency: DEFAULT_BROWSER_CONCURRENCY,
    pgBaseUrl: process.env.DSMATRIX_PG_BASE_URL ?? 'postgres://dsmatrix:dsmatrix@127.0.0.1:5432',
    explicitPgBaseUrl: Boolean(process.env.DSMATRIX_PG_BASE_URL),
    taskTimeoutMs: envTimeout,
    skipPgCreate: false,
    dropPgAfter: false,
    affected: false,
    base: '',
    head: '',
    filters: [],
    cache: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--suite') {
      options.suite = argv[++i] ?? ''
    } else if (arg.startsWith('--suite=')) {
      options.suite = arg.slice('--suite='.length)
    } else if (arg === '--concurrency') {
      options.concurrency = Number.parseInt(argv[++i] ?? '', 10)
    } else if (arg.startsWith('--concurrency=')) {
      options.concurrency = Number.parseInt(arg.slice('--concurrency='.length), 10)
    } else if (arg === '--browser-concurrency') {
      options.browserConcurrency = Number.parseInt(argv[++i] ?? '', 10)
    } else if (arg.startsWith('--browser-concurrency=')) {
      options.browserConcurrency = Number.parseInt(arg.slice('--browser-concurrency='.length), 10)
    } else if (arg === '--pg-base-url') {
      options.pgBaseUrl = argv[++i] ?? ''
      options.explicitPgBaseUrl = true
    } else if (arg.startsWith('--pg-base-url=')) {
      options.pgBaseUrl = arg.slice('--pg-base-url='.length)
      options.explicitPgBaseUrl = true
    } else if (arg === '--task-timeout-ms') {
      options.taskTimeoutMs = Number.parseInt(argv[++i] ?? '', 10)
    } else if (arg.startsWith('--task-timeout-ms=')) {
      options.taskTimeoutMs = Number.parseInt(arg.slice('--task-timeout-ms='.length), 10)
    } else if (arg === '--skip-pg-create') {
      options.skipPgCreate = true
    } else if (arg === '--drop-pg-after') {
      options.dropPgAfter = true
    } else if (arg === '--affected') {
      options.affected = true
    } else if (arg === '--base') {
      options.base = argv[++i] ?? ''
    } else if (arg.startsWith('--base=')) {
      options.base = arg.slice('--base='.length)
    } else if (arg === '--head') {
      options.head = argv[++i] ?? ''
    } else if (arg.startsWith('--head=')) {
      options.head = arg.slice('--head='.length)
    } else if (arg === '--filter') {
      const value = argv[++i] ?? ''
      options.filters.push(...value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
    } else if (arg.startsWith('--filter=')) {
      options.filters.push(...arg.slice('--filter='.length).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
    } else if (arg === '--cache') {
      options.cache = true
    } else if (arg === '--no-cache') {
      options.cache = false
    } else {
      throw new Error(`run-ci-checks: unknown argument ${JSON.stringify(arg)}`)
    }
  }
  if (!ALLOWED_SUITES.has(options.suite)) {
    throw new Error(`run-ci-checks: --suite must be one of ${[...ALLOWED_SUITES].join(', ')}`)
  }
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error(`run-ci-checks: invalid --concurrency ${String(options.concurrency)}`)
  }
  if (!Number.isSafeInteger(options.browserConcurrency) || options.browserConcurrency < 1) {
    throw new Error(`run-ci-checks: invalid --browser-concurrency ${String(options.browserConcurrency)}`)
  }
  if (!Number.isSafeInteger(options.taskTimeoutMs) || options.taskTimeoutMs < 0) {
    throw new Error(`run-ci-checks: invalid --task-timeout-ms ${String(options.taskTimeoutMs)}`)
  }
  return options
}

async function ensureBuild(taskOptions) {
  const buildOutcome = await runPool('build-pro', [nodeTask('build:pro', 'scripts/build-pro.mjs')], 1, {
    timeoutMs: taskOptions.timeoutMs,
  })
  return buildOutcome.failed.length === 0
}

async function ensureConsoleBuild(taskOptions) {
  const buildOutcome = await runPool('build-console', [nodeTask('build:console', 'scripts/build-console.mjs')], 1, {
    timeoutMs: taskOptions.timeoutMs,
  })
  return buildOutcome.failed.length === 0
}

// electron/index.js downloads its binary lazily on first require; parallel Electron checks would race on the same file (ETXTBSY).
async function ensureElectronBinary(taskOptions) {
  const task = {
    name: 'prepare:electron-binary',
    relScript: null,
    command: process.execPath,
    args: ['-e', "require('electron')"],
    env: {},
  }
  const outcome = await runPool('prepare', [task], 1, { timeoutMs: taskOptions.timeoutMs })
  return outcome.failed.length === 0
}

async function main() {
  const {
    suite,
    concurrency,
    browserConcurrency,
    pgBaseUrl,
    explicitPgBaseUrl,
    taskTimeoutMs,
    skipPgCreate,
    dropPgAfter,
    affected,
    base,
    head,
    filters,
    cache: enableCache,
  } = parseCliArgs(process.argv.slice(2))

  let affectedPlan = null
  if (affected) {
    const changedFiles = readLocalChangedFiles({ base, head })
    if (changedFiles === null) {
      console.log('[run-ci-checks] --affected: git diff unavailable; falling back to full suite')
    } else {
      affectedPlan = selectAffectedTasks(changedFiles, suite)
      console.log(
        `[run-ci-checks] --affected: ${changedFiles.length} changed file(s) -> mode=${affectedPlan.full ? 'full' : affectedPlan.docsOnly ? 'docs-only' : 'targeted'}`,
      )
    }
  }

  const cache = createTaskCache(enableCache)
  const taskOptions = { timeoutMs: taskTimeoutMs, browserConcurrency, cache }
  const totalFailed = []

  const needProBuildForRun = affectedPlan === null || affectedPlan.full || affectedPlan.needsProBuild || !hasBuildArtifacts()
  const needConsoleBuildForRun = affectedPlan === null || affectedPlan.full || affectedPlan.needsConsoleBuild || !hasConsoleBuildArtifacts()

  let proBuilt = false

  if (suite === 'static' || suite === 'all') {
    let staticTasks = STATIC_TASKS
    if (affectedPlan && !affectedPlan.full && affectedPlan.staticTaskNames) {
      staticTasks = staticTasks.filter((t) => affectedPlan.staticTaskNames.has(t.name))
    }
    staticTasks = orderTasksByWeight(applyTaskFilter(staticTasks, filters))
    if (staticTasks.length > 0 && needProBuildForRun) {
      const built = await ensureBuild(taskOptions)
      if (!built) {
        process.exitCode = 1
        return
      }
      proBuilt = true
    }
    const staticOutcome = await runPool('static', staticTasks, concurrency, taskOptions)
    totalFailed.push(...staticOutcome.failed)
    if (staticOutcome.failed.length > 0 && suite === 'all') {
      process.exitCode = 1
      return
    }
  }

  if (suite === 'client' || suite === 'server' || suite === 'all') {
    let targetTasks = suite === 'client'
      ? CLIENT_TASKS
      : suite === 'server'
        ? SERVER_TASKS
        : dedupeTasks([...CLIENT_TASKS, ...SERVER_TASKS])
    if (affectedPlan && !affectedPlan.full && affectedPlan.contractTaskNames) {
      targetTasks = targetTasks.filter((t) => affectedPlan.contractTaskNames.has(t.name))
    }
    targetTasks = orderTasksByWeight(applyTaskFilter(targetTasks, filters))

    if (targetTasks.length > 0) {
      const needsElectronPrepare = targetTasks.some((t) => HEAVY_BROWSER_TASKS.has(t.name))
      if (needsElectronPrepare && !(await ensureElectronBinary(taskOptions))) {
        process.exitCode = 1
        return
      }
      if (!proBuilt && (suite === 'client' || suite === 'all' || (suite === 'server' && !hasBuildArtifacts())) && needProBuildForRun) {
        const built = await ensureBuild(taskOptions)
        if (!built) {
          process.exitCode = 1
          return
        }
        proBuilt = true
      }
      if ((suite === 'server' || suite === 'all') && needConsoleBuildForRun) {
        const needsConsoleForTargets = targetTasks.some((t) => CONSOLE_E2E_TASKS.has(t.name) || t.name === 'check:console-logic' || t.name === 'check:console-select' || t.name === 'check:server')
        if (needsConsoleForTargets && !(await ensureConsoleBuild(taskOptions))) {
          process.exitCode = 1
          return
        }
      }
      const label = suite === 'all' ? 'contracts' : suite
      const outcome = await runPool(label, targetTasks, concurrency, taskOptions)
      totalFailed.push(...outcome.failed)
    } else if (affectedPlan) {
      console.log(`[run-ci-checks] ${suite === 'all' ? 'contracts' : suite}: 0 affected task(s)`)
    }
  } else if (suite === 'postgres') {
    let pgSpecs = POSTGRES_TASK_SPECS
    if (affectedPlan && !affectedPlan.full && affectedPlan.postgresTaskNames) {
      pgSpecs = pgSpecs.filter((s) => affectedPlan.postgresTaskNames.has(s.name))
    }
    if (filters.length > 0) {
      pgSpecs = pgSpecs.filter((s) => filters.some((f) => s.name.toLowerCase().includes(f)))
    }
    if (pgSpecs.length === 0) {
      console.log('[run-ci-checks] postgres: 0 matching task(s)')
      return
    }
    if (!hasBuildArtifacts()) {
      const built = await ensureBuild(taskOptions)
      if (!built) {
        process.exitCode = 1
        return
      }
    }
    if (needConsoleBuildForRun && !(await ensureConsoleBuild(taskOptions))) {
      process.exitCode = 1
      return
    }
    const dbs = [...new Set(pgSpecs.flatMap((s) => s.databases))]
    let effectivePgBaseUrl = pgBaseUrl
    if (!skipPgCreate) {
      console.log(`[run-ci-checks] postgres: preparing ${dbs.length} isolated database(s)...`)
      effectivePgBaseUrl = await ensurePostgresDatabases(pgBaseUrl, dbs, {
        allowLocalRoleFallback: !explicitPgBaseUrl,
      })
    }
    try {
      const allPgTasks = buildPostgresTasks(effectivePgBaseUrl)
      const selectedSet = new Set(pgSpecs.map((s) => s.name))
      const orderedPgTasks = orderTasksByWeight(allPgTasks.filter((t) => selectedSet.has(t.name)))
      const outcome = await runPool('postgres', orderedPgTasks, concurrency, taskOptions)
      totalFailed.push(...outcome.failed)
    } finally {
      if (dropPgAfter) {
        await dropPostgresDatabases(effectivePgBaseUrl, dbs)
      }
    }
  }

  if (totalFailed.length > 0) {
    console.error(`[run-ci-checks] failed tasks: ${totalFailed.map((item) => item.name).join(', ')}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await main()
}
