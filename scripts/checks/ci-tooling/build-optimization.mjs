import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { classifyChangedFiles } from '../../detect-ci-scope.mjs'
import { buildOfficeNodeInstallArgs } from '../../extend-primary-runtime.mjs'
import {
  computeUpstreamHostStamp,
  IGNORED_HOST_CACHE_PATCHES,
  resolveUpstreamHostCompiler,
  stampsEqual,
  UPSTREAM_HOST_CACHE_SCHEMA,
} from '../../prepare-upstream-host.mjs'
import { applyProBuilderOverlay, resolveDmgFormat } from '../../pro-builder-overlay.mjs'
import { parsePruneArgs, pruneUpstreamContainerTree } from '../../prune-upstream-container-tree.mjs'
import { applyUpstreamPatches, parseUpstreamApplyArgs } from '../../upstream-apply.mjs'

function extractDockerfileStage(dockerfileText, stageName) {
  const normalized = dockerfileText.replace(/\r\n/gu, '\n')
  const lines = normalized.split('\n')
  const headerRe = new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${stageName}\\s*$`, 'u')
  const start = lines.findIndex((line) => headerRe.test(line))
  assert.ok(start >= 0, `missing stage AS ${stageName}`)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^FROM\s+/u.test(lines[i])) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n').trim()
}

function extractFinalDockerfileStage(dockerfileText) {
  const normalized = dockerfileText.replace(/\r\n/gu, '\n')
  const lines = normalized.split('\n')
  let start = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^FROM\s+/u.test(lines[i])) {
      start = i
      break
    }
  }
  assert.ok(start >= 0, 'dockerfile must contain at least one FROM stage')
  return lines.slice(start).join('\n').trim()
}

function extractHashFilesArgs(cacheKeyLine) {
  const match = /hashFiles\(([^)]+)\)/u.exec(cacheKeyLine)
  assert.ok(match, `upstream-host cache key must call hashFiles(...): ${cacheKeyLine}`)
  return [...match[1].matchAll(/'([^']+)'/gu)].map((item) => item[1])
}

export function runBuildOptimizationChecks(rootDir) {
  // B1: extend-primary-runtime reuses desktop package cache pnpm-store when configured.
  {
    const noCacheArgs = buildOfficeNodeInstallArgs({
      pnpm: '/runtime/pnpm.mjs',
      userConfig: '/tmp/stage/npmrc',
      env: {},
    })
    assert.equal(noCacheArgs.some((arg) => arg.startsWith('--config.store-dir=')), false)
    assert.equal(noCacheArgs.includes('--config.package-import-method=copy'), false)

    const blankCacheArgs = buildOfficeNodeInstallArgs({
      pnpm: '/runtime/pnpm.mjs',
      userConfig: '/tmp/stage/npmrc',
      env: { DSH_DESKTOP_PACKAGE_CACHE_DIR: '   ' },
    })
    assert.equal(blankCacheArgs.some((arg) => arg.startsWith('--config.store-dir=')), false)

    const cacheDir = join(tmpdir(), 'dsmatrix-cache-fixture')
    const cachedArgs = buildOfficeNodeInstallArgs({
      pnpm: '/runtime/pnpm.mjs',
      userConfig: '/tmp/stage/npmrc',
      env: { DSH_DESKTOP_PACKAGE_CACHE_DIR: cacheDir },
    })
    assert.ok(cachedArgs.includes(`--config.store-dir=${join(cacheDir, 'pnpm-store')}`))
    assert.ok(cachedArgs.includes('--config.package-import-method=copy'))

    const relativeCacheArgs = buildOfficeNodeInstallArgs({
      pnpm: '/runtime/pnpm.mjs',
      userConfig: '/tmp/stage/npmrc',
      env: { DSH_DESKTOP_PACKAGE_CACHE_DIR: '.cache/desktop' },
    })
    assert.ok(relativeCacheArgs.includes(`--config.store-dir=${resolve('.cache/desktop', 'pnpm-store')}`))
    assert.ok(relativeCacheArgs.includes('--config.package-import-method=copy'))
  }

  // B2: pre-release macOS DMG defaults to UDZO, stable locks to ULMO, explicit override is fail-closed.
  {
    assert.equal(resolveDmgFormat('2.3.0-rc.13', {}), 'UDZO')
    assert.equal(resolveDmgFormat('2.3.0-rc.1+build-1', {}), 'UDZO')
    assert.equal(resolveDmgFormat('2.3.0', {}), 'ULMO')
    assert.equal(resolveDmgFormat('2.3.0+build-1', {}), 'ULMO')
    assert.equal(resolveDmgFormat('2.3.0-rc.13', { DSH_DMG_FORMAT: 'ULMO' }), 'ULMO')
    assert.equal(resolveDmgFormat('2.3.0', { DSH_DMG_FORMAT: 'UDZO' }), 'UDZO')
    assert.throws(() => resolveDmgFormat('2.3.0', { DSH_DMG_FORMAT: 'ulmo' }), /invalid DSH_DMG_FORMAT/u)
    assert.throws(() => resolveDmgFormat('2.3.0', { DSH_DMG_FORMAT: 'UDRW' }), /invalid DSH_DMG_FORMAT/u)

    const prereleaseOverlay = applyProBuilderOverlay(
      { files: [], extraResources: [], dmg: { sign: false, writeUpdateInfo: false } },
      { DSH_PRO_APP_VERSION: '2.3.0-rc.13' },
      { requireArtifacts: false },
    )
    assert.deepEqual(prereleaseOverlay.dmg, { sign: false, writeUpdateInfo: false, format: 'UDZO' })

    const stableOverlay = applyProBuilderOverlay(
      { files: [], extraResources: [], dmg: { sign: true } },
      { DSH_PRO_APP_VERSION: '2.3.0' },
      { requireArtifacts: false },
    )
    assert.deepEqual(stableOverlay.dmg, { sign: true, format: 'ULMO' })

    const overrideOverlay = applyProBuilderOverlay(
      { files: [], extraResources: [], dmg: { sign: false } },
      { DSH_PRO_APP_VERSION: '2.3.0-rc.13', DSH_DMG_FORMAT: 'ULMO' },
      { requireArtifacts: false },
    )
    assert.deepEqual(overrideOverlay.dmg, { sign: false, format: 'ULMO' })

    const releaseYml = readFileSync(join(rootDir, '.github', 'workflows', 'release.yml'), 'utf8')
    assert.match(releaseYml, /^\s+dmg_format:\s*$/mu, 'release.yml must expose dmg_format workflow_dispatch input')
    assert.ok(
      releaseYml.includes('DSH_DMG_FORMAT: ${{ needs.validate.outputs.dmg_format }}'),
      'release.yml must forward validate.outputs.dmg_format to DSH_DMG_FORMAT during packaging',
    )
  }

  // B3: upstream-host-cache stamp and all 5 workflow cache keys stay aligned on schema, compiler, and ignored patches.
  {
    assert.equal(resolveUpstreamHostCompiler({}), 'typescript6')
    assert.equal(resolveUpstreamHostCompiler({ DSH_TYPESCRIPT_COMPILER: '  ' }), 'typescript6')
    assert.equal(resolveUpstreamHostCompiler({ DSH_TYPESCRIPT_COMPILER: 'typescript7' }), 'typescript7')

    const manifest = JSON.parse(
      readFileSync(join(rootDir, 'upstream-patches', 'patch-manifest.json'), 'utf8'),
    )
    const declaredPatchFiles = new Set(manifest.patches.map((entry) => entry.file))
    for (const ignored of IGNORED_HOST_CACHE_PATCHES) {
      assert.ok(
        declaredPatchFiles.has(ignored),
        `IGNORED_HOST_CACHE_PATCHES entry must exist in patch-manifest.json: ${ignored}`,
      )
    }

    const tempPatchesDir = mkdtempSync(join(tmpdir(), 'dsmatrix-host-stamp-'))
    try {
      writeFileSync(join(tempPatchesDir, '01-desktop-host-pro-hooks.patch'), 'patch-01-v1\n', 'utf8')
      writeFileSync(join(tempPatchesDir, '04-packaging-pro-overlay.patch'), 'patch-04-v1\n', 'utf8')
      writeFileSync(join(tempPatchesDir, '05-windows-installer-polish.patch'), 'patch-05-v1\n', 'utf8')
      writeFileSync(join(tempPatchesDir, 'desktop-ipc-contract.json'), '{"tag":"dsh-v0.4.0-rc.2"}\n', 'utf8')

      const baseStamp = computeUpstreamHostStamp({
        submoduleCommit: 'deadbeef',
        patchesDir: tempPatchesDir,
        env: {},
      })
      assert.equal(baseStamp.schema, UPSTREAM_HOST_CACHE_SCHEMA)
      assert.equal(baseStamp.compiler, 'typescript6')

      writeFileSync(join(tempPatchesDir, '04-packaging-pro-overlay.patch'), 'patch-04-v2\n', 'utf8')
      writeFileSync(join(tempPatchesDir, '05-windows-installer-polish.patch'), 'patch-05-v2\n', 'utf8')
      const afterIgnoredEdit = computeUpstreamHostStamp({
        submoduleCommit: 'deadbeef',
        patchesDir: tempPatchesDir,
        env: { DSH_TYPESCRIPT_COMPILER: 'typescript6' },
      })
      assert.equal(afterIgnoredEdit.patchesSha256, baseStamp.patchesSha256)
      assert.equal(stampsEqual(baseStamp, afterIgnoredEdit), true)

      const ts7Stamp = computeUpstreamHostStamp({
        submoduleCommit: 'deadbeef',
        patchesDir: tempPatchesDir,
        env: { DSH_TYPESCRIPT_COMPILER: 'typescript7' },
      })
      assert.equal(ts7Stamp.compiler, 'typescript7')
      assert.equal(stampsEqual(baseStamp, ts7Stamp), false)

      writeFileSync(join(tempPatchesDir, '01-desktop-host-pro-hooks.patch'), 'patch-01-v2\n', 'utf8')
      const afterHostPatchEdit = computeUpstreamHostStamp({
        submoduleCommit: 'deadbeef',
        patchesDir: tempPatchesDir,
        env: {},
      })
      assert.notEqual(afterHostPatchEdit.patchesSha256, baseStamp.patchesSha256)
      assert.equal(stampsEqual(baseStamp, afterHostPatchEdit), false)

      writeFileSync(join(tempPatchesDir, '01-desktop-host-pro-hooks.patch'), 'patch-01-v1\n', 'utf8')
      writeFileSync(join(tempPatchesDir, 'desktop-ipc-contract.json'), '{"tag":"dsh-v0.4.0-rc.3"}\n', 'utf8')
      const afterContractEdit = computeUpstreamHostStamp({
        submoduleCommit: 'deadbeef',
        patchesDir: tempPatchesDir,
        env: {},
      })
      assert.notEqual(afterContractEdit.patchesSha256, baseStamp.patchesSha256)
    } finally {
      rmSync(tempPatchesDir, { recursive: true, force: true })
    }

    const expectedPrefix = `dsmatrix-upstream-host-v${String(UPSTREAM_HOST_CACHE_SCHEMA)}-`
    const expectedExclusions = [...IGNORED_HOST_CACHE_PATCHES]
      .map((file) => `!upstream-patches/${file}`)
      .sort()
    const expectedInclusions = ['scripts/prepare-upstream-host.mjs', 'upstream-patches/**']
    const workflowExpectations = new Map([
      ['ci.yml', 3],
      ['release.yml', 1],
      ['release-console.yml', 1],
    ])
    const workflowDir = join(rootDir, '.github', 'workflows')
    const workflowFiles = readdirSync(workflowDir)
      .filter((name) => /\.(?:ya?ml)$/u.test(name))
      .sort()
    for (const fileName of workflowFiles) {
      const relPath = `.github/workflows/${fileName}`
      const text = readFileSync(join(workflowDir, fileName), 'utf8')
      const keyLines = text
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('key:') && line.includes('dsmatrix-upstream-host'))
      const expectedCount = workflowExpectations.get(fileName) ?? 0
      assert.equal(
        keyLines.length,
        expectedCount,
        `${relPath} must define exactly ${String(expectedCount)} dsmatrix-upstream-host cache key(s), got ${String(keyLines.length)}`,
      )
      if (expectedCount > 0) {
        assert.match(
          text,
          /^\s*DSH_TYPESCRIPT_COMPILER:\s*\S+/mu,
          `${relPath} must define a non-empty DSH_TYPESCRIPT_COMPILER env var for upstream-host cache keys`,
        )
      }
      for (const line of keyLines) {
        assert.ok(
          line.includes(expectedPrefix),
          `${relPath} cache key must use ${expectedPrefix}: ${line}`,
        )
        assert.ok(
          line.includes('${{ runner.arch }}'),
          `${relPath} cache key must include \${{ runner.arch }}: ${line}`,
        )
        assert.ok(
          line.includes('${{ env.DSH_TYPESCRIPT_COMPILER }}'),
          `${relPath} cache key must include \${{ env.DSH_TYPESCRIPT_COMPILER }}: ${line}`,
        )
        const hashArgs = extractHashFilesArgs(line)
        const actualInclusions = hashArgs.filter((arg) => !arg.startsWith('!')).sort()
        assert.deepEqual(
          actualInclusions,
          expectedInclusions,
          `${relPath} hashFiles inclusions must match expected set`,
        )
        const actualExclusions = hashArgs.filter((arg) => arg.startsWith('!')).sort()
        assert.deepEqual(
          actualExclusions,
          expectedExclusions,
          `${relPath} hashFiles exclusions must match IGNORED_HOST_CACHE_PATCHES`,
        )
        const patchesGlobIndex = hashArgs.indexOf('upstream-patches/**')
        for (const excl of actualExclusions) {
          assert.ok(
            patchesGlobIndex < hashArgs.indexOf(excl),
            `${relPath} hashFiles must place 'upstream-patches/**' before exclusion '${excl}'`,
          )
        }
      }
    }
  }

  // A1: --no-git patch application, .dockerignore rules, and CI scope trigger.
  {
    assert.deepEqual(parseUpstreamApplyArgs([]), { verifyCommit: true, noGit: false, only: undefined })
    assert.deepEqual(
      parseUpstreamApplyArgs(['--no-git', '--only=01,02,06']),
      { verifyCommit: true, noGit: true, only: ['01', '02', '06'] },
    )
    assert.deepEqual(
      parseUpstreamApplyArgs(['--no-git', '--only', '01,02', '--allow-any-commit']),
      { verifyCommit: false, noGit: true, only: ['01', '02'] },
    )
    assert.deepEqual(
      parseUpstreamApplyArgs(['--no-git', '--only=01', '--only=02']),
      { verifyCommit: true, noGit: true, only: ['01', '02'] },
    )
    assert.throws(() => parseUpstreamApplyArgs(['--unknown']), /unsupported argument/u)
    assert.throws(() => parseUpstreamApplyArgs(['--only=']), /requires a comma-separated/u)
    assert.throws(() => parseUpstreamApplyArgs(['--only=01,,02']), /empty prefix/u)

    const sandbox = mkdtempSync(join(tmpdir(), 'dsmatrix-no-git-apply-'))
    try {
      const upstreamDir = join(sandbox, 'upstream')
      const patchesDir = join(sandbox, 'patches')
      mkdirSync(upstreamDir, { recursive: true })
      mkdirSync(patchesDir, { recursive: true })
      writeFileSync(join(upstreamDir, 'package.json'), JSON.stringify({ version: '0.4.0-rc.2' }) + '\n', 'utf8')
      writeFileSync(join(upstreamDir, 'a.txt'), 'before-a\n', 'utf8')
      writeFileSync(join(upstreamDir, 'b.txt'), 'before-b\n', 'utf8')
      writeFileSync(join(patchesDir, 'desktop-ipc-contract.json'), JSON.stringify({ tag: 'dsh-v0.4.0-rc.2' }) + '\n', 'utf8')
      writeFileSync(
        join(patchesDir, '01-first.patch'),
        'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before-a\n+after-a\n',
        'utf8',
      )
      writeFileSync(
        join(patchesDir, '02-second.patch'),
        'diff --git a/b.txt b/b.txt\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-before-b\n+after-b\n',
        'utf8',
      )

      const firstRun = applyUpstreamPatches({ noGit: true, only: ['01', '02'], upstreamDir, patchesDir })
      assert.equal(firstRun.mode, 'no-git')
      assert.equal(firstRun.applied.length, 2)
      assert.equal(firstRun.alreadyApplied.length, 0)
      assert.equal(readFileSync(join(upstreamDir, 'a.txt'), 'utf8').replace(/\r\n/gu, '\n'), 'after-a\n')
      assert.equal(readFileSync(join(upstreamDir, 'b.txt'), 'utf8').replace(/\r\n/gu, '\n'), 'after-b\n')

      const secondRun = applyUpstreamPatches({ noGit: true, only: ['01', '02'], upstreamDir, patchesDir })
      assert.equal(secondRun.applied.length, 0)
      assert.equal(secondRun.alreadyApplied.length, 2)

      assert.throws(
        () => applyUpstreamPatches({ noGit: true, only: ['99'], upstreamDir, patchesDir }),
        /matched 0 patch file/u,
      )
      writeFileSync(join(upstreamDir, 'package.json'), JSON.stringify({ version: '0.3.9' }) + '\n', 'utf8')
      assert.throws(
        () => applyUpstreamPatches({ noGit: true, only: ['01'], upstreamDir, patchesDir }),
        /upstream version mismatch/u,
      )
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }

    for (const ignoreFile of [
      'Dockerfile.web.dockerignore',
      'Dockerfile.runner.dockerignore',
      'Dockerfile.virtual-desktop.dockerignore',
    ]) {
      const lines = readFileSync(join(rootDir, 'deploy', ignoreFile), 'utf8').split(/\r?\n/u)
      assert.ok(lines.includes('**/.git'), `deploy/${ignoreFile} must exclude **/.git`)
      assert.equal(
        lines.some((line) => line.includes('.git/modules')),
        false,
        `deploy/${ignoreFile} must not allow .git/modules into Docker context`,
      )
    }
    assert.equal(
      classifyChangedFiles(['scripts/upstream-apply.mjs']).run_execution_docker,
      true,
      'scripts/upstream-apply.mjs must trigger execution docker smoke',
    )
  }

  // A2 + A3: execution Dockerfiles share identical heavy stages, use typescript7, and wire shared cache seeding.
  {
    const dfWeb = readFileSync(join(rootDir, 'deploy', 'Dockerfile.web'), 'utf8')
    const dfRunner = readFileSync(join(rootDir, 'deploy', 'Dockerfile.runner'), 'utf8')
    const dfVd = readFileSync(join(rootDir, 'deploy', 'Dockerfile.virtual-desktop'), 'utf8')

    for (const stage of ['agent-python-builder', 'agent-node-builder', 'upstream-builder', 'pro-builder']) {
      const webStage = extractDockerfileStage(dfWeb, stage)
      const runnerStage = extractDockerfileStage(dfRunner, stage)
      const vdStage = extractDockerfileStage(dfVd, stage)
      assert.equal(runnerStage, webStage, `Dockerfile.runner stage ${stage} must match Dockerfile.web exactly`)
      assert.equal(vdStage, webStage, `Dockerfile.virtual-desktop stage ${stage} must match Dockerfile.web exactly`)
    }

    const patchManifest = JSON.parse(
      readFileSync(join(rootDir, 'upstream-patches', 'patch-manifest.json'), 'utf8'),
    )
    const runtimePatchFiles = patchManifest.patches
      .filter((entry) => entry.allowedTargets.some((target) => !target.startsWith('apps/desktop/')))
      .map((entry) => entry.file)
      .sort()
    const runtimePatchPrefixes = runtimePatchFiles.map((file) => file.split('-')[0])
    assert.ok(runtimePatchFiles.length > 0, 'patch-manifest.json must declare at least one non-desktop patch')

    const upstreamStage = extractDockerfileStage(dfWeb, 'upstream-builder')
    assert.ok(upstreamStage.includes('ARG DSH_TYPESCRIPT_COMPILER=typescript7'))
    for (const file of runtimePatchFiles) {
      assert.ok(
        upstreamStage.includes(`upstream-patches/${file}`),
        `upstream-builder must copy non-desktop patch upstream-patches/${file}`,
      )
    }
    assert.ok(
      upstreamStage.includes(`node scripts/upstream-apply.mjs --no-git --only=${runtimePatchPrefixes.join(',')}`),
      `upstream-builder must apply all non-desktop patches (--only=${runtimePatchPrefixes.join(',')})`,
    )
    assert.equal(upstreamStage.includes('.git/modules'), false)
    assert.ok(dfWeb.includes('AS exec-cache-seed'))
    for (const [label, text] of [['Dockerfile.web', dfWeb], ['Dockerfile.virtual-desktop', dfVd]]) {
      assert.ok(text.includes('AS agent-pnpm-builder'), `${label} must isolate agent-pnpm-builder stage`)
      assert.ok(text.includes('AS upstream-web-builder'), `${label} must isolate upstream-web-builder stage`)
    }
    for (const [label, text] of [
      ['Dockerfile.runner', dfRunner],
      ['Dockerfile.web', dfWeb],
      ['Dockerfile.virtual-desktop', dfVd],
    ]) {
      const finalStage = extractFinalDockerfileStage(text)
      const upstreamPrunedIdx = finalStage.indexOf('COPY --from=upstream-runtime-pruned')
      const proBuilderIdx = finalStage.indexOf('COPY --from=pro-builder')
      assert.ok(upstreamPrunedIdx >= 0, `${label} final stage must COPY --from=upstream-runtime-pruned`)
      assert.ok(proBuilderIdx >= 0, `${label} final stage must COPY --from=pro-builder`)
      assert.ok(
        upstreamPrunedIdx < proBuilderIdx,
        `${label} final stage must place COPY --from=upstream-runtime-pruned before COPY --from=pro-builder`,
      )
    }

    const releaseConsoleYml = readFileSync(join(rootDir, '.github', 'workflows', 'release-console.yml'), 'utf8').replace(/\r\n/gu, '\n')
    assert.match(releaseConsoleYml, /^\s{2}cache-exec-base:\s*$/mu)
    assert.match(releaseConsoleYml, /^\s{2}docker-execution-light:\s*$/mu)
    assert.ok(releaseConsoleYml.includes('--target exec-cache-seed'))
    assert.ok(releaseConsoleYml.includes('exec-base-$TARGET_ARCH'))
    assert.match(
      releaseConsoleYml,
      /merge-images:[\s\S]*?needs:\s*\n(?:\s*-\s+\S+\n)*?\s*-\s+docker-execution-light/u,
      'merge-images must wait for docker-execution-light',
    )

    const ciYml = readFileSync(join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/gu, '\n')
    assert.ok(ciYml.includes('exec-base-amd64'))
    assert.ok(ciYml.includes('--target exec-cache-seed'))
    const ciSeedMatch = /--target exec-cache-seed[\s\S]*?-f deploy\/Dockerfile\.web/u.exec(ciYml)
    assert.ok(ciSeedMatch, 'ci.yml must invoke exec-cache-seed against deploy/Dockerfile.web')
    assert.ok(
      ciSeedMatch[0].includes('--cache-from "type=registry,ref=$CACHE_REPO:exec-base-amd64"'),
      'ci.yml exec-cache-seed must pass --cache-from exec-base-amd64',
    )
    assert.ok(
      ciSeedMatch[0].includes('--cache-from "type=registry,ref=$CACHE_REPO:web-amd64"'),
      'ci.yml exec-cache-seed must pass --cache-from web-amd64',
    )

    // A4: web and virtual-desktop share identical thin web + prune stages, and runner has its own prune stage.
    assert.ok(dfRunner.includes('AS upstream-runtime-pruned'))
    for (const stage of ['agent-pnpm-builder', 'upstream-web-builder', 'upstream-runtime-pruned']) {
      assert.equal(
        extractDockerfileStage(dfVd, stage),
        extractDockerfileStage(dfWeb, stage),
        `Dockerfile.virtual-desktop stage ${stage} must match Dockerfile.web exactly`,
      )
    }
    assert.equal(
      classifyChangedFiles(['scripts/prune-upstream-container-tree.mjs']).run_execution_docker,
      true,
      'scripts/prune-upstream-container-tree.mjs must trigger execution docker smoke',
    )
  }

  // A4: prune-upstream-container-tree unit tests on synthetic pnpm workspace graph.
  {
    assert.deepEqual(
      parsePruneArgs(['--root', '/tmp/upstream', '--profile=runner', '--skip-native-check']),
      { rootDir: resolve('/tmp/upstream'), profile: 'runner', skipNativeCheck: true },
    )
    assert.throws(() => parsePruneArgs(['--profile=invalid']), /invalid --profile/u)
    assert.throws(() => parsePruneArgs(['--unknown']), /unsupported argument/u)

    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'
    const linkDir = (target, linkPath) => {
      mkdirSync(resolve(linkPath, '..'), { recursive: true })
      symlinkSync(target, linkPath, dirLinkType)
    }
    const writeFile = (fullPath, content = '') => {
      mkdirSync(resolve(fullPath, '..'), { recursive: true })
      writeFileSync(fullPath, content, 'utf8')
    }

    const sandbox = mkdtempSync(join(tmpdir(), 'dsmatrix-prune-test-'))
    try {
      const wsRoot = join(sandbox, 'upstream')
      const pnpmRoot = join(wsRoot, 'node_modules', '.pnpm')
      writeFile(join(wsRoot, 'package.json'), JSON.stringify({ name: 'root' }) + '\n')
      writeFile(join(wsRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
      writeFile(join(wsRoot, 'docs', 'guide.md'), '# doc\n')
      writeFile(join(wsRoot, 'benchmarks', 'bench.js'), 'export {}\n')
      // Ignored top-level prune dir with duplicate package name must not trip duplicate check.
      writeFile(join(wsRoot, 'snapshots', 'foo', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }) + '\n')

      // .pnpm entries: runtime-dep -> transitive-dep (kept); vite & codex (pruned)
      const runtimeDepDir = join(pnpmRoot, 'runtime-dep@1.0.0', 'node_modules', 'runtime-dep')
      const transDepDir = join(pnpmRoot, 'trans-dep@1.0.0', 'node_modules', 'trans-dep')
      const viteDir = join(pnpmRoot, 'vite@8.0.0', 'node_modules', 'vite')
      const codexDir = join(pnpmRoot, '@openai+codex@1.0.0', 'node_modules', '@openai', 'codex')
      writeFile(join(runtimeDepDir, 'package.json'), JSON.stringify({ name: 'runtime-dep' }))
      writeFile(join(transDepDir, 'package.json'), JSON.stringify({ name: 'trans-dep' }))
      writeFile(join(viteDir, 'package.json'), JSON.stringify({ name: 'vite' }))
      writeFile(join(codexDir, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
      writeFile(join(pnpmRoot, 'lock.yaml'), 'lock\n')
      linkDir(transDepDir, join(pnpmRoot, 'runtime-dep@1.0.0', 'node_modules', 'trans-dep'))

      // Required runtime workspace packages
      const requiredWs = [
        ['apps/cli', '@deepseek-ai/dsh', {
          'runtime-dep': '1.0.0',
          '@deepseek-ai/dsh-app-boot': 'workspace:*',
          '@deepseek-ai/dsh-plugin-manager': 'workspace:*',
          '@deepseek-ai/dsh-host-webserver': 'workspace:*',
        }, { vite: '8.0.0' }, ['lib/bin.js', 'docs/help.md', 'src/asset.css', 'lib/bin.js.map', 'lib/bin.d.ts', 'tsconfig.tsbuildinfo', 'tests/cli.spec.ts']],
        ['apps/web', '@deepseek-ai/dsh-web-frontend', {}, { vite: '8.0.0', 'runtime-dep': '1.0.0' }, ['dist/index.html', 'src/main.tsx', 'tests/web.spec.ts']],
        ['packages/boot/app-boot', '@deepseek-ai/dsh-app-boot', {}, {}, ['lib/index.js']],
        ['packages/boot/plugin-manager', '@deepseek-ai/dsh-plugin-manager', {}, {}, ['lib/index.js']],
        ['packages/host/webserver', '@deepseek-ai/dsh-host-webserver', {}, {}, ['lib/index.js']],
        ['packages/typert/registry', '@deepseek-ai/dsh-typert-registry', {}, {}, ['lib/index.js']],
        ['packages/api/gateway', '@deepseek-ai/dsh-api-gateway', {}, {}, ['lib/client.node.js']],
        ['packages/mcp/mcp-manager', '@deepseek-ai/dsh-mcp-manager', {}, {}, ['lib/index.js']],
        ['packages/computer-use/computer-use', '@deepseek-ai/dsh-computer-use', {}, {}, ['lib/index.js']],
        ['packages/experimental/computer-use-cua-driver-mcp', '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp', { 'runtime-dep': '1.0.0' }, {}, ['lib/index.js']],
        ['packages/client/ui-primitives', '@deepseek-ai/dsh-client-ui-primitives', {}, {}, ['lib/client.js']],
        ['packages/client/modules', '@deepseek-ai/dsh-client-modules', {}, {}, ['lib/index.js']],
        ['native/system', '@deepseek-ai/node-addon-system', {}, {}, ['lib/index.js']],
      ]
      for (const [rel, name, deps, devDeps, files] of requiredWs) {
        const dir = join(wsRoot, rel)
        writeFile(join(dir, 'package.json'), JSON.stringify({ name, dependencies: deps, devDependencies: devDeps }))
        for (const f of files) writeFile(join(dir, f), 'ok\n')
      }
      // Wire apps/cli dependencies (runtime-dep + dev-only vite) and cua-driver-mcp dep
      linkDir(runtimeDepDir, join(wsRoot, 'apps', 'cli', 'node_modules', 'runtime-dep'))
      linkDir(viteDir, join(wsRoot, 'apps', 'cli', 'node_modules', 'vite'))
      // Wire apps/web dev-only runtime-dep (kept in .pnpm via apps/cli) and a .bin link through it
      const webDevRuntimeDepLink = join(wsRoot, 'apps', 'web', 'node_modules', 'runtime-dep')
      linkDir(runtimeDepDir, webDevRuntimeDepLink)
      linkDir(webDevRuntimeDepLink, join(wsRoot, 'apps', 'web', 'node_modules', '.bin', 'rt-tool'))
      linkDir(runtimeDepDir, join(wsRoot, 'packages', 'experimental', 'computer-use-cua-driver-mcp', 'node_modules', 'runtime-dep'))
      linkDir(viteDir, join(wsRoot, 'node_modules', 'vite'))
      linkDir(runtimeDepDir, join(pnpmRoot, 'node_modules', 'runtime-dep'))
      linkDir(codexDir, join(pnpmRoot, 'node_modules', '@openai', 'codex'))

      // Non-runtime workspace packages that must be pruned
      writeFile(join(wsRoot, 'packages', 'subagent', 'subagent-codex', 'package.json'), JSON.stringify({
        name: '@deepseek-ai/dsh-subagent-codex',
        dependencies: { '@openai/codex': '1.0.0' },
      }))
      linkDir(codexDir, join(wsRoot, 'packages', 'subagent', 'subagent-codex', 'node_modules', '@openai', 'codex'))
      writeFile(join(wsRoot, 'apps', 'desktop', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop' }))

      const stats = pruneUpstreamContainerTree({ rootDir: wsRoot, profile: 'web', skipNativeCheck: true })
      assert.equal(stats.wsKept, requiredWs.length)
      assert.equal(stats.wsPruned, 2)
      assert.equal(stats.pnpmKept, 2)
      assert.equal(stats.pnpmPruned, 2)

      // Retained runtime assets
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'lib', 'bin.js')), true)
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'docs', 'help.md')), true)
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'src', 'asset.css')), true)
      assert.equal(existsSync(join(wsRoot, 'apps', 'web', 'dist', 'index.html')), true)
      assert.equal(existsSync(join(wsRoot, 'packages', 'experimental', 'computer-use-cua-driver-mcp', 'lib', 'index.js')), true)
      assert.equal(existsSync(join(pnpmRoot, 'runtime-dep@1.0.0')), true)
      assert.equal(existsSync(join(pnpmRoot, 'trans-dep@1.0.0')), true)
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'node_modules', 'runtime-dep')), true)

      // Pruned non-runtime assets & dev symlinks (including .bin link broken by dev symlink deletion)
      assert.equal(existsSync(join(wsRoot, 'docs')), false)
      assert.equal(existsSync(join(wsRoot, 'benchmarks')), false)
      assert.equal(existsSync(join(wsRoot, 'snapshots')), false)
      assert.equal(existsSync(join(wsRoot, 'pnpm-lock.yaml')), false)
      assert.equal(existsSync(join(pnpmRoot, 'lock.yaml')), false)
      assert.equal(existsSync(join(wsRoot, 'packages', 'subagent', 'subagent-codex')), false)
      assert.equal(existsSync(join(wsRoot, 'apps', 'desktop')), false)
      assert.equal(existsSync(join(pnpmRoot, 'vite@8.0.0')), false)
      assert.equal(existsSync(join(pnpmRoot, '@openai+codex@1.0.0')), false)
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'node_modules', 'vite')), false)
      assert.equal(existsSync(webDevRuntimeDepLink), false)
      assert.equal(existsSync(join(wsRoot, 'apps', 'web', 'node_modules', '.bin', 'rt-tool')), false)
      assert.equal(existsSync(join(wsRoot, 'node_modules', 'vite')), false)
      assert.equal(existsSync(join(pnpmRoot, 'node_modules', '@openai')), false)
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'tests')), false)
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'lib', 'bin.js.map')), false)
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'lib', 'bin.d.ts')), false)
      assert.equal(existsSync(join(wsRoot, 'apps', 'cli', 'tsconfig.tsbuildinfo')), false)

      // Fail-closed when a required web artifact is missing
      rmSync(join(wsRoot, 'apps', 'web', 'dist', 'index.html'))
      assert.throws(
        () => pruneUpstreamContainerTree({ rootDir: wsRoot, profile: 'web', skipNativeCheck: true }),
        /missing required runtime file/u,
      )

      // Runner profile prunes apps/web/src and apps/web/tests without requiring web frontend dist.
      const runnerRoot = join(sandbox, 'upstream-runner')
      writeFile(join(runnerRoot, 'package.json'), JSON.stringify({ name: 'root' }) + '\n')
      writeFile(join(runnerRoot, 'apps', 'web', 'src', 'index.tsx'), 'export {}\n')
      writeFile(join(runnerRoot, 'apps', 'web', 'tests', 'index.spec.ts'), 'export {}\n')
      const runnerWs = [
        ['apps/cli', '@deepseek-ai/dsh', {
          '@deepseek-ai/dsh-app-boot': 'workspace:*',
          '@deepseek-ai/dsh-plugin-manager': 'workspace:*',
          '@deepseek-ai/dsh-host-webserver': 'workspace:*',
        }, ['lib/bin.js']],
        ['packages/boot/app-boot', '@deepseek-ai/dsh-app-boot', {}, ['lib/index.js']],
        ['packages/boot/plugin-manager', '@deepseek-ai/dsh-plugin-manager', {}, ['lib/index.js']],
        ['packages/host/webserver', '@deepseek-ai/dsh-host-webserver', {}, ['lib/index.js']],
        ['packages/typert/registry', '@deepseek-ai/dsh-typert-registry', {}, ['lib/index.js']],
        ['packages/api/gateway', '@deepseek-ai/dsh-api-gateway', {}, ['lib/client.node.js']],
        ['packages/mcp/mcp-manager', '@deepseek-ai/dsh-mcp-manager', {}, ['lib/index.js']],
      ]
      for (const [rel, name, deps, files] of runnerWs) {
        const dir = join(runnerRoot, rel)
        writeFile(join(dir, 'package.json'), JSON.stringify({ name, dependencies: deps }))
        for (const f of files) writeFile(join(dir, f), 'ok\n')
      }
      const runnerStats = pruneUpstreamContainerTree({
        rootDir: runnerRoot,
        profile: 'runner',
        skipNativeCheck: true,
      })
      assert.equal(runnerStats.profile, 'runner')
      assert.equal(runnerStats.wsKept, runnerWs.length)
      assert.equal(existsSync(join(runnerRoot, 'apps', 'cli', 'lib', 'bin.js')), true)
      assert.equal(existsSync(join(runnerRoot, 'apps', 'web', 'src')), false)
      assert.equal(existsSync(join(runnerRoot, 'apps', 'web', 'tests')), false)

      // Duplicate workspace package name fails closed.
      writeFile(join(runnerRoot, 'packages', 'dup-a', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dup-pkg' }))
      writeFile(join(runnerRoot, 'packages', 'dup-b', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dup-pkg' }))
      assert.throws(
        () => pruneUpstreamContainerTree({ rootDir: runnerRoot, profile: 'runner', skipNativeCheck: true }),
        /duplicate workspace package name/u,
      )
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  }
}
