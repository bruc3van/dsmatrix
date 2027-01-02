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

  // 2. MCP fail-closed on spoofed Content-Type params, missing Content-Type binary, disguised binary text/plain, unsupported Content-Encoding
  assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
    gatewayDlp: { enabled: true, action: 'block', observeResponses: true, ruleOverrides: {} },
    overrides: [],
  }, secCookie)).status, 200)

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
    assert.deepEqual(await gzRes.json(), { secret: 'gzip-decoded-ok' })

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

  return [SPLIT_AWS, SPLIT_GH, SPLIT_SK, SPLIT_FN]
}
