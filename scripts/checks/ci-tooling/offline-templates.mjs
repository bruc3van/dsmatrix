import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export function runOfflineTemplateChecks(rootDir) {
  const offlineCompose = readFileSync(join(rootDir, 'deploy', 'offline', 'compose.yaml'), 'utf8')
  assert.ok(
    offlineCompose.includes('DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES: ${DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES:-}'),
    'deploy/offline/compose.yaml must default DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES to empty so runsc works out of the box',
  )
  for (const requiredComposeLine of [
    "DSH_TELEMETRY_DISABLED: '1'",
    'DSMATRIX_ORCHESTRATOR_DRIVER: ${DSMATRIX_ORCHESTRATOR_DRIVER:-docker}',
    'DSMATRIX_DOCKER_VOLUME_DRIVER: ${DSMATRIX_DOCKER_VOLUME_DRIVER:-}',
    'DSMATRIX_DOCKER_VOLUME_SIZE_OPT: ${DSMATRIX_DOCKER_VOLUME_SIZE_OPT:-}',
    'DSMATRIX_DOCKER_STORAGE_OPT_SIZE: ${DSMATRIX_DOCKER_STORAGE_OPT_SIZE:-0}',
  ]) {
    assert.ok(
      offlineCompose.includes(requiredComposeLine),
      `deploy/offline/compose.yaml must include ${requiredComposeLine}`,
    )
  }
  const offlineReadme = readFileSync(join(rootDir, 'deploy', 'offline', 'README.zh.md'), 'utf8')
  assert.ok(offlineReadme.includes('--profile im'), 'deploy/offline/README.zh.md must document --profile im')
  assert.ok(offlineReadme.includes('dsmatrix-im-gateway:__VERSION__'), 'deploy/offline/README.zh.md must document dsmatrix-im-gateway image')
  assert.ok(offlineReadme.includes('__BUNDLE_NAME__'), 'deploy/offline/README.zh.md must use __BUNDLE_NAME__ placeholder for multi-arch bundles')
  assert.ok(offlineReadme.includes('environment-variables.zh.md'), 'deploy/offline/README.zh.md must reference bundled environment-variables.zh.md')

  const releaseNotesScript = readFileSync(join(rootDir, 'scripts', 'write-console-release-notes.mjs'), 'utf8')
  assert.ok(
    releaseNotesScript.includes('docker load -i images.tar'),
    'scripts/write-console-release-notes.mjs must load offline images from images.tar',
  )
  assert.ok(
    releaseNotesScript.includes('docker compose up -d --no-build --pull never --wait'),
    'scripts/write-console-release-notes.mjs must launch offline compose with --no-build --pull never --wait',
  )
  assert.equal(
    releaseNotesScript.includes('images/dsmatrix-core.tar.gz'),
    false,
    'scripts/write-console-release-notes.mjs must not reference non-existent images/dsmatrix-core.tar.gz',
  )

  for (const rel of ['deploy/.env.example', 'deploy/offline/.env.example']) {
    const envText = readFileSync(join(rootDir, rel), 'utf8')
    const activeKeys = new Set()
    for (const rawLine of envText.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (line === '' || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      assert.ok(eq > 0, `${rel} active line must be KEY=VALUE: ${line}`)
      const key = line.slice(0, eq)
      assert.equal(activeKeys.has(key), false, `${rel} contains duplicate active key: ${key}`)
      activeKeys.add(key)
    }
    assert.ok(
      envText.includes('DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS'),
      `${rel} must document DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS`,
    )
  }
  const offlineEnv = readFileSync(join(rootDir, 'deploy', 'offline', '.env.example'), 'utf8')
  for (const key of [
    'DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES',
    'DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE',
    'DSMATRIX_VD_IDLE_DEMOTE_MINUTES',
    'DSMATRIX_BROWSER_POOL_URL',
    'DSMATRIX_BROWSER_POOL_TOKEN',
    'DSMATRIX_BROWSER_POOL_MAX_SESSIONS',
    'DSMATRIX_BROWSER_POOL_MAX_PER_USER',
    'DSMATRIX_IM_GATEWAY_URL',
    'DSMATRIX_IM_GATEWAY_TOKEN',
    'DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS',
  ]) {
    assert.ok(offlineEnv.includes(key), `deploy/offline/.env.example must include ${key}`)
  }

  const pkgScriptPath = join(rootDir, 'scripts', 'package-offline-server.sh')
  if (process.platform !== 'win32') {
    const bashBin = '/bin/bash'
    const syntax = spawnSync(bashBin, ['-n', pkgScriptPath], { encoding: 'utf8' })
    assert.equal(syntax.status, 0, `package-offline-server.sh syntax error: ${syntax.stderr}`)
    const helpRes = spawnSync(bashBin, [pkgScriptPath, '--help'], { encoding: 'utf8' })
    assert.equal(helpRes.status, 0, `package-offline-server.sh --help failed: ${helpRes.stderr}`)
    assert.ok(helpRes.stdout.includes('--profiles'), 'package-offline-server.sh --help must document --profiles')
    assert.ok(helpRes.stdout.includes('--arch'), 'package-offline-server.sh --help must document --arch')
    const badVer = spawnSync(bashBin, [pkgScriptPath, 'not-a-semver', '/tmp/unused-out'], { encoding: 'utf8' })
    assert.notEqual(badVer.status, 0, 'package-offline-server.sh must reject invalid semver')
    assert.ok(badVer.stderr.includes('Invalid version'), `expected invalid version message, got: ${badVer.stderr}`)
    const badArch = spawnSync(bashBin, [pkgScriptPath, '--arch', 'riscv64', '2.3.0', '/tmp/unused-out'], { encoding: 'utf8' })
    assert.notEqual(badArch.status, 0, 'package-offline-server.sh must reject unsupported architecture')
    assert.ok(badArch.stderr.includes('Unsupported offline architecture'), `expected unsupported arch message, got: ${badArch.stderr}`)
    const badProf = spawnSync(bashBin, [pkgScriptPath, '--profiles', 'bogus', '2.3.0', '/tmp/unused-out'], { encoding: 'utf8' })
    assert.notEqual(badProf.status, 0, 'package-offline-server.sh must reject unsupported profile')
    assert.ok(badProf.stderr.includes('Unsupported offline profile'), `expected unsupported profile message, got: ${badProf.stderr}`)
    const emptyProf = spawnSync(bashBin, [pkgScriptPath, '--profiles', '', '2.3.0', '/tmp/unused-out'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: '' },
    })
    assert.equal(emptyProf.stderr.includes('unbound variable'), false, `empty --profiles must not hit unbound variable: ${emptyProf.stderr}`)
  }
  const pkgScriptText = readFileSync(pkgScriptPath, 'utf8')
  assert.equal(
    pkgScriptText.includes("'{{index .RepoDigests 0}}'"),
    false,
    'package-offline-server.sh must guard empty .RepoDigests when pulling multiple platforms sequentially',
  )
  assert.ok(
    pkgScriptText.includes('{{if .RepoDigests}}{{index .RepoDigests 0}}{{else}}{{.Id}}{{end}}'),
    'package-offline-server.sh must safely fall back from .RepoDigests to .Id',
  )

  // Verify publish-r2-release.py multi-arch server bundle preparation and feed URL population.
  const r2Py = spawnSync(
    process.platform === 'win32' ? 'python' : 'python3',
    [
      '-B',
      '-c',
      `
import importlib.util, pathlib, sys, tempfile
spec = importlib.util.spec_from_file_location('publish_r2_release', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
with tempfile.TemporaryDirectory() as td:
    d = pathlib.Path(td)
    (d / 'DSMatrix-Server-2.3.1-linux-amd64-offline.tar.gz').write_bytes(b'amd64-payload')
    (d / 'DSMatrix-Server-2.3.1-linux-arm64-offline.tar.gz').write_bytes(b'arm64-payload')
    rev, files, checks, feed = mod.prepare_server_release('2.3.1', d)
    assert len(rev) == 64
    assert 'DSMatrix-Server-2.3.1-linux-amd64-offline.tar.gz' in files
    assert 'DSMatrix-Server-2.3.1-linux-arm64-offline.tar.gz' in files
    assert 'SHA256SUMS.txt' in files
    assert set(feed['platforms'].keys()) == {'linux-amd64', 'linux-arm64'}
    mod.populate_server_feed_urls(feed, 'server/console-v2.3.1/' + rev[:16])
    assert feed['url'].endswith('DSMatrix-Server-2.3.1-linux-amd64-offline.tar.gz')
    assert feed['platforms']['linux-arm64']['url'].endswith('DSMatrix-Server-2.3.1-linux-arm64-offline.tar.gz')
    assert feed['sha256sumsUrl'].endswith('/SHA256SUMS.txt')
`,
      join(rootDir, 'scripts', 'publish-r2-release.py'),
    ],
    { encoding: 'utf8' },
  )
  assert.equal(r2Py.status, 0, `publish-r2-release.py multi-arch check failed:\n${r2Py.stdout}\n${r2Py.stderr}`)
}
