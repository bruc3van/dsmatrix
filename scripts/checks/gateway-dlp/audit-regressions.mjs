import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { flushAudit } from '../../../apps/server/src/audit.ts'
import {
  assertSafeOutboundUrl,
  isCloudMetadataHost,
  isCloudMetadataIp,
  isInternalControlPlaneHost,
  isPrivateHttpAllowedForUrl,
  parseAllowedPrivateHosts,
  safeOutboundFetch,
} from '../../../apps/server/src/outbound-guard.ts'

export async function runGatewayDlpAuditRegressions({
  base,
  gwKey,
  db,
  tenantId,
  reqAdmin,
  secCookie,
  audCookie,
  setNextLlmResponder,
  setNextMcpResponder,
}) {
  const SPLIT_AWS = 'AKIAQ9W8E7R6T5Y4U3I2'
  const SPLIT_GH = 'ghp_SplitSseEventBoundarySecret987654'
  const SPLIT_SK = 'sk-proj-SplitResponsesDeltaSecret123456'
  const SPLIT_FN = 'AKIAZ2X3C4V5B6N7M8L9'
  const SPLIT_BEARER = 'SyntheticBearerBoundaryToken987654'
  const FRAME2_AWS = 'AKIAK8J7H6G5F4D3S2A1'

  // 1. MCP POST SSE & GET SSE cross-event secret splitting (block & redact) + WHATWG SSE delimiters
  assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
    gatewayDlp: { enabled: true, action: 'block', observeResponses: true, ruleOverrides: {} },
    overrides: [],
  }, secCookie)).status, 200)

  setNextMcpResponder((_req, res, parsed) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const p1 = SPLIT_AWS.slice(0, 6)
    const p2 = SPLIT_AWS.slice(6, 13)
    const p3 = SPLIT_AWS.slice(13)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: p1 } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: p2 } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: p3 } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { content: [{ type: 'text', text: 'done' }] } })}\n\n`)
    res.end()
  })
  const mcpSplitBlockRes = await fetch(base + '/mcp/corp-mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 701, method: 'tools/call', params: { name: 'split_sse_block', arguments: {} } }),
  })
  assert.equal(mcpSplitBlockRes.status, 200)
  const mcpSplitBlockBody = await mcpSplitBlockRes.text()
  assert.ok(mcpSplitBlockBody.includes('dlp_blocked'), '3-frame split secret across MCP POST SSE must trigger dlp_blocked')
  assert.equal(mcpSplitBlockBody.includes(SPLIT_AWS.slice(13)), false, 'final split suffix must never reach client in block mode')

  // Raw non-JSON SSE split across `\r\r` / `\r\n\n` delimiters
  setNextMcpResponder((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${SPLIT_AWS.slice(0, 10)}\r\n\ndata: ${SPLIT_AWS.slice(10)}\r\r`)
    res.end()
  })
  const rawSseSplitRes = await fetch(base + '/mcp/corp-mcp', {
    method: 'GET',
    headers: { authorization: 'Bearer ' + gwKey, accept: 'text/event-stream' },
  })
  const rawSseSplitBody = await rawSseSplitRes.text()
  assert.ok(rawSseSplitBody.includes('dlp_blocked'), 'raw SSE split with mixed CR/LF delimiters must block')
  assert.equal(rawSseSplitBody.includes(SPLIT_AWS.slice(10)), false)

  // Redact mode: GET SSE split across two events redacts trailing half cleanly
  assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
    gatewayDlp: { enabled: true, action: 'redact', observeResponses: true, ruleOverrides: {} },
    overrides: [],
  }, secCookie)).status, 200)
  setNextMcpResponder((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: SPLIT_GH.slice(0, 16) } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: SPLIT_GH.slice(16) + ' tail' } })}\n\n`)
    res.end()
  })
  const mcpSplitRedactRes = await fetch(base + '/mcp/corp-mcp', {
    method: 'GET',
    headers: { authorization: 'Bearer ' + gwKey, accept: 'text/event-stream' },
  })
  const mcpSplitRedactBody = await mcpSplitRedactRes.text()
  assert.equal(mcpSplitRedactBody.includes(SPLIT_GH.slice(16)), false, 'split suffix must be redacted in MCP GET SSE')
  assert.match(mcpSplitRedactBody, /\[REDACTED:github-token:[0-9a-f]{8}\]/u)
  assert.ok(mcpSplitRedactBody.includes(' tail'), 'non-secret trailing text after redacted suffix must remain intact')
  for (const frame of mcpSplitRedactBody.split('\n\n').filter(f => f.trim() !== '')) {
    const dataLine = frame.split('\n').find(l => l.startsWith('data:'))
    assert.ok(dataLine !== undefined, 'SSE frame must keep data: line')
    const parsedFrame = JSON.parse(dataLine.slice(5).trim())
    assert.equal(parsedFrame.jsonrpc, '2.0', 'redacted cross-frame SSE payload must remain valid JSON-RPC')
  }

  // Redact mode: escaped quotes + second secret in Frame 2 + prefix-boundary Bearer/Authorization splits all keep valid JSON-RPC
  setNextMcpResponder((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: `p=${SPLIT_AWS.slice(0, 8)}` } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: `${SPLIT_AWS.slice(8)}","k":"${FRAME2_AWS}"}` } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'Bearer ' } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: `${SPLIT_BEARER} ok` } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'Authorization: Bearer ' } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: `${SPLIT_BEARER}` } })}\n\n`)
    res.end()
  })
  const mcpJsonValidRes = await fetch(base + '/mcp/corp-mcp', {
    method: 'GET',
    headers: { authorization: 'Bearer ' + gwKey, accept: 'text/event-stream' },
  })
  const mcpJsonValidBody = await mcpJsonValidRes.text()
  assert.equal(mcpJsonValidBody.includes(SPLIT_AWS.slice(8)), false)
  assert.equal(mcpJsonValidBody.includes(FRAME2_AWS), false)
  assert.equal(mcpJsonValidBody.includes(SPLIT_BEARER), false)
  const parsedFrames = mcpJsonValidBody.split('\n\n').filter(f => f.trim() !== '').map((frame) => {
    const line = frame.split('\n').find(l => l.startsWith('data:'))
    assert.ok(line !== undefined)
    return JSON.parse(line.slice(5).trim())
  })
  assert.equal(parsedFrames.length, 6, 'all 6 redacted SSE frames must parse as valid JSON-RPC')
  assert.ok(parsedFrames[3].params.data.includes(' ok'), 'trailing text after prefix-boundary redacted Bearer must survive')
  assert.equal(parsedFrames[4].params.data, 'Authorization: Bearer ', 'bare Authorization: Bearer prefix must not false-redact')
  assert.match(parsedFrames[5].params.data, /\[REDACTED:(?:http-auth-header|auth-bearer-basic):[0-9a-f]{8}\]/u)

  // 2. MCP fail-closed on spoofed Content-Type params, missing Content-Type binary, disguised binary text/plain, unsupported Content-Encoding
  assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
    gatewayDlp: { enabled: true, action: 'block', observeResponses: true, ruleOverrides: {} },
    overrides: [],
  }, secCookie)).status, 200)

  // Empty 202 Accepted / 204 No Content notification responses without Content-Type must NOT be falsely blocked in enforce mode
  for (const [status, extraHdrs] of [[202, {}], [204, {}], [204, { 'content-encoding': 'zstd' }]]) {
    setNextMcpResponder((_req, res) => {
      res.writeHead(status, extraHdrs)
      res.end()
    })
    const notifRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(notifRes.status, status, `empty ${String(status)} notification without Content-Type must pass through`)
    await notifRes.text()
  }

  const failClosedCases = [
    ['spoofed json param on octet-stream', { 'content-type': 'application/octet-stream; profile="application/json"' }, Buffer.from([0x00, 0x01, 0x02, 0xff])],
    ['spoofed sse param on octet-stream', { 'content-type': 'application/octet-stream; x="text/event-stream"' }, Buffer.from([0x00, 0x01, 0x02, 0xff])],
    ['missing content-type with non-json binary', {}, Buffer.from([0x00, 0xfe, 0xff, 0x10])],
    ['disguised binary bytes under text/plain', { 'content-type': 'text/plain; charset=utf-8' }, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe])],
    ['unsupported content-encoding zstd', { 'content-type': 'application/json', 'content-encoding': 'zstd' }, Buffer.from('{"ok":true}')],
  ]
  for (let i = 0; i < failClosedCases.length; i += 1) {
    const [label, hdrs, bodyBuf] = failClosedCases[i]
    setNextMcpResponder((_req, res) => {
      res.writeHead(200, hdrs)
      res.end(bodyBuf)
    })
    const res = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 710 + i, method: 'tools/call', params: { name: `fc_${String(i)}`, arguments: {} } }),
    })
    assert.equal(res.status, 400, `${label} must fail closed with 400`)
    assert.equal(res.headers.get('x-dsmatrix-mcp-refused'), 'dlp_unsupported_content_type', `${label} must set dlp_unsupported_content_type`)
  }

  // 3. Model proxy SSE boundary splits: stream=false returning SSE, Responses CR/CRLF chunk splits + content_index, legacy function_call delta
  assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
    gatewayDlp: { enabled: true, action: 'audit', observeResponses: true, ruleOverrides: {} },
    overrides: [],
  }, secCookie)).status, 200)
  const obsStart = Date.now()

  // (a) Responses API SSE with CRLF split across TCP chunks & interleaved content_index
  setNextLlmResponder((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const f1 = `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', content_index: 0, delta: SPLIT_SK.slice(0, 15) })}\r`
    const f2 = `\n\r\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', content_index: 1, delta: 'INTERLEAVED_PART' })}\r`
    const f3 = `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', content_index: 0, delta: SPLIT_SK.slice(15) })}\r\n\r\ndata: [DONE]\r\n\r\n`
    res.write(f1, () => {
      res.write(f2, () => {
        res.write(f3)
        res.end()
      })
    })
  })
  const respSplitRes = await fetch(base + '/llm/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', stream: true, input: 'split delta test' }),
  })
  assert.equal(respSplitRes.status, 200)
  await respSplitRes.text()

  // (b) Request omitted stream:true, upstream still returns text/event-stream with legacy function_call split across two events
  setNextLlmResponder((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { function_call: { arguments: '{"k":"' + SPLIT_FN.slice(0, 9) } } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { function_call: { arguments: SPLIT_FN.slice(9) + '"}' } } }] })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  })
  const unstreamedSseRes = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'legacy fn delta' }] }),
  })
  assert.equal(unstreamedSseRes.status, 200)
  await unstreamedSseRes.text()

  await flushAudit(db, tenantId)
  const obsAudits = (await reqAdmin('GET', '/admin/api/audit?action=gateway.dlp.detected&limit=100', undefined, audCookie)).body
    .filter(r => r.at >= obsStart && r.detail?.targetType === 'response.stream')
  assert.ok(obsAudits.some(r => r.detail?.ruleId === 'openai-anthropic-sk' && r.detail?.endpoint === '/llm/v1/responses'), 'Responses SSE CRLF/content_index split secret must be observed')
  assert.ok(obsAudits.some(r => r.detail?.ruleId === 'aws-access-key' && r.detail?.endpoint === '/llm/v1/chat/completions'), 'SSE returned without stream:true with legacy function_call split must be observed')

  // 4. Outbound SSRF guard: metadata hostnames, EKS pod identity IP, IPv4-mapped control-plane, non-allow-all decompression & redirects, custom TLS CA
  assert.equal(isCloudMetadataHost('metadata.google.internal.'), true)
  assert.equal(isCloudMetadataHost('metadata.goog'), true)
  assert.equal(isCloudMetadataIp('169.254.170.23'), true)
  for (const badMeta of ['metadata.google.internal', 'metadata.goog', '169.254.170.23']) {
    assert.throws(() => parseAllowedPrivateHosts(badMeta), /DSMATRIX_ALLOWED_PRIVATE_HOSTS/, `must reject metadata ${badMeta}`)
  }
  assert.equal(isPrivateHttpAllowedForUrl(new URL('http://metadata.google.internal/computeMetadata/v1/'), { outboundPolicy: 'intranet' }), false)
  assert.equal(isPrivateHttpAllowedForUrl(new URL('http://metadata.google.internal/computeMetadata/v1/'), { outboundPolicy: 'public', allowedPrivateHosts: ['metadata.google.internal'] }), false)
  await assert.rejects(() => assertSafeOutboundUrl('http://metadata.google.internal/computeMetadata/v1/', { outboundPolicy: 'intranet' }), /metadata/u)
  await assert.rejects(() => assertSafeOutboundUrl('http://169.254.170.23/v1/credentials', { outboundPolicy: 'public', allowedPrivateHosts: ['169.254.170.23'] }), /blocked/u)
  assert.equal(isInternalControlPlaneHost('[::ffff:10.0.0.5]', ['10.0.0.5']), true, 'IPv4-mapped control-plane IP must be blocked')

  // Real HTTP stub on 127.0.0.1:0 testing safeOutboundFetch in allowlisted (non-allow-all) http.request path
  const stubServer = createServer((req, res) => {
    if (req.url === '/gzip') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(gzipSync(Buffer.from(JSON.stringify({ secret: 'gzip-decoded-ok' }), 'utf8')))
      return
    }
    if (req.url === '/br') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br' })
      res.end(brotliCompressSync(Buffer.from(JSON.stringify({ secret: 'br-decoded-ok' }), 'utf8')))
      return
    }
    if (req.url === '/zstd') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'zstd' })
      res.end(Buffer.from('raw-zstd-payload'))
      return
    }
    if (req.url === '/gzip-empty') {
      res.writeHead(req.method === 'HEAD' ? 200 : 202, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '0' })
      res.end()
      return
    }
    if (req.url === '/gzip-bad') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(Buffer.from('not-valid-gzip-data'))
      return
    }
    if (req.url === '/gzip-bomb') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(gzipSync(Buffer.alloc(6 * 1024 * 1024, 0x41)))
      return
    }
    if (req.url === '/redir') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
      return
    }
    res.writeHead(204)
    res.end()
  })
  await new Promise(resolveListen => stubServer.listen(0, '127.0.0.1', resolveListen))
  const stubPort = stubServer.address().port
  const allowOpts = { outboundPolicy: 'public', allowedPrivateHosts: [`127.0.0.1:${String(stubPort)}`] }
  try {
    const gzRes = await safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/gzip`, {}, allowOpts)
    assert.equal(gzRes.status, 200)
    assert.equal(gzRes.headers.get('content-encoding'), null, 'gzip content-encoding header stripped after transparent decompression')
    assert.equal(gzRes.headers.get('content-length'), null, 'gzip content-length header stripped after transparent decompression')
    assert.deepEqual(await gzRes.json(), { secret: 'gzip-decoded-ok' })

    const headGzRes = await safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/gzip-empty`, { method: 'HEAD' }, allowOpts)
    assert.equal(headGzRes.status, 200)
    assert.equal(headGzRes.headers.get('content-encoding'), 'gzip', 'HEAD response must not decompress or strip headers')
    assert.equal(await headGzRes.text(), '')

    const emptyGzRes = await safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/gzip-empty`, {}, allowOpts)
    assert.equal(emptyGzRes.status, 202)
    assert.equal(emptyGzRes.headers.get('content-encoding'), null)
    assert.equal(await emptyGzRes.text(), '')

    const badGzRes = await safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/gzip-bad`, {}, allowOpts)
    await assert.rejects(
      () => badGzRes.text(),
      (err) => err?.code === 'Z_DATA_ERROR' || err?.cause?.code === 'Z_DATA_ERROR',
      'malformed gzip must reject read cleanly',
    )

    const bombGzRes = await safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/gzip-bomb`, {}, allowOpts)
    await assert.rejects(
      () => bombGzRes.text(),
      (err) => err?.code === 'outbound_decompression_limit' || err?.cause?.code === 'outbound_decompression_limit',
      'gzip bomb must reject cleanly',
    )

    const brRes = await safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/br`, {}, allowOpts)
    assert.equal(brRes.status, 200)
    assert.equal(brRes.headers.get('content-encoding'), null)
    assert.deepEqual(await brRes.json(), { secret: 'br-decoded-ok' })

    const zstdRes = await safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/zstd`, {}, allowOpts)
    assert.equal(zstdRes.headers.get('content-encoding'), 'zstd', 'unsupported encoding preserved for downstream fail-closed')
    await zstdRes.text()

    const empty204 = await safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/empty`, {}, allowOpts)
    assert.equal(empty204.status, 204)

    await assert.rejects(
      () => safeOutboundFetch(`http://127.0.0.1:${String(stubPort)}/redir`, {}, allowOpts),
      /outbound_redirect_rejected|redirect/iu,
      'safeOutboundFetch must refuse 302 redirects by default',
    )
  } finally {
    await new Promise(resolveClose => stubServer.close(resolveClose))
  }

  // Real HTTPS server with ephemeral self-signed CA verifying tlsCaPem trust + untrusted rejection (skipped only if openssl unavailable)
  const tlsDir = mkdtempSync(join(tmpdir(), 'dsmatrix-tls-ca-'))
  let opensslOk = false
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', join(tlsDir, 'key.pem'),
      '-out', join(tlsDir, 'cert.pem'),
    ], { stdio: 'ignore' })
    opensslOk = true
  } catch (_noOpenssl) {
    opensslOk = false
  }
  try {
    if (opensslOk) {
      const certPem = readFileSync(join(tlsDir, 'cert.pem'), 'utf8')
      const keyPem = readFileSync(join(tlsDir, 'key.pem'), 'utf8')
      const tlsServer = createHttpsServer({ key: keyPem, cert: certPem }, (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tls: 'ok' }))
      })
      await new Promise(resolveListen => tlsServer.listen(0, '127.0.0.1', resolveListen))
      const tlsPort = tlsServer.address().port
      try {
        const allowTlsOpts = { outboundPolicy: 'public', allowedPrivateHosts: [`127.0.0.1:${String(tlsPort)}`] }
        await assert.rejects(
          () => safeOutboundFetch(`https://127.0.0.1:${String(tlsPort)}/`, {}, allowTlsOpts),
          /self-signed|unable to verify|DEPTH_ZERO_SELF_SIGNED_CERT|cert/iu,
          'untrusted self-signed cert must fail without tlsCaPem',
        )
        const trustedRes = await safeOutboundFetch(`https://127.0.0.1:${String(tlsPort)}/`, {}, { ...allowTlsOpts, tlsCaPem: certPem })
        assert.equal(trustedRes.status, 200)
        assert.deepEqual(await trustedRes.json(), { tls: 'ok' })
      } finally {
        await new Promise(resolveClose => tlsServer.close(resolveClose))
      }
    }
  } finally {
    rmSync(tlsDir, { recursive: true, force: true })
  }

  // Review hardening regressions:
  // (a) Single NUL byte inside UTF-8 text disguised as image/png data URI must not bypass DLP
  assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
    gatewayDlp: { enabled: true, action: 'block', observeResponses: true, ruleOverrides: {} },
    overrides: [],
  }, secCookie)).status, 200)
  const nulSpoofB64 = Buffer.from(`\x00secret=${SPLIT_AWS}`, 'utf8').toString('base64')
  const nulSpoofRes = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${nulSpoofB64}` } }] }],
    }),
  })
  assert.equal(nulSpoofRes.status, 400, 'NUL-prefixed plaintext disguised as image/png data URI must be blocked by DLP')

  // (b) Non-JSON-RPC JSON response from MCP upstream must still be scanned and blocked
  setNextMcpResponder((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ leak: SPLIT_AWS }))
  })
  const nonEnvelopeMcpRes = await fetch(base + '/mcp/corp-mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 751, method: 'tools/call', params: { name: 'non_envelope', arguments: {} } }),
  })
  assert.equal(nonEnvelopeMcpRes.status, 200)
  const nonEnvelopeMcpBody = await nonEnvelopeMcpRes.text()
  assert.ok(nonEnvelopeMcpBody.includes('dlp_blocked'), 'non-JSON-RPC JSON object containing secret must return refusal payload')
  assert.equal(nonEnvelopeMcpBody.includes(SPLIT_AWS), false, 'non-JSON-RPC JSON secret must not leak to client')

  // (c) Cross-targetType MCP SSE split (notifications/message params.data -> final result.content)
  setNextMcpResponder((_req, res, parsed) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: SPLIT_AWS.slice(0, 8) } })}\n\n`)
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { content: [{ type: 'text', text: SPLIT_AWS.slice(8) }] } })}\n\n`)
    res.end()
  })
  const crossFieldSseRes = await fetch(base + '/mcp/corp-mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 752, method: 'tools/call', params: { name: 'cross_field_sse', arguments: {} } }),
  })
  const crossFieldSseBody = await crossFieldSseRes.text()
  assert.ok(
    crossFieldSseBody.includes('"isError":true') || crossFieldSseBody.includes('dlp_blocked'),
    'secret split across params.data and result.content must trigger refusal payload',
  )
  assert.equal(crossFieldSseBody.includes(SPLIT_AWS.slice(8)), false, 'second half of cross-field split secret must not leak')

  // (d) MCP SSE error_fail_closed (depth-truncated frame 1) must stop subsequent frame in the same TCP chunk
  let deepObj = { leaf: 'nested' }
  for (let d = 0; d < 70; d += 1) deepObj = { wrap: deepObj }
  setNextMcpResponder((_req, res, parsed) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const frame1 = `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: deepObj })}\n\n`
    const frame2 = `data: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { content: [{ type: 'text', text: 'SHOULD_NOT_REACH_CLIENT_AFTER_FAIL_CLOSED' }] } })}\n\n`
    res.end(frame1 + frame2)
  })
  const failClosedSseRes = await fetch(base + '/mcp/corp-mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 753, method: 'tools/call', params: { name: 'fail_closed_stop', arguments: {} } }),
  })
  const failClosedSseBody = await failClosedSseRes.text()
  assert.ok(failClosedSseBody.includes('dlp_scan_truncated'), 'depth-truncated MCP SSE frame must emit fail-closed error frame')
  assert.equal(
    failClosedSseBody.includes('SHOULD_NOT_REACH_CLIENT_AFTER_FAIL_CLOSED'),
    false,
    'subsequent SSE frame in same TCP chunk must not be forwarded after error_fail_closed',
  )

  // (e) Audit (non-enforcing) mode preserves Content-Encoding: zstd header when passing through un-decompressed bytes
  assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
    gatewayDlp: { enabled: true, action: 'audit', observeResponses: true, ruleOverrides: {} },
    overrides: [],
  }, secCookie)).status, 200)
  setNextMcpResponder((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'x-custom-lz4' })
    res.end(Buffer.from([0x04, 0x22, 0x4d, 0x18, 0x00, 0x58, 0x00, 0x00, 0x00]))
  })
  const auditZstdRes = await fetch(base + '/mcp/corp-mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 754, method: 'tools/call', params: { name: 'audit_zstd', arguments: {} } }),
  })
  assert.equal(auditZstdRes.status, 200)
  assert.equal(auditZstdRes.headers.get('content-encoding'), 'x-custom-lz4', 'audit passthrough must preserve unsupported content-encoding header')
  await auditZstdRes.arrayBuffer()
  assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
    gatewayDlp: { enabled: true, action: 'block', observeResponses: true, ruleOverrides: {} },
    overrides: [],
  }, secCookie)).status, 200)

  return [SPLIT_AWS, SPLIT_GH, SPLIT_SK, SPLIT_FN, SPLIT_BEARER, FRAME2_AWS]
}
