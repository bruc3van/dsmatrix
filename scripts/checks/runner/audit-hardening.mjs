import assert from 'node:assert/strict'
import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION, signDocument } from '@dsmatrix/protocol'
import { executeDeviceLeasedRun } from '../../../packages/runner/src/device-executor.ts'
import {
  downloadRunnerRunInputAttachment,
  materializeRunInputAttachments,
  MAX_RUN_INPUT_ATTACHMENT_BYTES,
} from '../../../packages/runner/src/input-attachments.ts'
import {
  encryptVncAuthChallenge,
  startAuthenticatedVncBridge,
  VNC_TICKET_HEADER,
} from '../../../packages/runner/src/vnc-bridge.ts'
import { ROOT_DIR } from './harness.mjs'

function makeVncTicket(secret, tenantId, workspaceId) {
  const payload = {
    v: 1,
    purpose: 'vnc',
    tenantId,
    workspaceId,
    approvalId: 'apr_audit_vnc',
    jti: randomBytes(12).toString('base64url'),
    exp: Date.now() + 60_000,
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(`vnc:${encoded}`).digest('base64url')
  return `${encoded}.${sig}`
}

function makeMaskedFrame(firstByte, payload) {
  const mask = randomBytes(4)
  const len = payload.byteLength
  let hdr
  if (len < 126) {
    hdr = Buffer.alloc(2)
    hdr[0] = firstByte
    hdr[1] = 0x80 | len
  } else {
    hdr = Buffer.alloc(4)
    hdr[0] = firstByte
    hdr[1] = 0x80 | 126
    hdr.writeUInt16BE(len, 2)
  }
  const masked = Buffer.alloc(len)
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i % 4]
  return Buffer.concat([hdr, mask, masked])
}

