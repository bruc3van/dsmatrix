/**
 * Production Docker image build & container readiness smoke test for `apps/server/Dockerfile`:
 * - Builds `apps/server/Dockerfile` from the repository root (or tests an existing `--image <tag>`).
 * - Starts the container on a dynamically allocated loopback port (`127.0.0.1::8080`) using the
 *   non-root `dsmatrix` container user and internal `/data` SQLite storage.
 * - Verifies `GET /healthz`, `GET /admin/api/bootstrap` (confirming migrations and prod dependencies
 *   under Node 24 native TypeScript execution), and `GET /console/` + `GET /console/app.js`.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')

export function parseDockerSmokeArgs(argv = process.argv.slice(2)) {
  const options = {
    image: '',
    timeoutMs: 30_000,
    keepImage: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--image') {
      const val = argv[++i]
      if (!val) throw new Error('smoke-server-docker: --image requires a tag or image reference')
      options.image = val
      options.keepImage = true
    } else if (arg.startsWith('--image=')) {
      const val = arg.slice('--image='.length)
      if (!val) throw new Error('smoke-server-docker: --image requires a tag or image reference')
      options.image = val
      options.keepImage = true
    } else if (arg === '--timeout-ms') {
      options.timeoutMs = Number.parseInt(argv[++i] ?? '', 10)
    } else if (arg.startsWith('--timeout-ms=')) {
      options.timeoutMs = Number.parseInt(arg.slice('--timeout-ms='.length), 10)
    } else if (arg === '--keep-image') {
      options.keepImage = true
    } else {
      throw new Error(`smoke-server-docker: unsupported argument ${JSON.stringify(arg)}`)
    }
  }
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1_000) {
    throw new Error(`smoke-server-docker: invalid --timeout-ms ${String(options.timeoutMs)}`)
  }
  return options
}

export function parseDockerMappedPort(portOutput) {
  for (const rawLine of portOutput.split(/\r?\n/u)) {
    const line = rawLine.trim()
    const match = /:(\d+)$/u.exec(line)
    if (match) {
      const port = Number.parseInt(match[1], 10)
      if (Number.isSafeInteger(port) && port > 0 && port <= 65_535) return port
    }
  }
  throw new Error(`smoke-server-docker: unable to parse mapped port from ${JSON.stringify(portOutput)}`)
}

function readContainerLogs(containerName) {
  const res = spawnSync('docker', ['logs', containerName], { encoding: 'utf8' })
  return `${res.stdout ?? ''}${res.stderr ?? ''}`.trim()
}

async function pollReady(baseUrl, timeoutMs, containerName) {
  const deadline = performance.now() + timeoutMs
  let lastError = null
  while (performance.now() < deadline) {
    const inspect = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', containerName], { encoding: 'utf8' })
    if (inspect.status === 0 && inspect.stdout.trim() !== 'true') {
      throw new Error(`smoke-server-docker: container exited prematurely:\n${readContainerLogs(containerName)}`)
    }
    try {
      const res = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(2_000) })
      if (res.status === 200) {
        return await res.json()
      }
      lastError = new Error(`HTTP ${String(res.status)}`)
    } catch (error) {
      lastError = error
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(
    `smoke-server-docker: timed out after ${String(timeoutMs)}ms waiting for ${baseUrl}/healthz (${String(lastError?.message ?? lastError)})\n--- container logs ---\n${readContainerLogs(containerName)}`,
  )
}

export async function runDockerSmoke(argv = process.argv.slice(2)) {
  const options = parseDockerSmokeArgs(argv)
  const serverPkg = JSON.parse(readFileSync(join(ROOT_DIR, 'apps', 'server', 'package.json'), 'utf8'))
  const expectedVersion = serverPkg.version
  const runSuffix = `${String(process.pid)}-${String(Date.now())}`
  const imageTag = options.image || `dsmatrix-server:smoke-${runSuffix}`
  const containerName = `dsmatrix-server-smoke-${runSuffix}`
  const builtLocally = !options.image

  try {
    if (builtLocally) {
      console.log(`[smoke-server-docker] building ${imageTag} from apps/server/Dockerfile...`)
      execFileSync(
        'docker',
        ['build', '-f', 'apps/server/Dockerfile', '-t', imageTag, '.'],
        { cwd: ROOT_DIR, stdio: 'inherit' },
      )
    }

    execFileSync(
      'docker',
      [
        'run',
        '-d',
        '--name',
        containerName,
        '-p',
        '127.0.0.1::8080',
        '-e',
        'DSMATRIX_PUBLIC_URL=http://127.0.0.1:8080',
        '-e',
        `DSMATRIX_SERVER_SECRET=${'d'.repeat(48)}`,
        '-e',
        'DSMATRIX_BOOTSTRAP_TOKEN=docker-smoke-bootstrap-token',
        '-e',
        'DSMATRIX_TENANT_ID=docker-smoke',
        '-e',
        'DSMATRIX_TENANT_NAME=迪思矩阵科技有限公司',
        imageTag,
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' },
    )

    const portRaw = execFileSync('docker', ['port', containerName, '8080/tcp'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    })
    const hostPort = parseDockerMappedPort(portRaw)
    const baseUrl = `http://127.0.0.1:${String(hostPort)}`
    const originHeaders = { host: '127.0.0.1:8080' }

    const health = await pollReady(baseUrl, options.timeoutMs, containerName)
    assert.equal(health.ok, true, `unexpected /healthz payload: ${JSON.stringify(health)}`)
    assert.equal(health.version, expectedVersion, `expected version ${expectedVersion}, got ${String(health.version)}`)

    const bootRes = await fetch(`${baseUrl}/admin/api/bootstrap`, { headers: originHeaders })
    assert.equal(bootRes.status, 200, `/admin/api/bootstrap returned ${String(bootRes.status)}`)
    const bootJson = await bootRes.json()
    assert.equal(bootJson.open, true)
    assert.equal(bootJson.organization?.name, '迪思矩阵科技有限公司')

    const consoleHtmlRes = await fetch(`${baseUrl}/console/`, { headers: originHeaders })
    assert.equal(consoleHtmlRes.status, 200, `/console/ returned ${String(consoleHtmlRes.status)}`)
    const consoleHtml = await consoleHtmlRes.text()
    assert.ok(consoleHtml.includes('/console/app.js'), '/console/ HTML must reference /console/app.js')

    const consoleJsRes = await fetch(`${baseUrl}/console/app.js`, { headers: originHeaders })
    assert.equal(consoleJsRes.status, 200, `/console/app.js returned ${String(consoleJsRes.status)}`)
    const consoleJs = await consoleJsRes.text()
    assert.ok(consoleJs.includes('DSMatrix'), '/console/app.js must serve console application bundle')

    console.log(`✓ smoke-server-docker passed (image=${imageTag}, version=${expectedVersion}, port=${String(hostPort)})`)
  } finally {
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
    if (builtLocally && !options.keepImage) {
      spawnSync('docker', ['rmi', '-f', imageTag], { stdio: 'ignore' })
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await runDockerSmoke()
}
