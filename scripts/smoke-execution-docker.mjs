/**
 * Real Docker build & container runtime smoke test for the 4 execution-plane images:
 * - `orchestrator` (`deploy/Dockerfile.orchestrator`): non-root UID, `GET /healthz` 200,
 *   and unauthenticated `GET /v1/workspaces` 401.
 * - `runner` (`deploy/Dockerfile.runner`): non-root UID, `cli.ts --help`, `dsh --version`,
 *   locked Python 3.12 venv, `libreoffice`, `pdftoppm`, and bundled plugin/guard files.
 * - `web` (`deploy/Dockerfile.web`): non-root UID, `cli.ts web --help`, upstream web frontend,
 *   client build artifacts, office toolchain, and bundled plugin/guard files.
 * - `virtual-desktop` (`deploy/Dockerfile.virtual-desktop`): non-root UID, `tini`,
 *   `cua-driver --version`, `cua-driver-mcp` entry, `chromium`, `fluxbox`, and live
 *   `Xvfb :99` + `x11vnc -display :99 -localhost -rfbport 5900` returning `RFB 003.008\n`.
 * - `browser-pool` (`deploy/Dockerfile.browser-pool`): non-root UID, `tini`, `chromium --version`,
 *   `CapDrop: ALL` + `no-new-privileges`, `GET /healthz` 200, and unauthenticated `POST /v1/sessions` 401.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')

const TARGET_SPECS = {
  orchestrator: { dockerfile: 'deploy/Dockerfile.orchestrator' },
  runner: { dockerfile: 'deploy/Dockerfile.runner' },
  web: { dockerfile: 'deploy/Dockerfile.web' },
  'virtual-desktop': { dockerfile: 'deploy/Dockerfile.virtual-desktop' },
  'browser-pool': { dockerfile: 'deploy/Dockerfile.browser-pool' },
  'im-gateway': { dockerfile: 'deploy/Dockerfile.im-gateway' },
}

export function parseExecutionSmokeArgs(argv = process.argv.slice(2)) {
  const options = {
    target: 'all',
    image: '',
    keepImage: false,
    timeoutMs: 30_000,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--target') {
      options.target = argv[++i] ?? ''
    } else if (arg.startsWith('--target=')) {
      options.target = arg.slice('--target='.length)
    } else if (arg === '--image') {
      options.image = argv[++i] ?? ''
      options.keepImage = true
    } else if (arg.startsWith('--image=')) {
      options.image = arg.slice('--image='.length)
      options.keepImage = true
    } else if (arg === '--keep-image') {
      options.keepImage = true
    } else if (arg === '--timeout-ms') {
      options.timeoutMs = Number.parseInt(argv[++i] ?? '', 10)
    } else {
      throw new Error(`smoke-execution-docker: unsupported argument ${JSON.stringify(arg)}`)
    }
  }
  if (options.target !== 'all' && !(options.target in TARGET_SPECS)) {
    throw new Error(`smoke-execution-docker: invalid --target ${JSON.stringify(options.target)}`)
  }
  if (options.target === 'all' && options.image !== '') {
    throw new Error('smoke-execution-docker: --image cannot be combined with --target all')
  }
  return options
}

function parseMappedPort(output) {
  for (const raw of output.split(/\r?\n/u)) {
    const m = /:(\d+)$/u.exec(raw.trim())
    if (m) return Number.parseInt(m[1], 10)
  }
  throw new Error(`smoke-execution-docker: failed to parse port from ${JSON.stringify(output)}`)
}

function runInContainer(image, script) {
  const out = execFileSync(
    'docker',
    ['run', '--rm', '--entrypoint', 'sh', image, '-ec', script],
    { cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return out.trim()
}

async function smokeOrchestrator(image) {
  const containerName = `dsmatrix-orchestrator-smoke-${String(process.pid)}-${String(Date.now())}`
  try {
    execFileSync(
      'docker',
      [
        'run', '-d', '--name', containerName,
        '-p', '127.0.0.1::8091',
        '-e', 'DSMATRIX_ORCHESTRATOR_TOKEN=' + 'o'.repeat(40),
        '-e', 'DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES=dsmatrix-web:latest',
        image,
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' },
    )
    const uidOut = execFileSync('docker', ['exec', containerName, 'id', '-u'], { encoding: 'utf8' }).trim()
    assert.notEqual(uidOut, '0', 'orchestrator container must run as non-root')
    const portOut = execFileSync('docker', ['port', containerName, '8091/tcp'], { encoding: 'utf8' })
    const hostPort = parseMappedPort(portOut)
    const base = `http://127.0.0.1:${String(hostPort)}`

    let healthy = false
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      let res = null
      try {
        res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2_000) })
      } catch (_starting) {
        // Container still booting.
      }
      if (res !== null && res.status === 200) { healthy = true; break }
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(healthy, true, 'orchestrator /healthz must return 200')
    const unauth = await fetch(`${base}/v1/workspaces`)
    assert.equal(unauth.status, 401, 'orchestrator /v1/workspaces must reject unauthenticated requests')
    console.log(`✓ smoke-execution-docker: orchestrator ok (uid=${uidOut}, port=${String(hostPort)})`)
  } finally {
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
  }
}

function buildRuntimeModuleProbeLines({ includeWeb = false, includeHeadless = false, includeCuaMcp = false } = {}) {
  const modules = [
    '/repo/upstream/deepseek-harness/packages/boot/app-boot/lib/index.js',
    '/repo/upstream/deepseek-harness/packages/boot/plugin-manager/lib/index.js',
    '/repo/upstream/deepseek-harness/packages/mcp/mcp-manager/lib/index.js',
    '/repo/upstream/deepseek-harness/packages/host/webserver/lib/index.js',
    ...(includeHeadless
      ? [
          '/repo/upstream/deepseek-harness/packages/bundle/headless/lib/index.js',
          '/repo/upstream/deepseek-harness/packages/document/office-kit/lib/index.js',
          '/repo/upstream/deepseek-harness/packages/document/tool-document/lib/index.js',
          '/repo/upstream/deepseek-harness/native/system/packages/entry/lib/index.js',
        ]
      : []),
    ...(includeWeb ? ['/repo/upstream/deepseek-harness/packages/bundle/web-app/lib/startup.js'] : []),
  ]
  return [
    "node --input-type=module <<'DSH_RUNTIME_IMPORTS_EOF'",
    "import { closeSync, openSync, rmSync } from 'node:fs'",
    "import { createRequire } from 'node:module'",
    'const req = createRequire(import.meta.url)',
    'req(process.env.DSH_PRO_PLUGIN_MANAGER_GUARD)',
    `for (const p of ${JSON.stringify(modules)}) { await import(p) }`,
    'const origGetReport = process.report.getReport',
    "process.report.getReport = () => { throw new Error('flock must detect Linux libc without calling process.report.getReport()') }",
    'let flockMs = 0',
    'try {',
    "  const { tryLockExclusive } = await import('/repo/upstream/deepseek-harness/native/system/packages/entry/lib/flock.js')",
    "  const flockPath = '/tmp/dsh-flock-smoke.lock'",
    "  const flockFd = openSync(flockPath, 'a+', 0o600)",
    '  const flockStart = Date.now()',
    '  try {',
    '    await tryLockExclusive(flockFd)',
    '    flockMs = Date.now() - flockStart',
    '  } finally {',
    '    closeSync(flockFd)',
    '    rmSync(flockPath, { force: true })',
    '  }',
    '} finally {',
    '  process.report.getReport = origGetReport',
    '}',
    "if (flockMs > 2000) throw new Error('flock first-load exceeded 2000ms: ' + String(flockMs))",
    "for (const envKey of ['DSMATRIX_WORKBENCH_PLUGIN', 'DSMATRIX_KNOWLEDGE_PLUGIN', 'DSMATRIX_ENTERPRISE_HOST_PLUGIN']) {",
    '  const p = process.env[envKey]',
    "  if (!p) throw new Error('missing env ' + envKey)",
    '  await import(p)',
    '}',
    ...(includeCuaMcp
      ? [
          'const cua = await import(process.env.DSMATRIX_CUA_DRIVER_MCP_ENTRY)',
          "if (cua.name !== 'experimental-computer-use-cua-driver-mcp' || typeof cua.apply !== 'function') throw new Error('invalid cua-driver-mcp exports')",
          "console.log('CUA_DRIVER_MCP_IMPORT_OK')",
        ]
      : []),
    "console.log('RUNTIME_IMPORTS_OK')",
    'DSH_RUNTIME_IMPORTS_EOF',
  ]
}

function buildDshWebBootProbeLines() {
  return [
    'mkdir -p /tmp/dsh-web-smoke',
    'DSH_HOME=/tmp/dsh-web-smoke node "$DSH_BIN" web --host 127.0.0.1 --port 13080 --no-open >/tmp/dsh-web.log 2>&1 & WPID=$!',
    "if ! DSH_WEB_PID=\"$WPID\" node --input-type=module <<'DSH_WEB_SMOKE_EOF'",
    "import { readFileSync } from 'node:fs'",
    'const wpid = Number(process.env.DSH_WEB_PID)',
    'const deadline = Date.now() + 25000',
    'while (Date.now() < deadline) {',
    '  try { process.kill(wpid, 0) } catch (_exited) { process.exit(1) }',
    '  try {',
    "    const log = readFileSync('/tmp/dsh-web.log', 'utf8')",
    "    const idx = log.indexOf('http://127.0.0.1:13080/?token=')",
    '    if (idx !== -1) {',
    '      const entryUrl = log.slice(idx).trim().split(/\\s/u)[0]',
    "      const authRes = await fetch(entryUrl, { redirect: 'manual', signal: AbortSignal.timeout(2000) })",
    "      const cookie = (authRes.headers.get('set-cookie') ?? '').split(';')[0]",
    "      const pageRes = await fetch('http://127.0.0.1:13080/', {",
    '        headers: cookie ? { cookie } : {},',
    '        signal: AbortSignal.timeout(2000),',
    '      })',
    '      if (pageRes.status === 200) {',
    '        const html = await pageRes.text()',
    "        if (/<html/iu.test(html)) { console.log('DSH_WEB_BOOT_OK'); process.exit(0) }",
    '      }',
    '    }',
    '  } catch (_booting) {',
    '    // Waiting for dsh web server to accept connections.',
    '  }',
    '  await new Promise((res) => setTimeout(res, 250))',
    '}',
    'process.exit(1)',
    'DSH_WEB_SMOKE_EOF',
    'then { echo "--- dsh web log ---"; cat /tmp/dsh-web.log || true; } >&2; kill "$WPID" 2>/dev/null || true; exit 1; fi',
    'kill "$WPID" 2>/dev/null || true',
    'wait "$WPID" 2>/dev/null || true',
  ]
}

function smokeRunner(image) {
  const out = runInContainer(
    image,
    [
      'test "$(id -u)" != "0"',
      'node /repo/packages/runner/src/cli.ts --help >/dev/null',
      'node "$DSH_BIN" --version',
      'node "$DSH_BIN" --help >/dev/null',
      'mkdir -p /tmp/dsh-runner-smoke',
      'DSH_HOME=/tmp/dsh-runner-smoke node "$DSH_BIN" --profile headless --dump-config >/dev/null',
      'python3 --version',
      'libreoffice --version',
      'pdftoppm -v 2>&1 | head -n 1',
      'test -f "$DSMATRIX_WORKBENCH_PLUGIN"',
      'test -f "$DSMATRIX_KNOWLEDGE_PLUGIN"',
      'test -f "$DSMATRIX_ENTERPRISE_HOST_PLUGIN"',
      'test -f "$DSH_PRO_PLUGIN_MANAGER_GUARD"',
      ...buildRuntimeModuleProbeLines({ includeHeadless: true }),
      'echo RUNNER_SMOKE_OK',
    ].join('\n'),
  )
  assert.ok(out.includes('RUNTIME_IMPORTS_OK'), `runner runtime imports smoke failed:\n${out}`)
  assert.ok(out.includes('RUNNER_SMOKE_OK'), `runner smoke failed:\n${out}`)
  console.log(`✓ smoke-execution-docker: runner ok\n${out}`)
}

function smokeWeb(image) {
  const out = runInContainer(
    image,
    [
      'test "$(id -u)" != "0"',
      'test "$HOME" = "/data/workspace/home"',
      'test "$(pwd)" = "/data/workspace"',
      'test -d /data/workspace/home',
      'node /repo/packages/runner/src/cli.ts web --help >/dev/null',
      'node "$DSH_BIN" --version',
      'python3 --version',
      'libreoffice --version',
      'pdftoppm -v 2>&1 | head -n 1',
      'test -f "$DSMATRIX_WORKBENCH_PLUGIN"',
      'test -f "$DSMATRIX_KNOWLEDGE_PLUGIN"',
      'test -f "$DSMATRIX_ENTERPRISE_HOST_PLUGIN"',
      'test -f "$DSH_PRO_PLUGIN_MANAGER_GUARD"',
      'test -f /repo/upstream/deepseek-harness/apps/web/dist/index.html',
      'test -f /repo/upstream/deepseek-harness/packages/client/ui-primitives/lib/client.js',
      ...buildRuntimeModuleProbeLines({ includeWeb: true }),
      ...buildDshWebBootProbeLines(),
      'echo WEB_SMOKE_OK',
    ].join('\n'),
  )
  assert.ok(out.includes('RUNTIME_IMPORTS_OK'), `web runtime imports smoke failed:\n${out}`)
  assert.ok(out.includes('DSH_WEB_BOOT_OK'), `web live dsh web boot smoke failed:\n${out}`)
  assert.ok(out.includes('WEB_SMOKE_OK'), `web smoke failed:\n${out}`)

  // Verify pre-existing persistent volume without `home/` allows non-root dsmatrix to create & write `/data/workspace/home`.
  const volName = `dsmatrix-web-vol-smoke-${String(process.pid)}-${String(Date.now())}`
  try {
    execFileSync('docker', ['volume', 'create', volName], { cwd: ROOT_DIR, stdio: 'pipe' })
    execFileSync(
      'docker',
      [
        'run', '--rm', '--user', '0:0', '--entrypoint', 'sh',
        '-v', `${volName}:/data/workspace`,
        image, '-ec',
        'rm -rf /data/workspace/home && mkdir -p /data/workspace/dsh-home && chown -R dsmatrix:dsmatrix /data/workspace',
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' },
    )
    const volOut = execFileSync(
      'docker',
      [
        'run', '--rm', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
        '--entrypoint', 'sh',
        '-v', `${volName}:/data/workspace`,
        image, '-ec',
        'test "$(id -u)" != "0" && test ! -e /data/workspace/home && mkdir -p /data/workspace/home/sub && touch /data/workspace/home/sub/ok && echo VOL_HOME_WRITABLE_OK',
      ],
      { cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()
    assert.ok(volOut.includes('VOL_HOME_WRITABLE_OK'), `mounted-volume home write smoke failed:\n${volOut}`)
  } finally {
    spawnSync('docker', ['volume', 'rm', '-f', volName], { stdio: 'ignore' })
  }
  console.log(`✓ smoke-execution-docker: web ok\n${out}`)
}

function smokeVirtualDesktop(image) {
  const out = runInContainer(
    image,
    [
      'test "$(id -u)" != "0"',
      'test "$HOME" = "/data/workspace/home"',
      'test "$(pwd)" = "/data/workspace"',
      'test -d /data/workspace/home',
      'test -x /usr/bin/tini',
      '/usr/local/bin/cua-driver --version',
      'test -f "$DSMATRIX_CUA_DRIVER_MCP_ENTRY"',
      'test -f "$DSMATRIX_WORKBENCH_PLUGIN"',
      'test -f "$DSMATRIX_KNOWLEDGE_PLUGIN"',
      'test -f "$DSMATRIX_ENTERPRISE_HOST_PLUGIN"',
      'test -f "$DSH_PRO_PLUGIN_MANAGER_GUARD"',
      'test -f /repo/upstream/deepseek-harness/apps/web/dist/index.html',
      ...buildRuntimeModuleProbeLines({ includeWeb: true, includeCuaMcp: true }),
      ...buildDshWebBootProbeLines(),
      'chromium --version',
      'fluxbox -version | head -n 1',
      'Xvfb :99 -screen 0 1024x768x24 >/tmp/xvfb.log 2>&1 & XPID=$!',
      'sleep 1',
      'printf "smoke123\\n" > /tmp/vnc.pass && chmod 600 /tmp/vnc.pass',
      'x11vnc -display :99 -localhost -listen 127.0.0.1 -passwdfile /tmp/vnc.pass -noshared -rfbport 5900 -forever >/tmp/x11vnc.log 2>&1 & VPID=$!',
      'sleep 1',
      `node --input-type=module <<'DSH_VNC_BRIDGE_SMOKE_EOF'`,
      "import { createHmac, randomBytes } from 'node:crypto'",
      "import net from 'node:net'",
      "import { startAuthenticatedVncBridge, VNC_TICKET_HEADER } from '/repo/packages/runner/src/vnc-bridge.ts'",
      "const secret = randomBytes(32).toString('hex')",
      "const bridge = await startAuthenticatedVncBridge({ bindHost: '127.0.0.1', port: 0, ticketSecret: secret, expectedTenantId: 't1', expectedWorkspaceId: 'ws1', vncHost: '127.0.0.1', vncPort: 5900, getVncPassword: () => 'smoke123' })",
      "const payload = Buffer.from(JSON.stringify({ v: 1, purpose: 'vnc', jti: randomBytes(12).toString('base64url'), tenantId: 't1', workspaceId: 'ws1', approvalId: 'apr1', iat: Date.now(), exp: Date.now() + 60000 })).toString('base64url')",
      "const ticket = payload + '.' + createHmac('sha256', secret).update('vnc:' + payload).digest('base64url')",
      'const sendMasked = (sock, data) => { const m = Buffer.from([1,2,3,4]); const h = Buffer.from([0x82, 0x80 | data.byteLength]); const b = Buffer.from(data); for (let i = 0; i < b.byteLength; i++) b[i] ^= m[i % 4]; sock.write(Buffer.concat([h, m, b])) }',
      'await new Promise((resolve, reject) => {',
      "  const s = net.connect(bridge.port, '127.0.0.1', () => s.write(['GET / HTTP/1.1', 'Host: 127.0.0.1:' + bridge.port, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: ' + randomBytes(16).toString('base64'), 'Sec-WebSocket-Version: 13', VNC_TICKET_HEADER + ': ' + ticket, '', ''].join('\\r\\n')))",
      "  let upgraded = false, headBuf = Buffer.alloc(0), wsBuf = Buffer.alloc(0), rfbBuf = Buffer.alloc(0), step = 'ver'",
      "  const t = setTimeout(() => { s.destroy(); reject(new Error('VNC bridge handshake timeout')) }, 8000)",
      '  s.on("error", reject)',
      '  s.on("data", (chunk) => {',
      "    if (!upgraded) { headBuf = Buffer.concat([headBuf, chunk]); const i = headBuf.indexOf('\\r\\n\\r\\n'); if (i < 0) return; if (!headBuf.subarray(0, i).toString('latin1').includes('101')) return reject(new Error('not 101')); upgraded = true; wsBuf = headBuf.subarray(i + 4) } else { wsBuf = Buffer.concat([wsBuf, chunk]) }",
      '    while (wsBuf.byteLength >= 2) {',
      '      let len = wsBuf[1] & 0x7f, off = 2',
      '      if (len === 126) { if (wsBuf.byteLength < 4) break; len = wsBuf.readUInt16BE(2); off = 4 }',
      '      if (wsBuf.byteLength < off + len) break',
      '      rfbBuf = Buffer.concat([rfbBuf, wsBuf.subarray(off, off + len)]); wsBuf = wsBuf.subarray(off + len)',
      "      if (step === 'ver' && rfbBuf.byteLength >= 12) { console.log('RFB_BANNER=' + rfbBuf.subarray(0, 12).toString('ascii').trim()); rfbBuf = rfbBuf.subarray(12); sendMasked(s, Buffer.from('RFB 003.008\\n')); step = 'sec' }",
      "      else if (step === 'sec' && rfbBuf.byteLength >= 2) { rfbBuf = rfbBuf.subarray(2); sendMasked(s, Buffer.from([1])); step = 'res' }",
      "      else if (step === 'res' && rfbBuf.byteLength >= 4) { if (rfbBuf.readUInt32BE(0) !== 0) return reject(new Error('sec fail')); rfbBuf = rfbBuf.subarray(4); sendMasked(s, Buffer.from([0])); step = 'init' }",
      "      else if (step === 'init' && rfbBuf.byteLength >= 24) { clearTimeout(t); const w = rfbBuf.readUInt16BE(0), h = rfbBuf.readUInt16BE(2); console.log('RFB_INIT=' + w + 'x' + h); s.destroy(); resolve() }",
      '    }',
      '  })',
      '})',
      'await bridge.close()',
      'DSH_VNC_BRIDGE_SMOKE_EOF',
      'rm -f /tmp/vnc.pass',
      'kill "$VPID" "$XPID" 2>/dev/null || true',
      'echo VD_SMOKE_OK',
    ].join('\n'),
  )
  assert.ok(out.includes('RUNTIME_IMPORTS_OK'), `virtual-desktop runtime imports smoke failed:\n${out}`)
  assert.ok(out.includes('CUA_DRIVER_MCP_IMPORT_OK'), `virtual-desktop cua-driver-mcp import smoke failed:\n${out}`)
  assert.ok(out.includes('DSH_WEB_BOOT_OK'), `virtual-desktop live dsh web boot smoke failed:\n${out}`)
  assert.ok(out.includes('RFB_BANNER=RFB 003.'), `virtual-desktop RFB handshake failed:\n${out}`)
  assert.ok(out.includes('RFB_INIT=1024x768'), `virtual-desktop VNC bridge VNCAuth DES ServerInit failed:\n${out}`)
  assert.ok(out.includes('VD_SMOKE_OK'), `virtual-desktop smoke failed:\n${out}`)
  console.log(`✓ smoke-execution-docker: virtual-desktop ok\n${out}`)
}

async function smokeBrowserPool(image) {
  const precheck = runInContainer(
    image,
    [
      'test "$(id -u)" != "0"',
      'test -x /usr/bin/tini',
      'chromium --version',
      'echo BROWSER_POOL_PRECHECK_OK',
    ].join('\n'),
  )
  assert.ok(precheck.includes('BROWSER_POOL_PRECHECK_OK'), `browser-pool precheck failed:\n${precheck}`)
  const containerName = `dsmatrix-browser-pool-smoke-${String(process.pid)}-${String(Date.now())}`
  try {
    execFileSync(
      'docker',
      [
        'run', '-d', '--name', containerName,
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges:true',
        '-p', '127.0.0.1::8092',
        '-e', 'DSMATRIX_BROWSER_POOL_TOKEN=' + 'b'.repeat(40),
        image,
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' },
    )
    const uidOut = execFileSync('docker', ['exec', containerName, 'id', '-u'], { encoding: 'utf8' }).trim()
    assert.notEqual(uidOut, '0', 'browser-pool container must run as non-root')
    const portOut = execFileSync('docker', ['port', containerName, '8092/tcp'], { encoding: 'utf8' })
    const hostPort = parseMappedPort(portOut)
    const base = `http://127.0.0.1:${String(hostPort)}`

    let healthy = false
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      let res = null
      try {
        res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2_000) })
      } catch (_starting) {
        // Container still booting.
      }
      if (res !== null && res.status === 200) { healthy = true; break }
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(healthy, true, 'browser-pool /healthz must return 200')
    const unauth = await fetch(`${base}/v1/sessions/navigate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1/' }),
    })
    assert.equal(unauth.status, 401, 'browser-pool /v1/sessions/navigate must reject unauthenticated requests')
    const blockedIntranet = await fetch(`${base}/v1/sessions/navigate`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + 'b'.repeat(40),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ url: 'http://127.0.0.1/' }),
    })
    assert.equal(blockedIntranet.status, 403, 'browser-pool must launch Chromium under CapDrop ALL and block loopback via egress proxy')
    console.log(`✓ smoke-execution-docker: browser-pool ok (uid=${uidOut}, port=${String(hostPort)})`)
  } finally {
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
  }
}

async function smokeImGateway(image) {
  const precheck = runInContainer(
    image,
    [
      'test "$(id -u)" != "0"',
      'test -x /usr/bin/tini',
      'echo IM_GATEWAY_PRECHECK_OK',
    ].join('\n'),
  )
  assert.ok(precheck.includes('IM_GATEWAY_PRECHECK_OK'), `im-gateway precheck failed:\n${precheck}`)
  const containerName = `dsmatrix-im-gateway-smoke-${String(process.pid)}-${String(Date.now())}`
  const token = 'g'.repeat(40)
  try {
    execFileSync(
      'docker',
      [
        'run', '-d', '--name', containerName,
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges:true',
        '--read-only',
        '--tmpfs', '/tmp:size=64m',
        '-p', '127.0.0.1::8093',
        '-e', `DSMATRIX_IM_GATEWAY_TOKEN=${token}`,
        '-e', 'DSMATRIX_IM_SERVER_CALLBACK_URL=http://127.0.0.1:1',
        image,
      ],
      { cwd: ROOT_DIR, stdio: 'pipe' },
    )
    const uidOut = execFileSync('docker', ['exec', containerName, 'id', '-u'], { encoding: 'utf8' }).trim()
    assert.notEqual(uidOut, '0', 'im-gateway container must run as non-root')
    const portOut = execFileSync('docker', ['port', containerName, '8093/tcp'], { encoding: 'utf8' })
    const hostPort = parseMappedPort(portOut)
    const base = `http://127.0.0.1:${String(hostPort)}`

    let healthy = false
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      let res = null
      try {
        res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2_000) })
      } catch (_starting) {
        // Container still booting.
      }
      if (res !== null && res.status === 200) { healthy = true; break }
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(healthy, true, 'im-gateway /healthz must return 200')
    const unauth = await fetch(`${base}/gateway/health`)
    assert.equal(unauth.status, 401, 'im-gateway /gateway/health must reject unauthenticated requests')
    const authed = await fetch(`${base}/gateway/health`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(authed.status, 200, 'im-gateway /gateway/health must accept valid bearer token')
    const body = await authed.json()
    for (const provider of ['weixin', 'wecom', 'feishu', 'dingtalk']) {
      assert.ok(body?.capabilities?.[provider], `im-gateway must register ${provider} driver`)
    }
    console.log(`✓ smoke-execution-docker: im-gateway ok (uid=${uidOut}, port=${String(hostPort)})`)
  } finally {
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' })
  }
}

export async function runExecutionDockerSmoke(argv = process.argv.slice(2)) {
  const options = parseExecutionSmokeArgs(argv)
  const targets = options.target === 'all' ? Object.keys(TARGET_SPECS) : [options.target]
  for (const target of targets) {
    const spec = TARGET_SPECS[target]
    const imageTag = options.image || `dsmatrix-${target}:smoke-${String(process.pid)}-${String(Date.now())}`
    const builtLocally = !options.image
    try {
      if (builtLocally) {
        console.log(`[smoke-execution-docker] building ${imageTag} from ${spec.dockerfile}...`)
        execFileSync('docker', ['build', '-f', spec.dockerfile, '-t', imageTag, '.'], {
          cwd: ROOT_DIR,
          stdio: 'inherit',
        })
      }
      if (target === 'orchestrator') await smokeOrchestrator(imageTag)
      else if (target === 'runner') smokeRunner(imageTag)
      else if (target === 'web') smokeWeb(imageTag)
      else if (target === 'virtual-desktop') smokeVirtualDesktop(imageTag)
      else if (target === 'browser-pool') await smokeBrowserPool(imageTag)
      else if (target === 'im-gateway') await smokeImGateway(imageTag)
    } finally {
      if (builtLocally && !options.keepImage) {
        spawnSync('docker', ['rmi', '-f', imageTag], { stdio: 'ignore' })
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  runExecutionDockerSmoke().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