export function registerRunnerAuditHardeningTests() {
  test('VNC bridge enforces RFC 6455 control frame bounds/RSV/opcodes and RFB 003.008 client handshake', async () => {
    const secret = 's'.repeat(40)
    const password = 'pw-' + randomBytes(6).toString('hex')
    const challenge = Buffer.from('0123456789abcdef', 'ascii')
    const expectedResp = encryptVncAuthChallenge(challenge, password)
    const rfbServer = net.createServer((sock) => {
      sock.on('error', () => undefined)
      let stage = 'ver'
      let buf = Buffer.alloc(0)
      sock.write('RFB 003.008\n')
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        while (true) {
          if (stage === 'ver') {
            if (buf.byteLength < 12) return
            buf = buf.subarray(12)
            sock.write(Buffer.from([1, 2]))
            stage = 'sec'
          } else if (stage === 'sec') {
            if (buf.byteLength < 1) return
            const chosen = buf[0]
            buf = buf.subarray(1)
            if (chosen !== 2) { sock.destroy(); return }
            sock.write(challenge)
            stage = 'auth'
          } else if (stage === 'auth') {
            if (buf.byteLength < 16) return
            const resp = buf.subarray(0, 16)
            buf = buf.subarray(16)
            if (!resp.equals(expectedResp)) { sock.destroy(); return }
            sock.write(Buffer.alloc(4, 0))
            stage = 'ready'
          } else {
            return
          }
        }
      })
    })
    const rfbPort = await new Promise((ok, fail) => {
      rfbServer.once('error', fail)
      rfbServer.listen(0, '127.0.0.1', () => ok(rfbServer.address().port))
    })
    const bridge = await startAuthenticatedVncBridge({
      bindHost: '127.0.0.1',
      port: 0,
      ticketSecret: secret,
      expectedTenantId: 't_vnc',
      expectedWorkspaceId: 'ws_vnc',
      vncHost: '127.0.0.1',
      vncPort: rfbPort,
      getVncPassword: () => password,
      handshakeTimeoutMs: 2_000,
    })

    const sendFrameAfterUpgrade = (frameBuf) => new Promise((resolveOutcome) => {
      const sock = net.connect(bridge.port, '127.0.0.1', () => {
        sock.write([
          'GET / HTTP/1.1',
          `Host: 127.0.0.1:${String(bridge.port)}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          `${VNC_TICKET_HEADER}: ${makeVncTicket(secret, 't_vnc', 'ws_vnc')}`,
          '',
          '',
        ].join('\r\n'))
      })
      let upgraded = false
      let rawHead = Buffer.alloc(0)
      let receivedPong = false
      const guard = setTimeout(() => { sock.destroy(); resolveOutcome({ upgraded, closed: false, receivedPong }) }, 2_000)
      sock.on('data', (chunk) => {
        if (!upgraded) {
          rawHead = Buffer.concat([rawHead, chunk])
          const sepIdx = rawHead.indexOf('\r\n\r\n')
          if (sepIdx !== -1) {
            upgraded = rawHead.subarray(0, sepIdx).toString('latin1').includes('101 Switching Protocols')
            if (upgraded) sock.write(frameBuf)
          }
          return
        }
        // Check whether server ever emits a Pong opcode (0x8a).
        if (chunk.byteLength >= 2 && chunk[0] === 0x8a) receivedPong = true
      })
      sock.once('close', () => { clearTimeout(guard); resolveOutcome({ upgraded, closed: true, receivedPong }) })
      sock.once('error', () => undefined)
    })

    try {
      // 1. Oversized Ping control frame (128 bytes > 125) must close without emitting malformed Pong.
      const bigPing = await sendFrameAfterUpgrade(makeMaskedFrame(0x89, Buffer.alloc(128, 0x41)))
      assert.equal(bigPing.upgraded, true)
      assert.equal(bigPing.closed, true, 'oversized Ping (> 125 bytes) must close connection')
      assert.equal(bigPing.receivedPong, false, 'oversized Ping must never trigger Pong write')

      // 2. Fragmented Ping control frame (fin=0) must close immediately.
      const fragPing = await sendFrameAfterUpgrade(makeMaskedFrame(0x09, Buffer.from('hi')))
      assert.equal(fragPing.upgraded, true)
      assert.equal(fragPing.closed, true, 'fragmented control frame must close connection')

      // 3. Non-zero RSV bit (0xc2 = FIN + RSV1 + Binary) must close immediately.
      const badRsv = await sendFrameAfterUpgrade(makeMaskedFrame(0xc2, Buffer.from('RFB 003.008\n')))
      assert.equal(badRsv.upgraded, true)
      assert.equal(badRsv.closed, true, 'non-zero RSV bits must close connection')

      // 4. Non-RFB-3.8 client handshake must close immediately.
      const badVer = await sendFrameAfterUpgrade(makeMaskedFrame(0x82, Buffer.from('RFB 003.003\n', 'ascii')))
      assert.equal(badVer.upgraded, true)
      assert.equal(badVer.closed, true, 'non-RFB-003.008 client version must close connection')

      // 5. Unsolicited continuation frame (opcode=0x0) without open fragment must close.
      const strayCont = await sendFrameAfterUpgrade(makeMaskedFrame(0x80, Buffer.from('RFB ')))
      assert.equal(strayCont.upgraded, true)
      assert.equal(strayCont.closed, true, 'unsolicited continuation frame must close connection')

      // 6. New data frame interrupting an open fragmented message must close.
      const interruptedFrag = await sendFrameAfterUpgrade(Buffer.concat([
        makeMaskedFrame(0x02, Buffer.from('RFB ')),
        makeMaskedFrame(0x82, Buffer.from('003.008\n')),
      ]))
      assert.equal(interruptedFrag.upgraded, true)
      assert.equal(interruptedFrag.closed, true, 'data frame inside open fragment must close connection')

      // 7. Split RFB 003.008\n (4 + 8 bytes) via valid fragmented WS binary + continuation frames
      //    with an interleaved Ping control frame must succeed and receive Pong + SecurityResult OK.
      const splitResult = await new Promise((resolveOutcome) => {
        const sock = net.connect(bridge.port, '127.0.0.1', () => {
          sock.write([
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${String(bridge.port)}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            `${VNC_TICKET_HEADER}: ${makeVncTicket(secret, 't_vnc', 'ws_vnc')}`,
            '',
            '',
          ].join('\r\n'))
        })
        let upgraded = false
        let rawHead = Buffer.alloc(0)
        let receivedPong = false
        let closedEarly = false
        let sawServerSecTypes = false
        let sentClientVersionEnd = false
        let sentClientSecChoice = false
        let gotSecResultOk = false
        const maybeSendSecChoice = () => {
          if (sawServerSecTypes && sentClientVersionEnd && !sentClientSecChoice && !sock.destroyed) {
            sentClientSecChoice = true
            sock.write(makeMaskedFrame(0x82, Buffer.from([1])))
          }
        }
        const guard = setTimeout(() => { sock.destroy(); resolveOutcome({ upgraded, receivedPong, closedEarly, gotSecResultOk }) }, 1_500)
        sock.on('data', (chunk) => {
          if (!upgraded) {
            rawHead = Buffer.concat([rawHead, chunk])
            const sepIdx = rawHead.indexOf('\r\n\r\n')
            if (sepIdx !== -1) {
              upgraded = rawHead.subarray(0, sepIdx).toString('latin1').includes('101 Switching Protocols')
              if (upgraded) {
                sock.write(makeMaskedFrame(0x02, Buffer.from('RFB ', 'ascii')))
                sock.write(makeMaskedFrame(0x89, Buffer.from('ping', 'ascii')))
                setTimeout(() => {
                  if (!sock.destroyed) {
                    sock.write(makeMaskedFrame(0x80, Buffer.from('003.008\n', 'ascii')))
                    sentClientVersionEnd = true
                    maybeSendSecChoice()
                  }
                }, 20)
              }
            }
            return
          }
          // Inspect WS frames returned by bridge (unmasked server frames).
          if (chunk.includes(Buffer.from([0x8a, 0x04, 0x70, 0x69, 0x6e, 0x67]))) receivedPong = true
          if (!sawServerSecTypes && chunk.includes(Buffer.from([0x82, 0x02, 0x01, 0x01]))) {
            sawServerSecTypes = true
            maybeSendSecChoice()
          }
          if (sentClientSecChoice && chunk.includes(Buffer.from([0x82, 0x04, 0x00, 0x00, 0x00, 0x00]))) {
            gotSecResultOk = true
            clearTimeout(guard)
            sock.destroy()
            resolveOutcome({ upgraded, receivedPong, closedEarly, gotSecResultOk })
          }
        })
        sock.once('close', () => {
          if (!gotSecResultOk) {
            closedEarly = true
            clearTimeout(guard)
            resolveOutcome({ upgraded, receivedPong, closedEarly, gotSecResultOk })
          }
        })
        sock.once('error', () => undefined)
      })
      assert.equal(splitResult.upgraded, true)
      assert.equal(splitResult.receivedPong, true, 'interleaved Ping during fragmented RFB version must receive Pong')
      assert.equal(splitResult.gotSecResultOk, true, 'split RFB 003.008 handshake across fragmented WS frames must complete')
      assert.equal(splitResult.closedEarly, false)

      await new Promise((r) => setTimeout(r, 20))
      assert.equal(bridge.activeConnectionCount(), 0)
    } finally {
      await bridge.close()
      rfbServer.closeAllConnections?.()
      await new Promise((ok) => rfbServer.close(ok))
    }
  })

  test('Device run bridge fences GET /approvals/:id to approvals created by the current run', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-dev-bridge-audit-'))
    const dshHome = join(work, 'dsh-home')
    const workDir = join(work, 'workspace')
    const runRoot = join(work, 'runs')
    const cacheDir = join(work, 'cache')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(runRoot, { recursive: true })
    mkdirSync(cacheDir, { recursive: true })

    // Create a minimal executable Node script acting as `dshBin` that exercises the live run bridge HTTP API.
    const fakeDsh = join(work, process.platform === 'win32' ? 'probe-dsh.cmd' : 'probe-dsh.mjs')
    const probeJs = join(work, 'probe-dsh-impl.mjs')
    writeFileSync(probeJs, [
      "import http from 'node:http'",
      "const socketPath = process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET",
      "const bridgeToken = process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN",
      "const call = (method, path, body) => new Promise((resolve, reject) => {",
      "  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')",
      "  const req = http.request({",
      "    socketPath, method, path,",
      "    headers: {",
      "      authorization: `Bearer ${bridgeToken}`,",
      "      ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.byteLength) } : {}),",
      "    },",
      "  }, (res) => {",
      "    const chunks = []",
      "    res.on('data', (c) => chunks.push(c))",
      "    res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))",
      "  })",
      "  req.once('error', reject)",
      "  if (payload) req.write(payload)",
      "  req.end()",
      "})",
      "const foreignGet = await call('GET', '/approvals/apr_other_run')",
      "if (foreignGet.status !== 403 || foreignGet.json.error !== 'approval_not_owned_by_run') {",
      "  console.error('UNEXPECTED_FOREIGN_GET', foreignGet)",
      "  process.exit(11)",
      "}",
      "const created = await call('POST', '/approvals', { kind: 'confirm', summary: 'own' })",
      "if (created.status !== 201 || created.json.id !== 'apr_own_1') {",
      "  console.error('UNEXPECTED_CREATE', created)",
      "  process.exit(12)",
      "}",
      "const ownGet = await call('GET', '/approvals/apr_own_1')",
      "if (ownGet.status !== 200 || ownGet.json.id !== 'apr_own_1') {",
      "  console.error('UNEXPECTED_OWN_GET', ownGet)",
      "  process.exit(13)",
      "}",
      "const foreignDecide = await call('POST', '/approvals/apr_other_run/decision', { action: 'cancel' })",
      "if (foreignDecide.status !== 403) {",
      "  console.error('UNEXPECTED_FOREIGN_DECIDE', foreignDecide)",
      "  process.exit(14)",
      "}",
      "process.exit(0)",
    ].join('\n'), 'utf8')
    if (process.platform === 'win32') {
      writeFileSync(fakeDsh, `@echo off\r\n"${process.execPath}" "${probeJs}" %*\r\n`, 'utf8')
    } else {
      writeFileSync(fakeDsh, `#!${process.execPath}\nimport './probe-dsh-impl.mjs'\n`, 'utf8')
      chmodSync(fakeDsh, 0o755)
    }

    const signingKey = generateKeyPairSync('ed25519')
    const desiredPayload = {
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 1,
      issuedAt: new Date().toISOString(),
      organization: { id: 't_dev_audit', name: '迪思矩阵科技有限公司' },
      models: {
        providers: {
          gw: { api: 'openai-completions', baseURL: 'http://127.0.0.1:1/llm/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'm1' }] },
        },
        default: { provider: 'gw', model: 'm1' },
      },
    }
    const signedDesiredState = signDocument(desiredPayload, signingKey.privateKey)
    const pubSpki = signingKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const getApprovalCalls = []

    try {
      const res = await executeDeviceLeasedRun({
        run: {
          runId: 'run_bridge_fence_1',
          leaseToken: 'lease_tok_1',
          leaseTtlMs: 30_000,
          prompt: 'probe approval fence',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-run-test',
          signedDesiredState,
        },
        deviceId: 'dev_audit_1',
        serverUrl: 'http://127.0.0.1:1',
        trustedKeys: [{ keyId: signedDesiredState.signature.keyId, publicKey: pubSpki }],
        deviceDshHome: dshHome,
        workDir,
        runRoot,
        skillCacheDir: cacheDir,
        dshBin: fakeDsh,
        builtinPlugins: {
          workbench: join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'),
          enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
        },
        callbacks: {
          heartbeat: async () => ({ ok: true, leaseExpiresAt: Date.now() + 30_000, leaseTtlMs: 30_000, cancel: false }),
          postEvents: async () => ({ accepted: 0, duplicates: 0 }),
          uploadArtifact: async () => ({ ok: true }),
          complete: async () => ({ ok: true }),
          createApproval: async () => ({ id: 'apr_own_1', status: 'pending' }),
          getApproval: async (id) => {
            getApprovalCalls.push(id)
            return { id, status: 'pending' }
          },
          decideApproval: async () => ({ ok: true }),
        },
      })
      assert.equal(res.exitCode, 0, `bridge fence probe failed: ${JSON.stringify(res)}`)
      assert.deepEqual(getApprovalCalls, ['apr_own_1'], 'foreign approval ID must never reach server callback')
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('input-attachments prunes stale dirs symlink-safely and enforces bounded streaming download cap', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-att-audit-'))
    const workDir = join(work, 'workspace')
    const outsideDir = join(work, 'outside-secret')
    mkdirSync(join(workDir, '.im-attachments'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const outsideSentinel = join(outsideDir, 'keep-me.txt')
    writeFileSync(outsideSentinel, 'precious-data', 'utf8')

    // Create 25 stale run dirs; put a symlink to outsideDir inside the oldest stale run dir.
    const baseTimeSec = Math.floor(Date.now() / 1000) - 10_000
    for (let i = 0; i < 25; i += 1) {
      const dir = join(workDir, '.im-attachments', `run_stale_${String(i).padStart(2, '0')}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'a.txt'), 'x', 'utf8')
      if (i === 0) {
        symlinkSync(outsideDir, join(dir, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir')
      }
      const ts = baseTimeSec + i * 10
      utimesSync(dir, ts, ts)
    }

    const content = Buffer.from('hello-attachment', 'utf8')
    const sha = createHash('sha256').update(content).digest('hex')

    // Start real HTTP server that streams > MAX_RUN_INPUT_ATTACHMENT_BYTES via chunked transfer without Content-Length.
    const oversizedServer = createServer((req, res) => {
      req.resume()
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      const chunk = Buffer.alloc(256 * 1024, 0x42)
      let sent = 0
      const target = MAX_RUN_INPUT_ATTACHMENT_BYTES + 512 * 1024
      const push = () => {
        while (sent < target) {
          sent += chunk.byteLength
          if (!res.write(chunk)) {
            res.once('drain', push)
            return
          }
        }
        res.end()
      }
      push()
    })
    const oversizedUrl = await new Promise((ok, fail) => {
      oversizedServer.once('error', fail)
      oversizedServer.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${String(oversizedServer.address().port)}`))
    })

    try {
      const materialized = await materializeRunInputAttachments({
        runId: 'run_fresh_current',
        workDir,
        attachments: [{ id: 'att_1', fileName: 'note.txt', mimeType: 'text/plain', sizeBytes: content.byteLength, sha256: sha }],
        download: async () => content,
      })
      assert.equal(materialized.length, 1)
      assert.equal(existsSync(join(workDir, '.im-attachments', 'run_stale_00')), false, 'oldest stale run dir must be pruned')
      assert.equal(existsSync(outsideSentinel), true, 'symlink target outside workspace must remain completely intact')

      // Verify cleanupRunDirectory removes dangling symlinks and directory symlinks/junctions without touching target files.
      const { cleanupRunDirectory } = await import('../../../packages/runner/src/executor.ts')
      const runCleanDir = join(work, 'run-cleanup-dir')
      mkdirSync(runCleanDir, { recursive: true })
      const runVictimDir = join(work, 'run-cleanup-victim')
      mkdirSync(runVictimDir, { recursive: true })
      const runVictimFile = join(runVictimDir, 'keep.txt')
      writeFileSync(runVictimFile, 'safe-target')
      try {
        symlinkSync(runVictimDir, join(runCleanDir, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir')
      } catch (_dirSymErr) {
        // Skip symlink checks on platforms forbidding directory symlink/junction creation.
      }
      try {
        symlinkSync(join(work, 'non-existent-target'), join(runCleanDir, 'dangling-link'))
      } catch (_danglingSymErr) {
        // Skip symlink checks on platforms forbidding symlink creation.
      }
      cleanupRunDirectory(runCleanDir)
      assert.equal(existsSync(runCleanDir), false, 'cleanupRunDirectory must remove run directory including dangling/dir links')
      assert.equal(readFileSync(runVictimFile, 'utf8'), 'safe-target', 'cleanupRunDirectory must never delete files inside symlink target')

      // Verify cleanupRunDirectory also unlinks a runDir that is itself a dangling symlink.
      const danglingRunRoot = join(work, 'dangling-run-root')
      let createdDanglingRoot = true
      try {
        symlinkSync(join(work, 'missing-run-target'), danglingRunRoot)
      } catch (_rootSymErr) {
        createdDanglingRoot = false
      }
      if (createdDanglingRoot) {
        cleanupRunDirectory(danglingRunRoot)
        assert.throws(() => lstatSync(danglingRunRoot), /ENOENT/u, 'cleanupRunDirectory must remove dangling root symlink')
      }

      const runnerKey = generateKeyPairSync('ed25519')
      const privPem = runnerKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
      await assert.rejects(
        () => downloadRunnerRunInputAttachment({
          serverUrl: oversizedUrl,
          runnerId: 'rn_1',
          privateKeyPem: privPem,
          runId: 'run_1',
          leaseToken: 'lt_1',
          attachmentId: 'att_huge',
          expectedSha256: sha,
          fetchImpl: fetch,
        }),
        /runner_input_attachment_size_out_of_range/u,
        'streaming download exceeding MAX_RUN_INPUT_ATTACHMENT_BYTES must abort early',
      )
    } finally {
      oversizedServer.closeAllConnections?.()
      await new Promise((ok) => oversizedServer.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
