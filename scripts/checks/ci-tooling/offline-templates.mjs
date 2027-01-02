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
    const badVer = spawnSync(bashBin, [pkgScriptPath, 'not-a-semver', '/tmp/unused-out'], { encoding: 'utf8' })
    assert.notEqual(badVer.status, 0, 'package-offline-server.sh must reject invalid semver')
    assert.ok(badVer.stderr.includes('Invalid version'), `expected invalid version message, got: ${badVer.stderr}`)
    const badProf = spawnSync(bashBin, [pkgScriptPath, '--profiles', 'bogus', '2.3.0', '/tmp/unused-out'], { encoding: 'utf8' })
    assert.notEqual(badProf.status, 0, 'package-offline-server.sh must reject unsupported profile')
    assert.ok(badProf.stderr.includes('Unsupported offline profile'), `expected unsupported profile message, got: ${badProf.stderr}`)
    const emptyProf = spawnSync(bashBin, [pkgScriptPath, '--profiles', '', '2.3.0', '/tmp/unused-out'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: '' },
    })
    assert.equal(emptyProf.stderr.includes('unbound variable'), false, `empty --profiles must not hit unbound variable: ${emptyProf.stderr}`)
  }
}
