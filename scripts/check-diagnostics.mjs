import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { parseSkillZip } from '../packages/protocol/src/skill-package.ts'
import {
  DiagnosticsRecorder,
  LINUX_SANDBOX_FALLBACK_ENV,
  buildDiagnosticsZipBundle,
  collectDiagnostics,
  createDeflatedZip,
  readLinuxSandboxFallbackStatus,
  resolveDesktopManagedProbeUrls,
  runConnectivityProbes,
  createRedactor,
  scanKnowledgeDirBytes,
} from '../src/pro/diagnostics/index.ts'

const SECRET_DSMATRIX = 'sk-dsmatrix-leaktest-999888777666'
const SECRET_OPENAI = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456'
const SECRET_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlNlY3JldCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
const SECRET_BEARER = 'Bearer supersecrettoken987654321'
const SECRET_PEM = '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBK\n-----END PRIVATE KEY-----'
const SECRET_PEM_TRUNC_TAIL_BODY = 'TRUNCATED_TAIL_KEY_MATERIAL_9876543210ABCDEF'
const SECRET_PEM_TRUNC_TAIL = `-----BEGIN RSA PRIVATE KEY-----\n${SECRET_PEM_TRUNC_TAIL_BODY}\nsecondlineOfTruncatedKey`
const SECRET_PEM_TRUNC_HEAD_BODY = 'TRUNCATED_HEAD_KEY_MATERIAL_0123456789ABCDEF'
const SECRET_PEM_TRUNC_HEAD = `${SECRET_PEM_TRUNC_HEAD_BODY}\n-----END RSA PRIVATE KEY-----`
const SECRET_PROXY_PASS = 'proxyPassVerySecret42'
const SECRET_TOKEN_PARAM = 'rotatingTok_abc123XYZ789'
const SECRET_USER_NAME = 'AliceZhangSecret'
const SECRET_EMAIL = 'alice.zhang@secretcorp.example.com'
const SECRET_HOSTNAME = 'MACBOOK-ALICE-99'
const SECRET_KB_SPACE = 'Confidential-M-and-A-2026'
const SECRET_KB_SLUG = 'confidential-ma-2026'
const SECRET_KB_FILE = 'merger-term-sheet-final.pdf'
const SECRET_PRIVATE_IP = '10.188.199.26'
const SECRET_INTERNAL_HOST = 'dsm.internal.corp'
const SECRET_ENT_ORIGIN = 'https://dsm.internal.corp:8443'
const SECRET_WIN_USER = 'SuperWinUser99'
const SECRET_MAC_USER = 'supermacuser88'
const SECRET_REQUEST_ID = 'req-diag-check-001'

function inflateBounded(data, maxBytes) {
  return inflateRawSync(data, { maxOutputLength: maxBytes })
}

async function startFixtureHttpServer() {
  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': SECRET_REQUEST_ID })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/fallback-only/healthz') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    if (req.url === '/v1/discovery') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req-fallback-002' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/503') {
      res.writeHead(503, { 'content-type': 'text/plain' })
      res.end('service unavailable')
      return
    }
    if (req.url === '/auth-only') {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('unauthorized')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { server, port: address.port, baseUrl: `http://127.0.0.1:${String(address.port)}` }
}

