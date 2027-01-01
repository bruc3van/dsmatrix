import assert from 'node:assert/strict'
import { registerReviewRc14ImTests } from './review-rc14-regressions.mjs'
import { createCipheriv, createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION, RUNNER_LEASE_HEADER } from '@dsmatrix/protocol'
import {
  extractFilenameFromContentDisposition,
  sniffInboundFileMime,
  toInboundFileAttachment,
  MAX_INBOUND_FILE_BYTES,
} from '@dsmatrix/im-adapters'
import { extractDingTalkContent, extractWeComContent } from '../../../packages/im-adapters/src/drivers/inbound-driver-media.ts'
import {
  appendInputAttachmentsToPrompt,
  materializeRunInputAttachments,
  toHostInputImages,
} from '../../../packages/runner/src/input-attachments.ts'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import {
  WS_GUID,
  closeHttpServer,
  createWeComWsStub,
  createWeixinStub,
  decodeWsFrames,
  encodePbFrame,
  encodeWsBinaryFrame,
  encodeWsTextFrame,
  makeDeviceClient,
  reqJson,
  restoreEnvVar,
  startGatewayWithDeferredServer,
  waitFor,
} from './stubs.mjs'

function buildMinimalZip(entries) {
  const localParts = []
  const cdParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const data = entry.data ?? Buffer.alloc(0)
    const compSize = entry.compSizeOverride ?? data.byteLength
    const uncompSize = entry.uncompSizeOverride ?? data.byteLength
    const flags = entry.flags ?? 0x0800
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(flags, 6)
    lfh.writeUInt16LE(0, 8)
    lfh.writeUInt32LE(0, 10)
    lfh.writeUInt32LE(0, 14)
    lfh.writeUInt32LE(compSize, 18)
    lfh.writeUInt32LE(uncompSize, 22)
    lfh.writeUInt16LE(nameBuf.byteLength, 26)
    lfh.writeUInt16LE(0, 28)
    localParts.push(lfh, nameBuf, data)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(flags, 8)
    cdh.writeUInt16LE(0, 10)
    cdh.writeUInt32LE(0, 12)
    cdh.writeUInt32LE(0, 16)
    cdh.writeUInt32LE(compSize, 20)
    cdh.writeUInt32LE(uncompSize, 24)
    cdh.writeUInt16LE(nameBuf.byteLength, 28)
    cdh.writeUInt16LE(0, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt16LE(0, 34)
    cdh.writeUInt16LE(0, 36)
    cdh.writeUInt32LE(0, 38)
    cdh.writeUInt32LE(offset, 42)
    cdParts.push(cdh, nameBuf)
    offset += lfh.byteLength + nameBuf.byteLength + data.byteLength
  }
  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.byteLength, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8')
const SAMPLE_PDF_SHA256 = createHash('sha256').update(SAMPLE_PDF).digest('hex')
const SAMPLE_DOCX = buildMinimalZip([
  { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8') },
  { name: 'word/document.xml', data: Buffer.from('<w:document/>', 'utf8') },
])
const SAMPLE_DOCX_SHA256 = createHash('sha256').update(SAMPLE_DOCX).digest('hex')
const SAMPLE_MD = Buffer.from('# Quarterly Report\n\nAll metrics on track.\n', 'utf8')
const SAMPLE_MD_SHA256 = createHash('sha256').update(SAMPLE_MD).digest('hex')

function encryptWeComAes256Cbc(plain, key32) {
  const blockSize = 32
  const padLen = blockSize - (plain.byteLength % blockSize)
  const padded = Buffer.concat([plain, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv('aes-256-cbc', key32, key32.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

function encryptWeixinAes128Ecb(plain, key16) {
  const cipher = createCipheriv('aes-128-ecb', key16, null)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

export function registerInboundDocumentsTests(sharedServerSecret) {
  test('Inbound documents validation: allowlist, magic bytes, UTF-8 fatal check, size limits', () => {
    assert.deepEqual(sniffInboundFileMime(SAMPLE_PDF, 'report.pdf'), { kind: 'file', mimeType: 'application/pdf', ext: 'pdf' })
    assert.deepEqual(sniffInboundFileMime(SAMPLE_DOCX, 'brief.docx'), {
      kind: 'file',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ext: 'docx',
    })
    assert.deepEqual(sniffInboundFileMime(SAMPLE_MD, 'notes.md'), { kind: 'file', mimeType: 'text/markdown', ext: 'md' })
    assert.deepEqual(sniffInboundFileMime(Buffer.from('a,b\n1,2\n'), 'data.csv'), { kind: 'file', mimeType: 'text/csv', ext: 'csv' })

    // Reject spoofed 4-byte PK header, plain ZIP renamed to .docx, macro DOCX, Zip Slip, and ZIP bomb
    const fakePkDocx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('not-a-real-zip')])
    assert.equal(toInboundFileAttachment('fake_pk', fakePkDocx, 0, 'fake.docx').downloadError, 'unsupported_file_format')
    const plainZipAsDocx = buildMinimalZip([{ name: 'hello.txt', data: Buffer.from('hi') }])
    assert.equal(toInboundFileAttachment('zip_as_docx', plainZipAsDocx, 0, 'plain.docx').downloadError, 'unsupported_file_format')
    const macroDocx = buildMinimalZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
      { name: 'word/vbaProject.bin', data: Buffer.from('macro') },
    ])
    assert.equal(toInboundFileAttachment('macro_docx', macroDocx, 0, 'renamed.docx').downloadError, 'unsupported_file_format')
    const zipSlipDocx = buildMinimalZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
      { name: '../escape.txt', data: Buffer.from('evil') },
    ])
    assert.equal(toInboundFileAttachment('zip_slip', zipSlipDocx, 0, 'slip.docx').downloadError, 'unsupported_file_format')
    const zipBombDocx = buildMinimalZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'word/document.xml', data: Buffer.from('x'), compSizeOverride: 10, uncompSizeOverride: 20 * 1024 * 1024 },
    ])
    assert.equal(toInboundFileAttachment('zip_bomb', zipBombDocx, 0, 'bomb.docx').downloadError, 'unsupported_file_format')

    // Chinese filenames must fall back cleanly to im-file-<n>.<ext> (never pdf.pdf)
    const zhPdf = toInboundFileAttachment('zh_pdf', SAMPLE_PDF, 0, '季度合同.pdf')
    assert.equal(zhPdf.name, 'im-file-1.pdf')
    const zhDocx = toInboundFileAttachment('zh_docx', SAMPLE_DOCX, 1, '需求文档.docx')
    assert.equal(zhDocx.name, 'im-file-2.docx')
    const longDocx = toInboundFileAttachment('long_docx', SAMPLE_DOCX, 0, `${'a'.repeat(120)}.docx`)
    assert.ok(longDocx.name?.endsWith('.docx'), `long filename must preserve extension, got ${longDocx.name}`)

    // Content-Disposition RFC 5987 language tag, boundary, empty quotes, and control char stripping
    assert.equal(extractFilenameFromContentDisposition("attachment; filename*=UTF-8'zh-CN'%E5%90%88%E5%90%8C.pdf"), '合同.pdf')
    assert.equal(extractFilenameFromContentDisposition('attachment; x-filename="fake.pdf"; filename="real.txt"'), 'real.txt')
    assert.equal(extractFilenameFromContentDisposition('attachment; filename=""'), undefined)
    assert.equal(extractFilenameFromContentDisposition('attachment; filename="a\\"b.pdf"'), 'a"b.pdf')
    assert.equal(extractFilenameFromContentDisposition("attachment; filename*=UTF-8''line%0D%0Abreak.txt"), 'linebreak.txt')

    // DingTalk richText item with explicit type=picture and non-standard extension stays image
    const dtRich = extractDingTalkContent({
      msgtype: 'richText',
      content: { richText: [{ type: 'picture', downloadCode: 'img1', name: 'clip.tmp' }] },
    })
    assert.equal(dtRich.mediaItems[0]?.kind, 'image')

    // DingTalk richText & WeCom mixed multi-paragraph text preserve newline boundaries
    const dtMulti = extractDingTalkContent({
      msgtype: 'richText',
      content: { richText: [{ text: '1. 选 A' }, { text: '2. 选 B' }] },
    })
    assert.equal(dtMulti.text, '1. 选 A\n2. 选 B')
    const wcMulti = extractWeComContent({
      msgtype: 'mixed',
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: '1. 选 A' } },
          { msgtype: 'text', text: { content: '2. 选 B' } },
        ],
      },
    })
    assert.equal(wcMulti.text, '1. 选 A\n2. 选 B')

    // Reject dangerous/unsupported extensions
    for (const bad of ['run.sh', 'page.html', 'evil.exe', 'macro.docm', 'vector.svg', 'archive.zip', 'script.js']) {
      const res = toInboundFileAttachment('bad', Buffer.from('hello'), 0, bad)
      assert.equal(res.downloadError, 'unsupported_file_format', `${bad} must be rejected`)
    }
    // Reject spoofed PDF (wrong magic bytes)
    assert.equal(toInboundFileAttachment('fake_pdf', Buffer.from('not really a pdf'), 0, 'fake.pdf').downloadError, 'unsupported_file_format')
    // Reject text file containing NUL byte
    assert.equal(toInboundFileAttachment('nul_txt', Buffer.from([0x61, 0x00, 0x62]), 0, 'a.txt').downloadError, 'unsupported_file_format')
    // Reject invalid UTF-8 in markdown
    assert.equal(toInboundFileAttachment('bad_utf8', Buffer.from([0xff, 0xfe, 0xfd]), 0, 'bad.md').downloadError, 'unsupported_file_format')
    // Reject oversized file (> 10 MiB)
    const big = Buffer.alloc(MAX_INBOUND_FILE_BYTES + 1, 0x41)
    assert.equal(toInboundFileAttachment('big', big, 0, 'big.txt').downloadError, 'file_too_large')
  })

  test('Inbound documents E2E: Feishu file, DingTalk file, WeCom encrypted file, Weixin iLink file_item, Runner materialize & prompt split', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-docs-'))
    const gatewayToken = randomBytes(32).toString('hex')
    const prevAllowedHosts = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    const prevWeixinApiBase = process.env['DSMATRIX_WEIXIN_ILINK_API_BASE']

    const wecomKey = randomBytes(32)
    const wecomEncryptedPdf = encryptWeComAes256Cbc(SAMPLE_PDF, wecomKey)
    const weixinKey = randomBytes(16)
    const weixinHexKey = weixinKey.toString('hex')
    const weixinEncryptedMd = encryptWeixinAes128Ecb(SAMPLE_MD, weixinKey)

    const feishuState = { wsSockets: new Set(), sentMessages: [] }
    const dtState = { wsSockets: new Set() }
    let feishuServer
    let dtServer
    let mediaServer
    let orchServer
    let weixinStub
    let weixinCdnServer
    let wecomStub
    let gatewayServer
    let app
    let db

    try {
      mediaServer = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/dt-doc.docx') {
          res.writeHead(200, {
            'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'content-disposition': 'attachment; filename="summary.docx"',
            'content-length': String(SAMPLE_DOCX.length),
          })
          res.end(SAMPLE_DOCX)
          return
        }
        if (url.pathname === '/wecom-doc.enc') {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(wecomEncryptedPdf.length) })
          res.end(wecomEncryptedPdf)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => mediaServer.listen(0, '127.0.0.1', r))
      const mediaBase = `http://127.0.0.1:${String(mediaServer.address().port)}`

      feishuServer = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const send = (status, obj) => {
            const body = Buffer.from(JSON.stringify(obj), 'utf8')
            res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length) })
            res.end(body)
          }
          if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            send(200, { code: 0, tenant_access_token: 't_fs_doc_tok', expire: 7200 })
            return
          }
          if (url.pathname === '/callback/ws/endpoint') {
            const addr = feishuServer.address()
            send(200, { code: 0, data: { URL: `ws://127.0.0.1:${String(addr.port)}/fs-ws?service_id=7`, ClientConfig: { PingInterval: 60 } } })
            return
          }
          if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
            const msgId = `om_fs_doc_${String(feishuState.sentMessages.length + 1)}`
            feishuState.sentMessages.push({ msgId })
            send(200, { code: 0, data: { message_id: msgId } })
            return
          }
          if (/^\/open-apis\/im\/v1\/messages\/[^/]+$/u.test(url.pathname) && req.method === 'PATCH') {
            send(200, { code: 0, data: {} })
            return
          }
          if (/^\/open-apis\/im\/v1\/messages\/[^/]+\/reactions$/u.test(url.pathname)) {
            send(200, { code: 0, data: {} })
            return
          }
          if (/^\/open-apis\/im\/v1\/messages\/[^/]+\/resources\/[^/]+$/u.test(url.pathname)) {
            if (url.searchParams.get('type') === 'file') {
              res.writeHead(200, {
                'content-type': 'application/pdf',
                'content-length': String(SAMPLE_PDF.length),
              })
              res.end(SAMPLE_PDF)
              return
            }
            send(400, { code: 400, msg: 'expected type=file' })
            return
          }
          send(404, { code: 404, msg: 'not found' })
        })
      })
      feishuServer.on('upgrade', (req, socket) => {
        const key = req.headers['sec-websocket-key']
        const accept = createHash('sha1').update(String(key) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        feishuState.wsSockets.add(socket)
        socket.on('close', () => feishuState.wsSockets.delete(socket))
      })
      await new Promise((r) => feishuServer.listen(0, '127.0.0.1', r))
      const feishuBase = `http://127.0.0.1:${String(feishuServer.address().port)}`

      dtServer = createServer((req, res) => {
        req.resume()
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status, obj) => {
          const body = Buffer.from(JSON.stringify(obj), 'utf8')
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length) })
          res.end(body)
        }
        if (url.pathname === '/v1.0/oauth2/accessToken') {
          send(200, { accessToken: 'dt_doc_tok', expireIn: 7200 })
          return
        }
        if (url.pathname === '/v1.0/gateway/connections/open') {
          const addr = dtServer.address()
          send(200, { endpoint: `ws://127.0.0.1:${String(addr.port)}/dt-ws`, ticket: 'dt_doc_ticket' })
          return
        }
        if (url.pathname === '/v1.0/robot/messageFiles/download') {
          send(200, { downloadUrl: `${mediaBase}/dt-doc.docx` })
          return
        }
        if (url.pathname === '/v1.0/robot/oToMessages/batchSend') {
          send(200, { processQueryKey: 'pqk_doc' })
          return
        }
        send(404, { message: 'not found' })
      })
      dtServer.on('upgrade', (req, socket) => {
        const key = req.headers['sec-websocket-key']
        const accept = createHash('sha1').update(String(key) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        dtState.wsSockets.add(socket)
        let buf = Buffer.alloc(0)
        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk])
          buf = decodeWsFrames(buf).rest
        })
        socket.on('close', () => dtState.wsSockets.delete(socket))
      })
      await new Promise((r) => dtServer.listen(0, '127.0.0.1', r))
      const dtBase = `http://127.0.0.1:${String(dtServer.address().port)}`

      weixinStub = createWeixinStub()
      const weixinBase = await weixinStub.start()
      weixinCdnServer = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/download') {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(weixinEncryptedMd.length) })
          res.end(weixinEncryptedMd)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => weixinCdnServer.listen(0, '127.0.0.1', r))
      const weixinCdnBase = `http://127.0.0.1:${String(weixinCdnServer.address().port)}`

      wecomStub = createWeComWsStub()
      const wecomWsUrl = await wecomStub.start()

      orchServer = createServer((req, res) => {
        req.resume()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, workspaceId: 'ws_doc', tier: 'web', status: 'running' }))
      })
      await new Promise((r) => orchServer.listen(0, '127.0.0.1', r))
      const orchUrl = `http://127.0.0.1:${String(orchServer.address().port)}`

      process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'
      process.env['DSMATRIX_WEIXIN_ILINK_API_BASE'] = weixinBase
      const gwHandle = await startGatewayWithDeferredServer({
        host: '127.0.0.1',
        token: gatewayToken,
        instanceId: 'im-gw-doc-1',
        reconcileIntervalMs: 200,
        statusFlushIntervalMs: 120,
      })
      gatewayServer = gwHandle.gatewayServer

      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(dir, 'server.db')}`,
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.test.local',
        DSMATRIX_TENANT_ID: 't_doc',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-im-doc',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: orchUrl,
        DSMATRIX_ORCHESTRATOR_TOKEN: randomBytes(32).toString('hex'),
        DSMATRIX_IM_GATEWAY_URL: gatewayServer.url,
        DSMATRIX_IM_GATEWAY_TOKEN: gatewayToken,
        DSMATRIX_ARTIFACTS_DIR: join(dir, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const serverUrl = await app.listen()
      config.publicUrl = serverUrl
      gwHandle.bindServerUrl(serverUrl)

      const boot = await reqJson(serverUrl, 'POST', '/admin/api/session', { token: 'boot-im-doc' })
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')
      const member = (await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '王五', email: 'wangwu@dsmatrix.test', role: 'member' }, { cookie: adminCookie })).json
      const tenantId = app.store.tenantId

      for (const [provider, subject] of [
        ['feishu', 'fs_union_doc'],
        ['dingtalk', 'dt_union_doc'],
        ['wecom', 'wc_user_doc'],
      ]) {
        await db.run(
          'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)',
          [tenantId, provider, subject, member.id, Date.now()],
        )
      }

      const profileResp = await reqJson(serverUrl, 'POST', '/admin/api/profiles', {
        name: '文档测试策略',
        spec: {
          models: {
            providers: {
              corp: { api: 'openai-completions', baseURL: 'https://llm.dsmatrix.example/v1', models: [{ id: 'deepseek-chat' }] },
            },
            default: { provider: 'corp', model: 'deepseek-chat' },
          },
          workspace: { cloudExecutionEnabled: true, defaultKind: 'web' },
          im: { personalDmMode: 'enabled', personalWeixinMode: 'enabled', replyBodyMode: 'summary' },
        },
      }, { cookie: adminCookie })
      await reqJson(serverUrl, 'POST', '/admin/api/bindings', { profileId: profileResp.json.id, targetType: 'tenant' }, { cookie: adminCookie })

      const { publicKey: devPub, privateKey: devPriv } = generateKeyPairSync('ed25519')
      const wsTok = await app.auth.issueWorkspaceBootstrapToken(member.id, 'ws-doc-1')
      const consumed = await app.auth.consumeWorkspaceBootstrapToken(wsTok, 'ws-doc-1')
      const enrolled = await reqJson(serverUrl, 'POST', API.devices, {
        publicKey: devPub.export({ type: 'spki', format: 'der' }).toString('base64'),
        deviceKind: 'web_cli',
        platform: 'darwin',
        arch: 'arm64',
        clientVersion: '2.3.0',
        hostname: 'ws-doc-host',
      }, { authorization: `Bearer ${consumed.accessToken}` })
      const deviceId = enrolled.json.deviceId
      const devCall = makeDeviceClient(serverUrl, consumed.accessToken, deviceId, devPriv)
      const wsCreated = await app.webWorkspaceStore.getOrCreateWorkspace(member.id, {
        diskQuotaBytes: 1024 * 1024 * 1024,
        memoryLimitBytes: 1024 * 1024 * 1024,
        deviceId,
        workspaceKind: 'web',
      })
      await db.run(
        "UPDATE web_workspaces SET status = 'running', internal_endpoint = 'http://127.0.0.1:1', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
        [Date.now(), tenantId, wsCreated.id],
      )

      // 1. Feishu `file` message (PDF) -> stored, polled by Runner, materialized to workspace, excluded from host multimodal images
      const fsCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'feishu',
        label: '文档飞书机器人',
        credentials: { appId: 'cli_doc_1', appSecret: 'sec_doc_1' },
        endpoints: { apiBase: feishuBase },
      }, { cookie: adminCookie })
      const fsAccountId = fsCreate.json.id
      await waitFor(() => feishuState.wsSockets.size >= 1 && gatewayServer.reconciler.accountState(fsAccountId)?.healthy === true, 'Feishu WS connects')
      const pushFeishuFile = (msgId, fileKey, fileName) => {
        const frameBuf = encodePbFrame({
          seqId: 2n,
          logId: 2n,
          service: 7,
          method: 1,
          headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: msgId }],
          payload: Buffer.from(JSON.stringify({
            header: { event_type: 'im.message.receive_v1', event_id: `ev_${msgId}` },
            event: {
              sender: { sender_type: 'user', sender_id: { open_id: 'ou_doc_1', union_id: 'fs_union_doc' } },
              message: {
                message_id: msgId,
                chat_id: 'oc_doc_1',
                chat_type: 'p2p',
                message_type: 'file',
                content: JSON.stringify({ file_key: fileKey, file_name: fileName }),
              },
            },
          })),
        })
        for (const sock of feishuState.wsSockets) sock.write(encodeWsBinaryFrame(frameBuf))
      }
      pushFeishuFile('om_doc_1', 'file_v3_pdf_1', 'contract.pdf')
      await waitFor(async () => Boolean(await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, fsAccountId])), 'Feishu PDF creates task_run')
      const fsRun = await db.get('SELECT id, prompt FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, fsAccountId])
      assert.ok(String(fsRun.prompt).includes('文件附件'), `default prompt must mention file attachment: ${fsRun.prompt}`)
      const fsAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2', [tenantId, fsRun.id])
      assert.equal(fsAtt?.sha256, SAMPLE_PDF_SHA256)
      assert.equal(fsAtt?.mime_type, 'application/pdf')
      assert.equal(fsAtt?.file_name, 'contract.pdf')

      const polled = await devCall('POST', API.deviceRunsPoll, {})
      assert.equal(polled.status, 200)
      assert.equal(polled.json.run.runId, fsRun.id)
      const matDir = join(dir, 'runner-ws')
      // Seed an expired historical attachment directory to verify bounded pruning.
      const staleDir = join(matDir, '.im-attachments', 'old-run-dir')
      mkdirSync(staleDir, { recursive: true })
      const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      utimesSync(staleDir, oldDate, oldDate)
      const materialized = await materializeRunInputAttachments({
        runId: fsRun.id,
        workDir: matDir,
        attachments: polled.json.run.inputAttachments,
        download: async (attId) => {
          const dlPath = `${API.deviceRuns}/${encodeURIComponent(fsRun.id)}/input-attachments/${encodeURIComponent(attId)}`
          const dlProof = createDeviceProof(devPriv, 'GET', dlPath, Date.now(), '')
          const dlRes = await fetch(serverUrl + dlPath, {
            method: 'GET',
            headers: {
              authorization: `Bearer ${consumed.accessToken}`,
              [DEVICE_ID_HEADER]: deviceId,
              [DEVICE_PROOF_HEADER]: dlProof,
              [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
              [RUNNER_LEASE_HEADER]: polled.json.run.leaseToken,
            },
          })
          assert.equal(dlRes.status, 200)
          return Buffer.from(await dlRes.arrayBuffer())
        },
      })
      assert.equal(materialized.length, 1)
      assert.equal(existsSync(staleDir), false, 'expired .im-attachments run directory must be pruned')
      assert.equal(readFileSync(materialized[0].absPath).equals(SAMPLE_PDF), true)
      assert.equal(toHostInputImages(materialized).length, 0, 'PDF attachment must not be projected as multimodal image block')
      const promptWithDocs = appendInputAttachmentsToPrompt('请总结合同要点', materialized)
      assert.ok(promptWithDocs.includes('[用户通过 IM 发送了以下文件附件，已保存到工作区]'))
      assert.ok(promptWithDocs.includes('contract.pdf'))
      assert.equal(promptWithDocs.includes('read_image'), false)

      // 2. DingTalk `file` message (DOCX)
      const dtCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'dingtalk',
        label: '文档钉钉机器人',
        credentials: { clientId: 'dt_cli_doc', clientSecret: 'dt_sec_doc', robotCode: 'dt_robot_doc' },
        endpoints: { apiBase: dtBase },
      }, { cookie: adminCookie })
      const dtAccountId = dtCreate.json.id
      await waitFor(() => dtState.wsSockets.size >= 1 && gatewayServer.reconciler.accountState(dtAccountId)?.healthy === true, 'DingTalk WS connects')
      for (const sock of dtState.wsSockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'dt_doc_cb_1' },
          data: JSON.stringify({
            conversationType: '1',
            conversationId: 'cidDtDoc==',
            msgId: 'dt_doc_msg_1',
            senderStaffId: 'dt_staff_doc',
            senderUnionId: 'dt_union_doc',
            msgtype: 'file',
            content: { downloadCode: 'dt_dl_doc_1', fileName: 'summary.docx' },
          }),
        })))
      }
      await waitFor(async () => Boolean(await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, dtAccountId])), 'DingTalk DOCX creates task_run')
      const dtRun = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, dtAccountId])
      const dtAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2', [tenantId, dtRun.id])
      assert.equal(dtAtt?.sha256, SAMPLE_DOCX_SHA256)
      assert.equal(dtAtt?.file_name, 'summary.docx')

      // 3. WeCom `file` AES-256-CBC encrypted PDF
      const wcCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'wecom',
        label: '文档企微机器人',
        credentials: { botId: 'wc_bot_doc', secret: 'wc_sec_doc' },
        endpoints: { wsUrl: wecomWsUrl },
      }, { cookie: adminCookie })
      const wcAccountId = wcCreate.json.id
      await waitFor(() => wecomStub.getSubscribeCount() >= 1 && gatewayServer.reconciler.accountState(wcAccountId)?.healthy === true, 'WeCom WS subscribes')
      wecomStub.broadcast({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'wc_req_doc_1' },
        body: {
          msgid: 'wc_doc_msg_1',
          chattype: 'single',
          from: { userid: 'wc_user_doc' },
          msgtype: 'file',
          file: { url: `${mediaBase}/wecom-doc.enc`, aeskey: wecomKey.toString('base64').replace(/=+$/u, ''), name: 'policy.pdf' },
        },
      })
      await waitFor(async () => Boolean(await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, wcAccountId])), 'WeCom encrypted PDF creates task_run')
      const wcRun = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, wcAccountId])
      const wcAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2', [tenantId, wcRun.id])
      assert.equal(wcAtt?.sha256, SAMPLE_PDF_SHA256)
      assert.equal(wcAtt?.file_name, 'policy.pdf')

      // 4. Weixin iLink `file_item` (type: 4) AES-128-ECB Markdown
      const wxAccount = await app.imStore.createAccount({
        provider: 'weixin',
        scope: 'user',
        ownerUserId: member.id,
        label: '个人微信文档测试',
        transportMode: 'plugin_gateway',
        externalBotId: 'wx_bot_doc',
        credentials: { botToken: 'wx_tok_doc', ilinkUserId: 'wx_sender_doc' },
        endpoints: { apiBase: weixinBase, cdnBase: weixinCdnBase },
      })
      gwHandle.gatewayServer.reconciler.wake()
      weixinStub.pushInbound({
        message_id: 'wx_doc_msg_1',
        from_user_id: 'wx_sender_doc',
        context_token: 'wx_ctx_doc_1',
        item_list: [{
          type: 4,
          file_item: {
            file_name: 'report.md',
            media: {
              encrypt_query_param: 'enc_doc_1',
              aes_key: Buffer.from(weixinHexKey, 'utf8').toString('base64'),
            },
          },
        }],
      })
      await waitFor(async () => Boolean(await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, wxAccount.id])), 'Weixin iLink Markdown creates task_run')
      const wxRun = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, wxAccount.id])
      const wxAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2', [tenantId, wxRun.id])
      assert.equal(wxAtt?.sha256, SAMPLE_MD_SHA256)
      assert.equal(wxAtt?.mime_type, 'text/markdown')
      assert.equal(wxAtt?.file_name, 'report.md')
    } finally {
      await gatewayServer?.close().catch(() => undefined)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowedHosts)
      restoreEnvVar('DSMATRIX_WEIXIN_ILINK_API_BASE', prevWeixinApiBase)
      if (app !== undefined) {
        await app.close().catch(() => undefined)
      } else {
        await db?.close().catch(() => undefined)
      }
      for (const s of feishuState.wsSockets) s.destroy()
      for (const s of dtState.wsSockets) s.destroy()
      await weixinStub?.close().catch(() => undefined)
      await wecomStub?.close().catch(() => undefined)
      await closeHttpServer(weixinCdnServer)
      await closeHttpServer(feishuServer)
      await closeHttpServer(dtServer)
      await closeHttpServer(mediaServer)
      await closeHttpServer(orchServer)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  registerReviewRc14ImTests(sharedServerSecret)
}
