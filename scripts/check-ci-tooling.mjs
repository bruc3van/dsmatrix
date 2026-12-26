import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArchitectureCliArgs } from './check-architecture-boundaries.mjs'
import { classifyChangedFiles, readChangedFiles, SERVER_CONSOLE_ONLY_FILES } from './detect-ci-scope.mjs'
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
  parseCliArgs as parseRunCiArgs,
  parsePgConnectionTemplate,
  POSTGRES_TASK_SPECS,
  runTask,
  SERVER_ONLY_CHECK_SCRIPTS,
  SERVER_TASKS,
  STANDALONE_CHECK_SCRIPTS,
} from './run-ci-checks.mjs'
import { parseDockerSmokeArgs, parseDockerMappedPort } from './smoke-server-docker.mjs'
import { assertMachOArch, readAsarHeader, readAsarText, resolveSmokeTarget, resolveSmokeTargetArch } from './smoke-upstream-desktop.mjs'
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
}

// 2. Verify runTask orthogonal timeout reporting preserves buffered output and terminates cleanly.
{
  const timedOutResult = await runTask(
    {
      name: 'synthetic-timeout-probe',
      command: process.execPath,
      args: ['-e', "console.log('before-hang'); setInterval(() => {}, 1000)"],
      env: {},
    },
    { timeoutMs: 120 },
  )
  assert.equal(timedOutResult.ok, false)
  assert.equal(timedOutResult.timedOut, true)
  assert.match(timedOutResult.stdout, /before-hang/u)
}

// 3. Verify detect-ci-scope classification rules (including run_server_docker).
assert.deepEqual(
  classifyChangedFiles(['docs/roadmap.md', 'AGENTS.md', 'README.md']),
  {
    docs_only: true,
    run_server: false,
    run_server_docker: false,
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
    run_client_contracts: false,
    run_upstream_lint: false,
    run_desktop_package: false,
    changed_count: 2,
  },
)

assert.deepEqual(
  classifyChangedFiles(['scripts/check-gateway-dlp.mjs', 'scripts/check-console-security.mjs', 'scripts/check-console-routes.mjs']),
  {
    docs_only: false,
    run_server: true,
    run_server_docker: false,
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
    run_client_contracts: true,
    run_upstream_lint: true,
    run_desktop_package: true,
    changed_count: 1,
  },
)

for (const pkgScript of [
  'scripts/build-workbench-plugin.mjs',
  'scripts/build-knowledge-plugin.mjs',
  'scripts/lib/verify-sandboxed-preload.mjs',
  'scripts/prepare-upstream-host.mjs',
]) {
  assert.equal(classifyChangedFiles([pkgScript]).run_desktop_package, true, `${pkgScript} must trigger desktop packaging`)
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
} finally {
  rmSync(work, { recursive: true, force: true })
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

console.log('✓ check-ci-tooling passed')