async function findUnusedPort() {
  const temp = createServer()
  await new Promise((resolveListen) => temp.listen(0, '127.0.0.1', resolveListen))
  const address = temp.address()
  const port = address !== null && typeof address === 'object' ? address.port : 1
  await new Promise((resolveClose) => temp.close(resolveClose))
  return port
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsmatrix-diag-check-'))
  const { server, baseUrl } = await startFixtureHttpServer()
  const deadPort = await findUnusedPort()
  const recorder = new DiagnosticsRecorder({
    maxEvents: 5,
    maxSyncRecords: 5,
    slowOpThresholdMs: 100,
    logFilePath: join(tempRoot, 'logs', 'diagnostics.jsonl'),
    maxLogFileBytes: 400,
    enableEventLoopMonitor: true,
  })

  try {
    // 1. Connectivity probes against real loopback HTTP server + dead port
    const probeRedactor = createRedactor({ privacyLevel: 'enterprise-it', userHome: tempRoot })
    const probeResults = await runConnectivityProbes({
      targets: [
        { target: 'local-host', url: `${baseUrl}/healthz`, method: 'GET' },
        { target: 'enterprise-server', url: `${baseUrl}/fallback-only/healthz`, fallbackUrl: `${baseUrl}/v1/discovery`, method: 'GET' },
        { target: 'update-feed', url: `${baseUrl}/503`, method: 'GET' },
        { target: 'plugin-registry', url: `http://127.0.0.1:${String(deadPort)}/ping`, method: 'HEAD' },
      ],
      resolveProxy: async () => 'DIRECT',
      timeoutMs: 2_000,
      redactor: probeRedactor,
    })
    const localProbe = probeResults.find(p => p.target === 'local-host')
    const entProbe = probeResults.find(p => p.target === 'enterprise-server')
    const updateProbe = probeResults.find(p => p.target === 'update-feed')
    const deadProbe = probeResults.find(p => p.target === 'plugin-registry')
    assert.equal(localProbe?.ok, true)
    assert.equal(localProbe?.httpStatus, 200)
    assert.equal(localProbe?.requestId, SECRET_REQUEST_ID)
    assert.equal(localProbe?.proxyResolved, 'DIRECT')
    assert.equal(entProbe?.ok, true, '404 on /healthz falls back to /v1/discovery')
    assert.equal(entProbe?.requestId, 'req-fallback-002')
    assert.equal(updateProbe?.ok, false)
    assert.equal(updateProbe?.httpStatus, 503)
    assert.equal(deadProbe?.ok, false)
    assert.ok(typeof deadProbe?.errorCode === 'string' && deadProbe.errorCode.length > 0)

    // Localhost auth rejection (401/403/405) confirms the host is reachable when acceptAuthStatus is enabled
    const authOnlyProbe = await runConnectivityProbes({
      targets: [{ target: 'local-host', url: `${baseUrl}/auth-only`, method: 'HEAD', acceptAuthStatus: true }],
      timeoutMs: 2_000,
      redactor: probeRedactor,
    })
    assert.equal(authOnlyProbe[0]?.ok, true, 'loopback 401 must count as reachable with acceptAuthStatus')
    assert.equal(authOnlyProbe[0]?.httpStatus, 401)

    // Proxied targets skip local DNS short-circuit; direct targets record dnsErrorCode while still attempting fetch
    const proxyProbe = await runConnectivityProbes({
      targets: [{ target: 'update-feed', url: 'https://nonexistent.invalid.test/healthz', method: 'HEAD' }],
      resolveProxy: async () => 'PROXY 127.0.0.1:8080',
      fetchImpl: async () => new Response(null, { status: 200, headers: { 'x-request-id': SECRET_REQUEST_ID } }),
      includeRequestId: false,
      timeoutMs: 2_000,
      redactor: probeRedactor,
    })
    assert.equal(proxyProbe[0]?.ok, true, 'proxy probe must not short-circuit on DNS')
    assert.equal(proxyProbe[0]?.dnsErrorCode, undefined, 'proxy probe skips local DNS lookup')
    assert.equal(proxyProbe[0]?.requestId, undefined, 'includeRequestId=false strips probe requestId')

    // Real local UDP DNS stand-in returning RFC 1035 RCODE=3 (NXDOMAIN) so Fake-IP / ISP hijacking cannot mask DNS failure probes.
    const { createSocket } = await import('node:dgram')
    const { Resolver } = await import('node:dns/promises')
    const nxdomainDns = createSocket('udp4')
    nxdomainDns.on('message', (msg, rinfo) => {
      if (msg.length < 12) return
      const reply = Buffer.from(msg)
      // QR=1 (response), RD preserved, RA=1, RCODE=3 (NXDOMAIN)
      reply[2] = 0x81
      reply[3] = 0x83
      nxdomainDns.send(reply, rinfo.port, rinfo.address)
    })
    await new Promise((resolveListen) => nxdomainDns.bind(0, '127.0.0.1', resolveListen))
    let directDnsFailProbe
    try {
      const resolver = new Resolver()
      resolver.setServers([`127.0.0.1:${String(nxdomainDns.address().port)}`])
      directDnsFailProbe = await runConnectivityProbes({
        targets: [{ target: 'update-feed', url: 'https://nonexistent.invalid/healthz', method: 'HEAD' }],
        resolveProxy: async () => 'DIRECT',
        lookupImpl: (hostname) => resolver.resolve4(hostname),
        fetchImpl: async () => new Response(null, { status: 200 }),
        timeoutMs: 2_000,
        redactor: probeRedactor,
      })
    } finally {
      await new Promise((resolveClose) => nxdomainDns.close(resolveClose))
    }
    assert.equal(directDnsFailProbe[0]?.ok, true, 'direct probe still attempts fetch after DNS error')
    assert.ok(typeof directDnsFailProbe[0]?.dnsErrorCode === 'string' && directDnsFailProbe[0].dnsErrorCode.length > 0)

    // 2. Ring buffer eviction, rotation, slow op recording, and event loop monitor
    recorder.markMilestone('before_boot_start', 10)
    recorder.markMilestone('main_window_shown', 420)
    recorder.noteHostSpawn()
    recorder.noteRequestId(SECRET_REQUEST_ID)
    for (let i = 0; i < 8; i += 1) {
      recorder.record({
        category: i === 7 ? 'error' : 'network',
        level: i === 7 ? 'error' : 'info',
        code: `ev_${String(i)}`,
        message: i === 7
          ? `failed with ${SECRET_DSMATRIX} ${SECRET_OPENAI} ${SECRET_JWT} ${SECRET_BEARER} ${SECRET_PEM} http://alice:${SECRET_PROXY_PASS}@${SECRET_PRIVATE_IP}:8080/api?token=${SECRET_TOKEN_PARAM} user=${SECRET_USER_NAME} email=${SECRET_EMAIL} host=${SECRET_HOSTNAME} C:\\Users\\${SECRET_WIN_USER}\\secret /Users/${SECRET_MAC_USER}/doc`
          : `event ${String(i)} padding ${'x'.repeat(80)}`,
        durationMs: i === 7 ? 650 : 20,
      })
      if (i === 3) {
        await recorder.flush()
      }
    }
    recorder.recordSync({
      at: new Date().toISOString(),
      trigger: 'manual',
      outcome: 'failed',
      durationMs: 320,
      revision: 12,
      httpStatus: 502,
      errorCode: `upstream_fail_${SECRET_PRIVATE_IP}`,
      problemCount: 1,
    })
    await new Promise((r) => setTimeout(r, 40))
    await recorder.flush()

    assert.equal(recorder.getEvents().length, 5, 'ring buffer enforces maxEvents cap')
    assert.ok(recorder.getLogFilePaths().length >= 2, 'diagnostics.jsonl rotates to diagnostics.prev.jsonl')
    assert.ok(recorder.getSlowOperations().length >= 1, 'slow operations above threshold are captured')
    const elDelay = recorder.getEventLoopDelayMs()
    assert.ok(elDelay !== undefined && elDelay.max >= 0, 'event loop monitor reports valid delay stats')

    // 3. Build rich fixture directories with sensitive data
    const clientHome = join(tempRoot, 'client-home')
    const dshHome = join(clientHome, 'enterprise', 'dsh')
    const kbDir = join(dshHome, 'knowledge')
    const crashDir = join(tempRoot, 'crashes')
    const opsDir = join(tempRoot, 'plugin-ops')
    const secAuditDir = join(clientHome, 'security-audit')
    mkdirSync(join(kbDir, '.objects'), { recursive: true })
    mkdirSync(crashDir, { recursive: true })
    mkdirSync(opsDir, { recursive: true })
    mkdirSync(secAuditDir, { recursive: true })
    writeFileSync(
      join(secAuditDir, '2026-12-30.jsonl'),
      `${JSON.stringify({
        eventId: 'sec_diag_001',
        at: '2026-12-30T10:00:00.000Z',
        action: 'security.blocked',
        source: 'personal-soft',
        ruleId: 'builtin.ssh.dir',
        category: 'file',
        tool: 'read',
        note: `blocked /Users/${SECRET_MAC_USER}/.ssh/id_rsa with ${SECRET_DSMATRIX}`,
      })}\n${JSON.stringify({
        at: '2026-12-30T10:05:00.000Z',
        action: 'toString',
        ruleId: 'malformed',
      })}\n`,
    )
    // Symlinked audit file, directory ending with .jsonl, and single-line >64KB secret must be safely excluded/dropped.
    const symlinkTarget = join(tempRoot, 'outside-secret.txt')
    writeFileSync(symlinkTarget, `SYMLINK_SECRET=${SECRET_DSMATRIX}\n`)
    mkdirSync(join(secAuditDir, '2026-12-29.jsonl'), { recursive: true })
    writeFileSync(join(secAuditDir, '2026-12-28.jsonl'), `sk-dsmatrix-${'A'.repeat(70 * 1024)}`)
    const symlinkPath = join(secAuditDir, '2026-12-31.jsonl')
    try {
      symlinkSync(symlinkTarget, symlinkPath)
    } catch (error) {
      if (process.platform !== 'win32' || error?.code !== 'EPERM') throw error
      // Unprivileged Windows environments without Developer Mode cannot create file symlinks; a junction still triggers lstat().isSymbolicLink().
      const symlinkDirTarget = join(tempRoot, 'outside-secret-dir')
      mkdirSync(symlinkDirTarget, { recursive: true })
      symlinkSync(symlinkDirTarget, symlinkPath, 'junction')
    }

    writeFileSync(join(kbDir, '.desired-spaces.json'), JSON.stringify({
      version: 1,
      spaces: [{ id: 'kbs_secret_1', slug: SECRET_KB_SLUG, name: SECRET_KB_SPACE }],
    }))
    writeFileSync(join(kbDir, '.ledger.json'), JSON.stringify({
      version: 1,
      spaces: {
        kbs_secret_1: {
          id: 'kbs_secret_1',
          slug: SECRET_KB_SLUG,
          manifestRevision: 7,
          manifestHash: 'a'.repeat(64),
          files: {
            [SECRET_KB_FILE]: { id: 'f1', relPath: SECRET_KB_FILE, version: 1, sha256: 'b'.repeat(64), sizeBytes: 1234, mtimeMs: 1, mimeType: 'application/pdf' },
          },
          pendingDeletes: ['old-secret.docx'],
        },
      },
    }))
    writeFileSync(join(kbDir, '.objects', 'obj1'), 'x'.repeat(2048))
    writeFileSync(join(dshHome, '.dsmatrix-denials.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), tool: 'bash' })}\n`)
    writeFileSync(
      join(crashDir, 'crash-2026-12-23T01-00-00-000Z-host.log'),
      `source: host\nError: boom ${SECRET_DSMATRIX} path=/Users/${SECRET_MAC_USER}/.dsh token=${SECRET_TOKEN_PARAM}\n${SECRET_PEM}\n`,
    )
    writeFileSync(
      join(crashDir, 'crash-2026-12-23T02-00-00-000Z-main.log'),
      `source: main\n${SECRET_PEM_TRUNC_TAIL}\n`,
    )
    writeFileSync(
      join(crashDir, 'crash-2026-12-23T03-00-00-000Z-renderer.log'),
      `source: renderer\n${SECRET_PEM_TRUNC_HEAD}\n`,
    )
    recorder.record({
      category: 'error',
      level: 'error',
      code: 'truncated_pem_event',
      message: `leaked ${SECRET_PEM_TRUNC_TAIL}`,
    })
    writeFileSync(
      join(opsDir, 'operations.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), action: 'install', target: `http://user:${SECRET_PROXY_PASS}@${SECRET_PRIVATE_IP}/pkg?token=${SECRET_TOKEN_PARAM}`, ok: false, durationMs: 450, code: 'ERR_404' })}\n`,
    )

    const commonInput = {
      includeProbes: true,
      desktopVersion: '2.0.9',
      dshVersion: '0.1.0',
      electronVersion: '44.7.0',
      chromeVersion: '132.0.0',
      packaged: false,
      locale: 'zh-CN',
      mode: 'enterprise',
      clientHome,
      dshHome,
      dshHomeOverridden: false,
      managedDir: join(tempRoot, 'managed'),
      userHome: tempRoot,
      tmpDir: tmpdir(),
      osHostname: SECRET_HOSTNAME,
      enterpriseServerOrigin: SECRET_ENT_ORIGIN,
      knownUserStrings: [SECRET_USER_NAME, SECRET_EMAIL],
      hostPid: process.pid,
      enterpriseDiagnostics: {
        mode: 'server',
        organization: 'SecretOrg',
        user: SECRET_USER_NAME,
        deviceId: 'dev-1234567890abcdef',
        server: SECRET_ENT_ORIGIN,
        dshHome,
        revision: 12,
        offline: true,
        credentialProtection: 'os',
        problems: [`fetch failed http://user:${SECRET_PROXY_PASS}@${SECRET_PRIVATE_IP}:8080/?token=${SECRET_TOKEN_PARAM}`],
      },
      agentRuntime: {
        python: { kind: 'local', version: '3.12.0', path: `C:\\Users\\${SECRET_WIN_USER}\\Python\\python.exe` },
        officeLibraries: 'ready',
      },
      network: {
        proxyMode: 'custom',
        proxyUrl: `http://alice:${SECRET_PROXY_PASS}@${SECRET_PRIVATE_IP}:8080`,
        resolvedSystemProxy: `PROXY ${SECRET_PRIVATE_IP}:8080`,
        proxyRestartRequired: false,
        pluginRegistryMode: 'custom',
        pluginRegistryUrl: `https://${SECRET_INTERNAL_HOST}/npm/?token=${SECRET_TOKEN_PARAM}`,
        pluginRegistryRestartRequired: true,
        tlsCaConfigured: true,
        tlsCaSource: 'server',
      },
      updater: { phase: 'error', failure: 'check', error: `timeout ${SECRET_EMAIL}` },
      probeTargets: [{ target: 'local-host', url: `${baseUrl}/healthz`, method: 'GET' }],
      resolveProxy: async () => 'DIRECT',
      getAppMetrics: () => [{ type: 'Browser', pid: process.pid, workingSetKb: 102400, cpuPercent: 1.5 }],
      crashLogsDir: crashDir,
      pluginOperationsDir: opsDir,
      recorder,
      env: {
        HTTP_PROXY: `http://alice:${SECRET_PROXY_PASS}@${SECRET_PRIVATE_IP}:3128`,
        MY_SUPER_SECRET_ENV: 'never_emit_this_env_value',
      },
    }

    const alwaysForbidden = [
      SECRET_DSMATRIX,
      SECRET_OPENAI,
      SECRET_JWT,
      'supersecrettoken987654321',
      'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBK',
      SECRET_PEM_TRUNC_TAIL_BODY,
      SECRET_PEM_TRUNC_HEAD_BODY,
      SECRET_PROXY_PASS,
      SECRET_TOKEN_PARAM,
      SECRET_USER_NAME,
      SECRET_EMAIL,
      SECRET_HOSTNAME,
      SECRET_KB_SPACE,
      SECRET_KB_SLUG,
      SECRET_KB_FILE,
      'old-secret.docx',
      SECRET_WIN_USER,
      SECRET_MAC_USER,
      'never_emit_this_env_value',
    ]

    // 4. Anonymous mode: zero leakage + private host / enterprise origin masked
    const anonBundle = await collectDiagnostics({ ...commonInput, privacyLevel: 'anonymous' })
    const anonZip = buildDiagnosticsZipBundle(anonBundle)
    const anonParsed = await parseSkillZip(anonZip, inflateBounded, { fallbackName: 'diag' })
    assert.equal(anonParsed.fatalError, undefined, `anonymous zip must parse cleanly: ${String(anonParsed.fatalError)}`)
    assert.ok('summary.md' in anonParsed.files)
    assert.ok('snapshot.json' in anonParsed.files)
    assert.ok('timeline.jsonl' in anonParsed.files)
    assert.ok('connectivity.json' in anonParsed.files)
    assert.ok('redaction-report.json' in anonParsed.files)
    assert.ok(Object.keys(anonParsed.files).some(k => k.startsWith('logs/crash-')))
    assert.ok('logs/plugin-operations.jsonl' in anonParsed.files)
    assert.ok('logs/security-audit/2026-12-30.jsonl' in anonParsed.files, 'diagnostics zip must include security-audit JSONL logs')
    assert.equal('logs/security-audit/2026-12-31.jsonl' in anonParsed.files, false, 'symlinked audit log must be skipped')
    assert.equal('logs/security-audit/2026-12-29.jsonl' in anonParsed.files, false, 'directory ending with .jsonl must be skipped')
    assert.equal('logs/security-audit/2026-12-28.jsonl' in anonParsed.files, false, 'truncated single-line >64KB tail must be dropped')
    assert.equal(anonBundle.snapshot.securityAudit?.eventCount, 2)
    assert.equal(anonBundle.snapshot.securityAudit?.latestEventId, undefined, 'newer record without eventId must clear stale latestEventId')
    assert.equal(anonBundle.snapshot.securityAudit?.byAction['security.blocked'], 1)
    assert.equal(anonBundle.snapshot.securityAudit?.byAction['unknown'], 1, 'prototype/invalid action names must bucket into unknown')
    assert.equal(Object.hasOwn(anonBundle.snapshot.securityAudit?.byAction ?? {}, 'toString'), false)
    assert.equal(anonBundle.summaryMarkdown.includes('sec_diag_001'), false)

    const anonAllText = [anonBundle.summaryMarkdown, ...Object.values(anonParsed.files)].join('\n')
    for (const secret of alwaysForbidden) {
      assert.equal(anonAllText.includes(secret), false, `anonymous diagnostics leaked forbidden token: ${secret}`)
    }
    assert.equal(anonAllText.includes(SECRET_PRIVATE_IP), false, 'anonymous mode masks RFC1918 private IPs')
    assert.equal(anonAllText.includes(SECRET_INTERNAL_HOST), false, 'anonymous mode masks enterprise internal host')
    assert.equal(anonAllText.includes('SecretOrg'), false, 'anonymous mode masks organisation name')
    assert.equal(anonAllText.includes(SECRET_REQUEST_ID), false, 'anonymous mode strips request IDs everywhere')
    assert.equal(anonBundle.snapshot.lastRequestId, undefined)
    assert.ok(anonBundle.snapshot.redaction.totalRedactions > 0, 'redaction report counts applied redactions')
    assert.equal(anonBundle.snapshot.knowledge.spaces.length, 1)
    assert.match(anonBundle.snapshot.knowledge.spaces[0]?.idHash ?? '', /^space#[0-9a-f]{8}$/u)
    assert.equal(anonBundle.snapshot.knowledge.objectsBytes, 2048, 'single-pass knowledge scan reports exact .objects byte count')
    assert.ok(typeof anonBundle.snapshot.performance.disk.subdirsMb.knowledge === 'number', 'disk subdirsMb reuses knowledge scan result')

    const parsedRedaction = JSON.parse(anonParsed.files['redaction-report.json'])
    assert.ok(parsedRedaction.totalRedactions > 0)

    // 5. Enterprise IT mode: secrets still zero-leak, server host & request ID retained
    const itBundle = await collectDiagnostics({ ...commonInput, privacyLevel: 'enterprise-it' })
    const itZip = buildDiagnosticsZipBundle(itBundle)
    const itParsed = await parseSkillZip(itZip, inflateBounded, { fallbackName: 'diag-it' })
    assert.equal(itParsed.fatalError, undefined)
    const itAllText = [itBundle.summaryMarkdown, ...Object.values(itParsed.files)].join('\n')
    for (const secret of alwaysForbidden) {
      assert.equal(itAllText.includes(secret), false, `enterprise-it diagnostics leaked forbidden token: ${secret}`)
    }
    assert.ok(itAllText.includes(SECRET_INTERNAL_HOST), 'enterprise-it mode retains enterprise server host')
    assert.ok(itAllText.includes(SECRET_REQUEST_ID), 'enterprise-it mode retains X-Request-Id')
    assert.equal(itBundle.snapshot.enterprise?.deviceId, 'dev-12345678')

    // Non-zh locales produce English health highlights, summary markdown, and excluded notices
    const enBundle = await collectDiagnostics({ ...commonInput, locale: 'en-US', privacyLevel: 'anonymous' })
    assert.equal(/[\u4e00-\u9fff]/u.test(enBundle.summaryMarkdown), false, 'en-US markdown summary contains no Chinese text')
    assert.equal(/[\u4e00-\u9fff]/u.test(enBundle.snapshot.health.highlights.join(' ')), false, 'en-US health highlights contain no Chinese text')
    assert.equal(/[\u4e00-\u9fff]/u.test(enBundle.snapshot.redaction.excludedDataNotice.join(' ')), false, 'en-US excludedDataNotice contains no Chinese text')

    // Host exit clears hostUptimeSeconds and records lastHostExit
    const lifecycleRecorder = new DiagnosticsRecorder({ enableEventLoopMonitor: false })
    try {
      lifecycleRecorder.noteHostSpawn()
      assert.ok(lifecycleRecorder.getHostUptimeSeconds() !== undefined)
      lifecycleRecorder.noteHostExit({ code: 1, signal: 'SIGKILL', reason: 'host' })
      assert.equal(lifecycleRecorder.getHostUptimeSeconds(), undefined, 'hostUptimeSeconds clears after exit')
      const exitInfo = lifecycleRecorder.getLastHostExit()
      assert.equal(exitInfo?.code, 1)
      assert.equal(exitInfo?.signal, 'SIGKILL')
      assert.equal(exitInfo?.reason, 'host')
    } finally {
      lifecycleRecorder.dispose()
    }

    // Anonymous URL host redaction masks private IPv6 literals without altering public domains starting with fc/fd
    const ipRedactor = createRedactor({ privacyLevel: 'anonymous', userHome: tempRoot })
    assert.equal(ipRedactor.redactUrlHost('https://fda.gov/test'), 'https://fda.gov')
    assert.equal(ipRedactor.redactUrlHost('https://fc2.com/video'), 'https://fc2.com')
    assert.equal(ipRedactor.redactUrlHost('https://facebook.com'), 'https://facebook.com')
    assert.equal(ipRedactor.redactUrlHost('http://[fd12:3456::1]:8080/healthz'), 'http://<PRIVATE_IP>:8080')
    assert.equal(ipRedactor.redactUrlHost('http://[::ffff:10.0.0.1]:8080/healthz'), 'http://<PRIVATE_IP>:8080')

    // 6. ZIP maxTotalBytes truncation guard
    const cappedZip = createDeflatedZip([
      { name: 'small.txt', data: 'hello world' },
      { name: 'logs/huge.txt', data: randomBytes(600).toString('hex') },
    ], { maxTotalBytes: 600 })
    assert.ok(cappedZip.byteLength <= 600, `capped zip must stay within maxTotalBytes (got ${String(cappedZip.byteLength)})`)
    const cappedParsed = await parseSkillZip(cappedZip, inflateBounded, { fallbackName: 'capped' })
    assert.equal(cappedParsed.fatalError, undefined)
    assert.ok('small.txt' in cappedParsed.files)
    assert.equal('logs/huge.txt' in cappedParsed.files, false, 'oversized entry is omitted under bundle cap')
    assert.ok('logs/_truncated.txt' in cappedParsed.files, 'truncation notice is added')

    // Verify log file on disk also scrubbed secrets
    const diskLog = readFileSync(join(tempRoot, 'logs', 'diagnostics.jsonl'), 'utf8')
    assert.equal(diskLog.includes(SECRET_DSMATRIX), false)
    assert.equal(diskLog.includes(SECRET_PROXY_PASS), false)
    assert.equal(diskLog.includes(SECRET_TOKEN_PARAM), false)
    assert.equal(diskLog.includes(SECRET_PEM_TRUNC_TAIL_BODY), false, 'disk diagnostics.jsonl scrubs truncated PEM keys')

    // Knowledge .objects scan uses an independent entry budget so large checkouts never starve objectsBytes
    const bigKbDir = join(tempRoot, 'big-kb')
    mkdirSync(join(bigKbDir, '.objects'), { recursive: true })
    mkdirSync(join(bigKbDir, 'z-checkout'), { recursive: true })
    writeFileSync(join(bigKbDir, '.objects', 'blob1'), 'b'.repeat(2048))
    for (let i = 0; i < 25; i += 1) {
      writeFileSync(join(bigKbDir, 'z-checkout', `file-${String(i)}.md`), 'c'.repeat(128))
    }
    const bigKbScan = await scanKnowledgeDirBytes(bigKbDir, 10)
    assert.equal(bigKbScan.objectsBytes, 2048, '.objects bytes remain exact even when checkout exceeds maxEntries')
    assert.ok(bigKbScan.totalBytes > 2048, 'totalBytes includes both .objects and scanned checkout entries')

    // Oversized single flush batch splits across rotations so active log stays within maxLogFileBytes
    const splitLogPath = join(tempRoot, 'split-logs', 'diagnostics.jsonl')
    const splitPrevPath = join(tempRoot, 'split-logs', 'diagnostics.prev.jsonl')
    const splitRecorder = new DiagnosticsRecorder({ logFilePath: splitLogPath, maxLogFileBytes: 400, flushIntervalMs: 10_000, enableEventLoopMonitor: false })
    for (let i = 0; i < 10; i += 1) {
      splitRecorder.record({ category: 'lifecycle', level: 'info', code: `split_${String(i)}`, message: 'p'.repeat(90) })
    }
    await splitRecorder.flush()
    assert.ok(statSync(splitPrevPath).size <= 400, 'rotated prev file respects maxLogFileBytes')
    assert.ok(statSync(splitLogPath).size <= 400, 'active log file respects maxLogFileBytes after single oversized flush')
    splitRecorder.dispose()

    // Failed log writes re-queue pending lines and surface a warning in snapshot health
    const blockingFile = join(tempRoot, 'not-a-directory')
    writeFileSync(blockingFile, 'blocker')
    const failRecorder = new DiagnosticsRecorder({ logFilePath: join(blockingFile, 'diagnostics.jsonl'), flushIntervalMs: 10_000, enableEventLoopMonitor: false })
    failRecorder.record({ category: 'error', level: 'error', code: 'write_fail_probe', message: 'should requeue' })
    await failRecorder.flush()
    const failHealth = failRecorder.getLogHealth()
    assert.ok(typeof failHealth.lastWriteError === 'string' && failHealth.lastWriteError.length > 0, 'failed write records lastWriteError')
    assert.ok(failHealth.pendingLines >= 1, 'failed write re-queues unwritten lines')
    const failBundle = await collectDiagnostics({ ...commonInput, locale: 'en-US', recorder: failRecorder, includeProbes: false })
    assert.ok(failBundle.snapshot.health.highlights.some(h => h.toLowerCase().includes('log write failed')), 'snapshot health surfaces log write failure')
    failRecorder.dispose()

    // dispose() flushes pending lines synchronously before exiting
    const syncDisposePath = join(tempRoot, 'dispose-logs', 'diagnostics.jsonl')
    const disposeRecorder = new DiagnosticsRecorder({ logFilePath: syncDisposePath, flushIntervalMs: 60_000, enableEventLoopMonitor: false })
    disposeRecorder.record({ category: 'error', level: 'error', code: 'final_event', message: 'persisted on dispose' })
    disposeRecorder.dispose()
    const disposedContent = readFileSync(syncDisposePath, 'utf8')
    assert.ok(disposedContent.includes('persisted on dispose'), 'dispose synchronously flushes pending log lines')

    // M4-1: kb-dsmatrix-*, compound keys/KVs, colonless PAT/socks5/git+https URLs, and URL fragments
    const m4Redactor = createRedactor({ privacyLevel: 'anonymous', userHome: tempRoot })
    const kbToken = 'kb-dsmatrix-998877665544'
    const patToken = 'ghp_SuperSecretPatToken123456'
    const customApiKey = 'corp-custom-deepseek-key-987654'
    const fragSecret = 'fragSecretJoinKey999'
    const fragAccess = 'fragAccessTok888'
    const compositeText = [
      `token leak ${kbToken}`,
      `DSMATRIX_KB_TOKEN=${kbToken}`,
      `DEEPSEEK_API_KEY=${customApiKey}`,
      `https://${patToken}@git.corp/org/plugin.git`,
      `git+https://${patToken}@git.corp/org/plugin.git`,
      `socks5://alice:${SECRET_PROXY_PASS}@proxy.corp:1080`,
      `https://join.example/#key=${fragSecret}&access_token=${fragAccess}`,
    ].join('\n')
    const redactedComposite = m4Redactor.redactString(compositeText)
    for (const secret of [kbToken, patToken, customApiKey, SECRET_PROXY_PASS, fragSecret, fragAccess]) {
      assert.equal(redactedComposite.includes(secret), false, `redactor must scrub ${secret}`)
    }
    const redactedObj = m4Redactor.redactRecord({
      DSMATRIX_KB_TOKEN: 'raw-kb-val',
      OPENAI_API_KEY: 'raw-openai-val',
      proxyPassword: 'raw-proxy-pass',
      'x-api-key': 'raw-header-key',
      safeField: 'safe-value',
    })
    assert.equal(redactedObj.DSMATRIX_KB_TOKEN, '<REDACTED_SECRET>')
    assert.equal(redactedObj.OPENAI_API_KEY, '<REDACTED_SECRET>')
    assert.equal(redactedObj.proxyPassword, '<REDACTED_SECRET>')
    assert.equal(redactedObj['x-api-key'], '<REDACTED_SECRET>')
    assert.equal(redactedObj.safeField, 'safe-value')

    // M4-7: non-.jsonl rotation, meta disk redaction, and async close()
    const nonJsonlPath = join(tempRoot, 'non-jsonl', 'diagnostics.log')
    const nonJsonlPrevPath = `${nonJsonlPath}.prev`
    const metaRecorder = new DiagnosticsRecorder({
      logFilePath: nonJsonlPath,
      maxLogFileBytes: 350,
      flushIntervalMs: 10_000,
      enableEventLoopMonitor: false,
    })
    for (let i = 0; i < 6; i += 1) {
      metaRecorder.record({
        category: 'network',
        level: 'warn',
        code: `meta_${String(i)}`,
        message: `sync failed ${kbToken} https://${patToken}@git.corp/repo.git #key=${fragSecret} ` + 'x'.repeat(60),
        meta: {
          DSMATRIX_KB_TOKEN: 'meta-raw-kb-secret',
          note: `inline ${kbToken}`,
          count: i,
        },
      })
    }
    await metaRecorder.close()
    assert.ok(statSync(nonJsonlPath).size > 0, 'non-.jsonl active log file must not be deleted on rotation')
    assert.ok(statSync(nonJsonlPrevPath).size > 0, 'non-.jsonl log rotates to .prev file')
    const metaDiskContent = readFileSync(nonJsonlPrevPath, 'utf8') + '\n' + readFileSync(nonJsonlPath, 'utf8')
    for (const secret of [kbToken, patToken, fragSecret, 'meta-raw-kb-secret']) {
      assert.equal(metaDiskContent.includes(secret), false, `disk log must not contain ${secret}`)
    }

    // M4-6: collector passes input.env to readLinuxSandboxFallbackStatus & index re-exports linux-sandbox helpers
    assert.equal(readLinuxSandboxFallbackStatus({ [LINUX_SANDBOX_FALLBACK_ENV]: 'appimage-userns' }), 'appimage-userns')
    const sandboxBundle = await collectDiagnostics({
      ...commonInput,
      includeProbes: false,
      env: { [LINUX_SANDBOX_FALLBACK_ENV]: 'appimage-userns' },
    })
    assert.equal(sandboxBundle.snapshot.environment.linuxSandboxFallback, 'appimage-userns')
    assert.ok(
      sandboxBundle.snapshot.health.highlights.some(h => h.includes('apparmor_parser')),
      'linux sandbox fallback highlight mentions apparmor_parser',
    )

    // M4-10: ZIP rejects path traversal / NUL bytes; probes omit credentials and ignore non-http(s) fallbackUrl
    assert.throws(() => createDeflatedZip([{ name: '../escape.txt', data: 'bad' }]), /Invalid ZIP entry name/)
    assert.throws(() => createDeflatedZip([{ name: 'logs/bad\0.txt', data: 'bad' }]), /NUL byte/)
    const observedProbeCalls = []
    const fallbackProbeResults = await runConnectivityProbes({
      targets: [
        {
          target: 'enterprise-server',
          url: `http://127.0.0.1:${String(server.address().port)}/not-found`,
          fallbackUrl: 'file:///etc/passwd',
          method: 'GET',
        },
      ],
      fetchImpl: async (url, init) => {
        observedProbeCalls.push({ url: String(url), credentials: init?.credentials })
        return new Response('not found', { status: 404 })
      },
      redactor: m4Redactor,
    })
    assert.equal(observedProbeCalls.length, 1, 'non-http(s) fallbackUrl must not be fetched')
    assert.equal(observedProbeCalls[0]?.credentials, 'omit', 'probes must set credentials: omit')
    assert.equal(fallbackProbeResults[0]?.httpStatus, 404)

    // P0-1: resolveDesktopManagedProbeUrls skips public defaults in enterprise intranet/file modes
    const entServerIntranetUrls = resolveDesktopManagedProbeUrls({
      enterpriseActive: true,
      enterpriseMode: 'server',
      managedUpdateFeedUrl: 'https://dsm.corp.local/v1/client-updates/dsmatrix-latest.json',
      managedPluginRegistry: undefined,
      managedPluginFallbackRegistries: [],
      personalRegistryMode: 'official',
      personalRegistryUrl: 'https://registry.npmjs.org/',
    })
    assert.equal(entServerIntranetUrls.updateFeedUrl, 'https://dsm.corp.local/v1/client-updates/dsmatrix-latest.json')
    assert.equal(entServerIntranetUrls.pluginRegistryUrl, undefined, 'enterprise server mode with locked empty fallbackRegistries must not probe public npmjs')

    const entFileAirgappedUrls = resolveDesktopManagedProbeUrls({
      enterpriseActive: true,
      enterpriseMode: 'file',
      managedUpdateFeedUrl: undefined,
      managedPluginRegistry: undefined,
      managedPluginFallbackRegistries: [],
      personalRegistryMode: 'official',
      personalRegistryUrl: 'https://registry.npmjs.org/',
    })
    assert.equal(entFileAirgappedUrls.updateFeedUrl, undefined, 'enterprise file mode without feedUrl must not probe public downloads.dsmatrix.app')
    assert.equal(entFileAirgappedUrls.pluginRegistryUrl, undefined, 'enterprise file mode with empty fallbackRegistries must not probe public npmjs')

    const entFileManagedUrls = resolveDesktopManagedProbeUrls({
      enterpriseActive: true,
      enterpriseMode: 'file',
      managedUpdateFeedUrl: 'https://updates.corp.local/dsmatrix-latest.json',
      managedPluginRegistry: 'https://npm.corp.local/',
      managedPluginFallbackRegistries: [],
      personalRegistryMode: 'official',
    })
    assert.equal(entFileManagedUrls.updateFeedUrl, 'https://updates.corp.local/dsmatrix-latest.json')
    assert.equal(entFileManagedUrls.pluginRegistryUrl, 'https://npm.corp.local/')

    const entServerColdStartUrls = resolveDesktopManagedProbeUrls({
      enterpriseActive: true,
      enterpriseMode: 'server',
      managedUpdateFeedUrl: undefined,
      managedPluginRegistry: undefined,
      managedPluginFallbackRegistries: undefined,
      personalRegistryMode: 'official',
      personalRegistryUrl: 'https://registry.npmjs.org/',
    })
    assert.equal(entServerColdStartUrls.updateFeedUrl, undefined, 'enterprise server mode before DesiredState sync must not probe public update feed')
    assert.equal(entServerColdStartUrls.pluginRegistryUrl, undefined, 'enterprise server mode before DesiredState sync must not probe public npmjs')

    const personalUrls = resolveDesktopManagedProbeUrls({
      enterpriseActive: false,
      enterpriseMode: undefined,
      managedUpdateFeedUrl: undefined,
      managedPluginRegistry: undefined,
      managedPluginFallbackRegistries: undefined,
      personalRegistryMode: 'custom',
      personalRegistryUrl: 'https://registry.npmmirror.com/',
    })
    assert.equal(personalUrls.updateFeedUrl, 'https://downloads.dsmatrix.app/desktop/dsmatrix-latest.json', 'personal mode keeps default update feed probe')
    assert.equal(personalUrls.pluginRegistryUrl, 'https://registry.npmmirror.com/')

    // BUG-6: concurrent flushSync() interleaved with writeBatchAsync() preserves all lines and rotation consistency
    const raceLogPath = join(tempRoot, 'race.jsonl')
    const racePrevPath = join(tempRoot, 'race.prev.jsonl')
    const raceRecorder = new DiagnosticsRecorder({
      logFilePath: raceLogPath,
      maxLogFileBytes: 700,
      flushIntervalMs: 0,
      enableEventLoopMonitor: false,
    })
    for (let i = 0; i < 4; i += 1) {
      raceRecorder.record({ category: 'lifecycle', level: 'info', code: `async_${String(i)}`, message: `pad-${'a'.repeat(50)}-${String(i)}` })
      if (i === 1) {
        raceRecorder.record({ category: 'lifecycle', level: 'info', code: 'sync_mid', message: `pad-${'b'.repeat(50)}` })
        raceRecorder.flushSync()
      }
    }
    await raceRecorder.close()
    const raceLines = [
      ...(existsSync(racePrevPath) ? readFileSync(racePrevPath, 'utf8').split('\n').filter(Boolean) : []),
      ...(existsSync(raceLogPath) ? readFileSync(raceLogPath, 'utf8').split('\n').filter(Boolean) : []),
    ]
    const raceCodes = new Set(raceLines.map(line => JSON.parse(line).code))
    for (const expected of ['async_0', 'async_1', 'sync_mid', 'async_2', 'async_3']) {
      assert.ok(raceCodes.has(expected), `concurrent flushSync/async flush must preserve ${expected}`)
    }

    console.log('✓ diagnostics collector, connectivity probes, ring buffer, ZIP cap, and Fail-Closed redaction checks passed')
  } finally {
    recorder.dispose()
    await new Promise((resolveClose) => server.close(resolveClose))
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await main()
}
