import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SERVER_ONLY_CHECK_SCRIPTS } from './run-ci-checks.mjs'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const ZERO_SHA = '0000000000000000000000000000000000000000'

const DOCS_FILES = new Set([
  'AGENTS.md',
  'README.md',
  'README_EN.md',
  'CHANGELOG.md',
  'apps/console/CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'LICENSE.zh.md',
])

export const SERVER_CONSOLE_ONLY_FILES = new Set([
  '.dockerignore',
  '.github/workflows/release-console.yml',
  'tsconfig.console.json',
  'scripts/build-console.mjs',
  'scripts/write-console-release-notes.mjs',
  'scripts/sync-preset-skills.mjs',
  'scripts/smoke-server-docker.mjs',
  'scripts/ci-smoke-server-docker.sh',
  'scripts/lib/console-e2e-harness.mjs',
  ...SERVER_ONLY_CHECK_SCRIPTS,
])

const DESKTOP_PACKAGE_FILES = new Set([
  'NOTICE',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'src/pro/pro-overlay.patch.yml',
  'src/pro/preload-addon.ts',
  'src/pro/shell-preload.ts',
  'scripts/upstream-apply.mjs',
  'scripts/upstream-check.mjs',
  'scripts/setup-linux-ci.sh',
  'scripts/build-pro.mjs',
  'scripts/build-workbench-plugin.mjs',
  'scripts/build-knowledge-plugin.mjs',
  'scripts/build-enterprise-host-plugin.mjs',
  'scripts/prepare-upstream-host.mjs',
  'scripts/lib/verify-sandboxed-preload.mjs',
])

const DESKTOP_PACKAGE_SHARED_PLATFORM_FILES = new Set([
  'upstream/deepseek-harness',
  '.gitmodules',
  '.github/workflows/ci.yml',
  'upstream-patches/04-packaging-pro-overlay.patch',
  'scripts/package-desktop.mjs',
  'scripts/pro-builder-overlay.mjs',
  'scripts/extend-primary-runtime.mjs',
  'scripts/stage-bundled-market.mjs',
  'scripts/smoke-upstream-desktop.mjs',
  'resources/iconTrayWhite.png',
  'resources/iconTrayWhite@2x.png',
])

const DESKTOP_PACKAGE_MACOS_FILES = new Set([
  'scripts/sign-mac.mjs',
  'scripts/check-mac-signature.mjs',
  'scripts/create-mac-signing-cert.mjs',
  'scripts/mac-signing-cert.sha1',
  'scripts/stage-macos-cua-helper.mjs',
  'resources/icon-mac.png',
  'resources/iconMenuTemplate.png',
  'resources/iconMenuTemplate@2x.png',
])

const DESKTOP_PACKAGE_WINDOWS_FILES = new Set([
  'scripts/prepare-pro-windows-installer.ps1',
  'upstream-patches/05-windows-installer-polish.patch',
  'resources/icon-win.png',
])

export const CROSS_BOUNDARY_SERVER_FILES = new Set([
  'apps/server/src/knowledge-store.ts',
  'apps/server/src/pages.ts',
])

const SERVER_DOCKER_TRIGGER_PREFIXES = [
  'apps/server/',
  'apps/console/',
  'packages/protocol/',
  'packages/security-policy/',
  'packages/orchestrator/',
  'packages/browser-pool/',
  'packages/im-adapters/',
  'packages/im-gateway/',
]

const SERVER_DOCKER_TRIGGER_FILES = new Set([
  '.dockerignore',
  '.github/workflows/ci.yml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'scripts/build-console.mjs',
  'scripts/smoke-server-docker.mjs',
  'scripts/ci-smoke-server-docker.sh',
  'deploy/Dockerfile.im-gateway',
  'deploy/Dockerfile.im-gateway.dockerignore',
])

const EXECUTION_DOCKER_TRIGGER_PREFIXES = [
  'packages/runner/',
  'packages/enterprise-host-plugin/',
  'packages/runtime-reconciler/',
  'packages/orchestrator/',
  'packages/browser-pool/',
  'packages/im-adapters/',
  'packages/im-gateway/',
  'runtime-packs/agent/',
  'upstream-patches/',
]

