import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildOfficeNodeInstallArgs } from '../../extend-primary-runtime.mjs'
import {
  computeUpstreamHostStamp,
  IGNORED_HOST_CACHE_PATCHES,
  resolveUpstreamHostCompiler,
  stampsEqual,
  UPSTREAM_HOST_CACHE_SCHEMA,
} from '../../prepare-upstream-host.mjs'
import { applyProBuilderOverlay, resolveDmgFormat } from '../../pro-builder-overlay.mjs'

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
}