const EXECUTION_DOCKER_TRIGGER_FILES = new Set([
  'deploy/Dockerfile.runner',
  'deploy/Dockerfile.runner.dockerignore',
  'deploy/Dockerfile.web',
  'deploy/Dockerfile.web.dockerignore',
  'deploy/Dockerfile.virtual-desktop',
  'deploy/Dockerfile.virtual-desktop.dockerignore',
  'deploy/Dockerfile.browser-pool',
  'deploy/Dockerfile.browser-pool.dockerignore',
  'deploy/Dockerfile.im-gateway',
  'deploy/Dockerfile.im-gateway.dockerignore',
  'deploy/Dockerfile.orchestrator',
  'scripts/upstream-apply.mjs',
  'scripts/prune-upstream-container-tree.mjs',
  'scripts/smoke-execution-docker.mjs',
  'upstream/deepseek-harness',
])

function normalizePath(filePath) {
  return filePath.replace(/\\/gu, '/').replace(/^\.\//u, '').trim()
}

function isDocsFile(p) {
  return p.startsWith('docs/') || DOCS_FILES.has(p)
}

function isServerOrConsoleOnlyFile(p) {
  if (
    CROSS_BOUNDARY_SERVER_FILES.has(p) ||
    p.startsWith('apps/server/src/knowledge/') ||
    p.startsWith('apps/server/src/routes/knowledge')
  ) {
    return false
  }
  const checksMatch = /^scripts\/checks\/([a-z0-9-]+)\//u.exec(p)
  if (checksMatch) {
    return SERVER_CONSOLE_ONLY_FILES.has(`scripts/check-${checksMatch[1]}.mjs`)
  }
  return (
    p.startsWith('apps/server/') ||
    p.startsWith('apps/console/') ||
    p.startsWith('deploy/') ||
    p.startsWith('data/') ||
    SERVER_CONSOLE_ONLY_FILES.has(p)
  )
}

function isUpstreamLintTrigger(p) {
  return (
    p === 'upstream/deepseek-harness' ||
    p === '.gitmodules' ||
    p.startsWith('upstream-patches/') ||
    p === 'scripts/lint-upstream-patched.mjs'
  )
}

function isDesktopPackageMacosTrigger(p) {
  return (
    p.startsWith('runtime-packs/') ||
    DESKTOP_PACKAGE_SHARED_PLATFORM_FILES.has(p) ||
    DESKTOP_PACKAGE_MACOS_FILES.has(p)
  )
}

function isDesktopPackageWindowsTrigger(p) {
  return (
    p.startsWith('runtime-packs/') ||
    /^resources\/iconTray(?:Dark)?-\d+\.png$/u.test(p) ||
    DESKTOP_PACKAGE_SHARED_PLATFORM_FILES.has(p) ||
    DESKTOP_PACKAGE_WINDOWS_FILES.has(p)
  )
}

function isDesktopPackageTrigger(p) {
  return (
    p.startsWith('upstream-patches/') ||
    p.startsWith('runtime-packs/') ||
    p.startsWith('resources/') ||
    DESKTOP_PACKAGE_FILES.has(p) ||
    isDesktopPackageMacosTrigger(p) ||
    isDesktopPackageWindowsTrigger(p)
  )
}

function isServerDockerTrigger(p) {
  return (
    SERVER_DOCKER_TRIGGER_FILES.has(p) ||
    SERVER_DOCKER_TRIGGER_PREFIXES.some((prefix) => p.startsWith(prefix))
  )
}

function isExecutionDockerTrigger(p) {
  return (
    EXECUTION_DOCKER_TRIGGER_FILES.has(p) ||
    EXECUTION_DOCKER_TRIGGER_PREFIXES.some((prefix) => p.startsWith(prefix))
  )
}

export function classifyChangedFiles(files, { forceFull = false } = {}) {
  const normalized = files.map(normalizePath).filter(Boolean)
  if (forceFull || normalized.length === 0) {
    return {
      docs_only: false,
      run_server: true,
      run_server_docker: true,
      run_execution_docker: true,
      run_client_contracts: true,
      run_upstream_lint: true,
      run_desktop_package: true,
      run_desktop_package_macos: true,
      run_desktop_package_windows: true,
      changed_count: normalized.length,
    }
  }

  const nonDocFiles = normalized.filter((p) => !isDocsFile(p))
  const docsOnly = nonDocFiles.length === 0
  const serverOnly = !docsOnly && nonDocFiles.every(isServerOrConsoleOnlyFile)

  return {
    docs_only: docsOnly,
    run_server: !docsOnly,
    run_server_docker: !docsOnly && nonDocFiles.some(isServerDockerTrigger),
    run_execution_docker: !docsOnly && nonDocFiles.some(isExecutionDockerTrigger),
    run_client_contracts: !docsOnly && !serverOnly,
    run_upstream_lint: !docsOnly && nonDocFiles.some(isUpstreamLintTrigger),
    run_desktop_package: !docsOnly && nonDocFiles.some(isDesktopPackageTrigger),
    run_desktop_package_macos: !docsOnly && nonDocFiles.some(isDesktopPackageMacosTrigger),
    run_desktop_package_windows: !docsOnly && nonDocFiles.some(isDesktopPackageWindowsTrigger),
    changed_count: normalized.length,
  }
}

function runGit(args) {
  return spawnSync('git', args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function verifyCommit(ref) {
  if (!ref || ref === ZERO_SHA) return false
  return runGit(['rev-parse', '--verify', `${ref}^{commit}`]).status === 0
}

export function readChangedFiles({ base, head, event }) {
  if (event === 'workflow_dispatch') return { files: [], forceFull: true }
  if (event === 'push' && base === ZERO_SHA) return { files: [], forceFull: true }
  const resolvedHead = head || 'HEAD'
  const hasExplicitBase = Boolean(base && base !== ZERO_SHA)
  if (hasExplicitBase) {
    if (!verifyCommit(base) || !verifyCommit(resolvedHead)) {
      return { files: [], forceFull: true }
    }
    const diff = runGit(['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', base, resolvedHead])
    if (diff.status === 0) {
      return {
        files: diff.stdout.split(/\r?\n/u).filter(Boolean),
        forceFull: false,
      }
    }
    return { files: [], forceFull: true }
  }
  if (verifyCommit(resolvedHead)) {
    const tree = runGit(['-c', 'core.quotepath=false', 'diff-tree', '--no-renames', '--no-commit-id', '--name-only', '-r', resolvedHead])
    if (tree.status === 0 && tree.stdout.trim()) {
      return {
        files: tree.stdout.split(/\r?\n/u).filter(Boolean),
        forceFull: false,
      }
    }
  }
  return { files: [], forceFull: true }
}

function parseCliArgs(argv) {
  const options = {
    base: '',
    head: 'HEAD',
    event: process.env.GITHUB_EVENT_NAME || 'push',
    forceFull: undefined,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--base') {
      options.base = argv[++i] ?? ''
    } else if (arg.startsWith('--base=')) {
      options.base = arg.slice('--base='.length)
    } else if (arg === '--head') {
      options.head = argv[++i] ?? 'HEAD'
    } else if (arg.startsWith('--head=')) {
      options.head = arg.slice('--head='.length)
    } else if (arg === '--event') {
      options.event = argv[++i] ?? options.event
    } else if (arg.startsWith('--event=')) {
      options.event = arg.slice('--event='.length)
    } else if (arg === '--force-full') {
      options.forceFull = true
    } else if (arg.startsWith('--force-full=')) {
      options.forceFull = arg.slice('--force-full='.length) === 'true'
    } else {
      throw new Error(`detect-ci-scope: unknown argument ${JSON.stringify(arg)}`)
    }
  }
  return options
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const options = parseCliArgs(process.argv.slice(2))
  const resolved = options.forceFull === true
    ? { files: [], forceFull: true }
    : readChangedFiles(options)
  const scope = classifyChangedFiles(resolved.files, {
    forceFull: options.forceFull === true || resolved.forceFull,
  })
  if (process.env.GITHUB_OUTPUT) {
    const lines = [
      `docs_only=${scope.docs_only}`,
      `run_server=${scope.run_server}`,
      `run_server_docker=${scope.run_server_docker}`,
      `run_execution_docker=${scope.run_execution_docker}`,
      `run_client_contracts=${scope.run_client_contracts}`,
      `run_upstream_lint=${scope.run_upstream_lint}`,
      `run_desktop_package=${scope.run_desktop_package}`,
      `run_desktop_package_macos=${scope.run_desktop_package_macos}`,
      `run_desktop_package_windows=${scope.run_desktop_package_windows}`,
    ]
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`, 'utf8')
  }
  console.log(JSON.stringify({ ...scope, force_full: options.forceFull === true || resolved.forceFull }))
}
