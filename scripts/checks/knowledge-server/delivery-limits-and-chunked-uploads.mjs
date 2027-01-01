import { runReviewRc14KnowledgeRegressions } from './review-rc14-regressions.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { API, PROTOCOL_VERSION, verifyDocument } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import {
  extractSearchableText,
  extractSearchableTextFromBuffer,
  MAX_SEARCH_BODY_BYTES,
} from '../../../apps/server/src/kb-text-extract.ts'
import { effectiveSubmissionUserPendingBytesMax } from '../../../apps/server/src/knowledge/types.ts'
import { migrate } from '../../../apps/server/src/migrations.ts'
import { enrollDevice, pgUrl, secret, sha256Hex, work } from './harness.mjs'

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Build a valid ZIP archive supporting entries > 32 MB for OpenXML extraction tests. */
function buildZipArchive(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = entry.data
    const method = entry.compress ? 8 : 0
    const payload = entry.compress ? deflateRawSync(raw) : raw
    const checksum = crc32(raw)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(raw.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)
    localParts.push(localHeader, nameBuf, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(raw.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, nameBuf)

    offset += localHeader.length + nameBuf.length + payload.length
  }
  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, ...centralParts, eocd])
}

export async function runDeliveryLimitsAndChunkedUploadsPhase(_ctx) {
  const phaseTenant = 'kb-dcu-' + Date.now()
  const phaseDbUrl = pgUrl || ('sqlite:' + join(work, 'delivery-chunked.sqlite'))
  const phaseKbDir = join(work, 'delivery-chunked-blobs')
  const cfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: secret,
    DATABASE_URL: phaseDbUrl,
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: phaseTenant,
    DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
    DSMATRIX_GATEWAY: 'none',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-kb-dcu',
    DSMATRIX_DEV_LOGIN: '1',
    DSMATRIX_KNOWLEDGE_DIR: phaseKbDir,
    DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB: '2',
    DSMATRIX_KNOWLEDGE_AUTO_SYNC_MAX_FILE_MB: '15',
  })

  let db
  let app
  try {
    db = await openDb(phaseDbUrl)
    app = await createApp({ config: cfg, db })
    // Migration 45 idempotency check
    await migrate(db)

    const base = await app.listen()
    cfg.publicUrl = base
    const login = await fetch(base + '/admin/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'boot-kb-dcu' }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const adminCall = async (method, path, body, extraHeaders = {}) => {
      const isBuf = Buffer.isBuffer(body)
      const res = await fetch(base + path, {
        method,
        headers: {
          cookie,
          ...(isBuf ? { 'content-type': 'application/octet-stream' } : body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: isBuf ? body : JSON.stringify(body) } : {}),
      })
      return { status: res.status, headers: res.headers, body: await res.json().catch(() => null), res }
    }

    // ── Phase 1: scaled pending budget + >32 MB OpenXML extraction ───────
    assert.equal(effectiveSubmissionUserPendingBytesMax(50 * 1024 * 1024), 500 * 1024 * 1024)
    assert.equal(effectiveSubmissionUserPendingBytesMax(300 * 1024 * 1024), 900 * 1024 * 1024)

    const largeOpenXmlMarker = 'DSMATRIX_OPENXML_34MB_MARKER_UNIQUE'
    const bigDocx = buildZipArchive([
      { name: 'word/media/pad.bin', data: Buffer.alloc(34 * 1024 * 1024, 0x41), compress: false },
      {
        name: 'word/document.xml',
        data: Buffer.from(`<w:document><w:body><w:p><w:t>${largeOpenXmlMarker}</w:t></w:p></w:body></w:document>`),
        compress: true,
      },
    ])
    assert.ok(bigDocx.length > 34 * 1024 * 1024)
    const docxPath = join(work, 'large-34mb.docx')
    writeFileSync(docxPath, bigDocx)
    const extracted = await extractSearchableText(docxPath, 'large-34mb.docx')
    assert.ok(extracted.includes(largeOpenXmlMarker), 'OpenXML >32 MB must extract inner XML text')

    // B-12: stripIncompleteTrailingUtf8 must preserve complete multibyte chars at exact byte boundary
    const exactCjkBuf = Buffer.concat([
      Buffer.alloc(MAX_SEARCH_BODY_BYTES - 3, 0x61),
      Buffer.from('中尾', 'utf8'),
    ])
    const exactCjkText = await extractSearchableTextFromBuffer(exactCjkBuf, 'exact-cjk.txt')
    assert.equal(exactCjkText.includes('\uFFFD'), false, 'complete 3-byte char at exact cutoff must not corrupt')
    assert.equal(exactCjkText.endsWith('中'), true, 'complete 3-byte char at exact cutoff must be preserved')
    assert.equal(Buffer.byteLength(exactCjkText, 'utf8'), MAX_SEARCH_BODY_BYTES)

    const exactEmojiBuf = Buffer.concat([
      Buffer.alloc(MAX_SEARCH_BODY_BYTES - 4, 0x61),
      Buffer.from('😀x', 'utf8'),
    ])
    const exactEmojiText = await extractSearchableTextFromBuffer(exactEmojiBuf, 'exact-emoji.txt')
    assert.equal(exactEmojiText.includes('\uFFFD'), false, 'complete 4-byte char at exact cutoff must not corrupt')
    assert.equal(exactEmojiText.endsWith('😀'), true, 'complete 4-byte char at exact cutoff must be preserved')

    const splitCjkBuf = Buffer.concat([
      Buffer.alloc(MAX_SEARCH_BODY_BYTES - 2, 0x61),
      Buffer.from('中x', 'utf8'),
    ])
    const splitCjkText = await extractSearchableTextFromBuffer(splitCjkBuf, 'split-cjk.txt')
    assert.equal(splitCjkText.includes('\uFFFD'), false, 'split 3-byte char at cutoff must be cleanly dropped')
    assert.equal(Buffer.byteLength(splitCjkText, 'utf8'), MAX_SEARCH_BODY_BYTES - 2)

    // ── Users & spaces setup ─────────────────────────────────────────────
    const alice = (await adminCall('POST', '/admin/api/users', { name: 'Alice', email: 'alice@dcu.test', role: 'member' })).body
    const bob = (await adminCall('POST', '/admin/api/users', { name: 'Bob', email: 'bob@dcu.test', role: 'member' })).body
    const spaceA = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: 'Space A',
      slug: 'space-a',
      syncPolicy: 'auto',
      allowContributions: true,
      autoSyncMaxFileBytes: 12 * 1024 * 1024,
    })).body
    const spaceB = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: 'Space B',
      slug: 'space-b',
      syncPolicy: 'auto',
      allowContributions: true,
    })).body
    assert.equal(spaceA.autoSyncMaxFileBytes, 12 * 1024 * 1024)
    assert.equal(spaceB.autoSyncMaxFileBytes, null)

    await adminCall('PUT', `/admin/api/kb/spaces/${spaceA.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: alice.id, permission: 'maintain' }],
    })
    await adminCall('PUT', `/admin/api/kb/spaces/${spaceB.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: bob.id, permission: 'maintain' },
        { targetType: 'user', targetId: alice.id, permission: 'read' },
      ],
    })

    // ── Phase 2: Protocol v19 vs v20 capability gating & client maxLocalBytes ─
    const keys = (await adminCall('GET', '/admin/api/enrollment')).body.keys
    const devV19 = await enrollDevice(base, 'alice@dcu.test', 19)
    const verifiedV19 = verifyDocument(await (await devV19.signedFetch('GET', API.desiredState)).json(), keys)
    assert.equal(verifiedV19.ok, true)
    const desiredV19 = verifiedV19.value
    assert.equal(desiredV19.knowledge.maxLocalBytes, 2 * 1024 * 1024 * 1024, 'maxLocalBytes must be capped by DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB')
    assert.equal(desiredV19.knowledge.autoSyncMaxFileBytes, undefined, 'protocol 19 must strip tenant autoSyncMaxFileBytes')
    const v19SpaceA = desiredV19.knowledge.spaces.find(s => s.id === spaceA.id)
    assert.ok(v19SpaceA)
    assert.equal(v19SpaceA.autoSyncMaxFileBytes, undefined, 'protocol 19 must strip space autoSyncMaxFileBytes')

    const devV20 = await enrollDevice(base, 'alice@dcu.test', PROTOCOL_VERSION)
    const verifiedV20 = verifyDocument(await (await devV20.signedFetch('GET', API.desiredState)).json(), keys)
    assert.equal(verifiedV20.ok, true)
    const desiredV20 = verifiedV20.value
    assert.equal(desiredV20.knowledge.autoSyncMaxFileBytes, 15 * 1024 * 1024, 'protocol 20 must include tenant autoSyncMaxFileBytes')
    const v20SpaceA = desiredV20.knowledge.spaces.find(s => s.id === spaceA.id)
    assert.equal(v20SpaceA.autoSyncMaxFileBytes, 12 * 1024 * 1024, 'protocol 20 must include space autoSyncMaxFileBytes')
    const aliceKbToken = desiredV20.credentials?.DSMATRIX_KB_TOKEN
    assert.ok(typeof aliceKbToken === 'string' && aliceKbToken.startsWith('kb-dsmatrix-'))

    const bobDev = await enrollDevice(base, 'bob@dcu.test', PROTOCOL_VERSION)
    const verifiedBob = verifyDocument(await (await bobDev.signedFetch('GET', API.desiredState)).json(), keys)
    assert.equal(verifiedBob.ok, true)
    const bobKbToken = verifiedBob.value.credentials?.DSMATRIX_KB_TOKEN
    assert.ok(typeof bobKbToken === 'string' && bobKbToken.startsWith('kb-dsmatrix-'))

    // GET /v1/knowledge/spaces returns dynamic limits
    const spacesRes = await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + aliceKbToken } })
    assert.equal(spacesRes.status, 200)
    const spacesPayload = await spacesRes.json()
    assert.equal(spacesPayload.limits.autoSyncMaxFileBytes, 15 * 1024 * 1024)
    assert.equal(spacesPayload.spaces.find(s => s.id === spaceA.id)?.autoSyncMaxFileBytes, 12 * 1024 * 1024)

    // ── Phase 2: Tickets, Range, UTF-8 truncated preview, >20 MB image 413 ─
    const chineseLine = '中文内容测试数据行—DSMatrix企业知识库预览截断校验\n'
    const bigTextBuf = Buffer.from(chineseLine.repeat(Math.ceil((1_200_000) / Buffer.byteLength(chineseLine))))
    const textDoc = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, bigTextBuf, {
      'X-KB-Rel-Path': encodeURIComponent('docs/large-notes.txt'),
    })).body
    assert.ok(textDoc?.id)

    // Issue preview ticket & verify 1 MB UTF-8-safe truncation
    const previewTicketRes = await fetch(base + `${API.knowledgeDocuments}/${encodeURIComponent(textDoc.id)}/ticket`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    assert.equal(previewTicketRes.status, 200)
    const previewTicket = await previewTicketRes.json()
    assert.ok(previewTicket.url.includes('/v1/knowledge/ticket/'))

    const previewResp = await fetch(base + previewTicket.url)
    assert.equal(previewResp.status, 200)
    assert.equal(previewResp.headers.get('x-kb-preview-truncated'), '1')
    assert.equal(Number(previewResp.headers.get('x-kb-total-bytes')), bigTextBuf.length)
    const previewBytes = Buffer.from(await previewResp.arrayBuffer())
    assert.ok(previewBytes.length <= 1024 * 1024 && previewBytes.length >= 1024 * 1024 - 4)
    assert.equal(previewBytes.toString('utf8').includes('\uFFFD'), false, 'truncated UTF-8 preview must not split multibyte char')

    // B-12: streamBlob UTF-8 truncation landing exactly after a complete 3-byte Chinese char preserves full char
    const exactPreviewBuf = Buffer.concat([
      Buffer.alloc(1024 * 1024 - 3, 0x61),
      Buffer.from('中尾', 'utf8'),
    ])
    const exactPreviewDoc = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, exactPreviewBuf, {
      'X-KB-Rel-Path': encodeURIComponent('docs/exact-cjk-preview.txt'),
    })).body
    assert.ok(exactPreviewDoc?.id)
    const exactPreviewRes = await fetch(base + `/admin/api/kb/documents/${encodeURIComponent(exactPreviewDoc.id)}/preview`, {
      headers: { cookie },
    })
    assert.equal(exactPreviewRes.status, 200)
    assert.equal(exactPreviewRes.headers.get('x-kb-preview-truncated'), '1')
    const exactPreviewBytes = Buffer.from(await exactPreviewRes.arrayBuffer())
    assert.equal(exactPreviewBytes.length, 1024 * 1024, 'complete 3-byte char at 1 MB preview boundary must not be dropped')
    const exactPreviewStr = exactPreviewBytes.toString('utf8')
    assert.equal(exactPreviewStr.includes('\uFFFD'), false, 'exact boundary preview must not contain replacement char')
    assert.equal(exactPreviewStr.endsWith('中'), true, 'exact boundary preview must preserve trailing 3-byte char')

    // B-13: streamBlob truncated to effectiveTotal === 0 must send 0 bytes matching Content-Length: 0
    const tinyCjkDoc = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('中文测试', 'utf8'), {
      'X-KB-Rel-Path': encodeURIComponent('docs/tiny-cjk.txt'),
    })).body
    assert.ok(tinyCjkDoc?.sha256)
    const { createKnowledgeStore: createKsForZeroTrunc } = await import('../../../apps/server/src/knowledge-store.ts')
    const { createSealer: createSealerForZeroTrunc } = await import('../../../apps/server/src/crypto.ts')
    const ksZeroTrunc = createKsForZeroTrunc(app.store, cfg, createSealerForZeroTrunc(secret))
    const zeroTruncServer = createServer((req, res) => {
      const limit = req.url === '/zero' ? 0 : 2
      void ksZeroTrunc.streamBlob(req, res, tinyCjkDoc.sha256, {
        contentType: 'text/plain; charset=utf-8',
        truncateAtBytes: limit,
      })
    })
    await new Promise(resolve => zeroTruncServer.listen(0, '127.0.0.1', resolve))
    try {
      const zeroPort = zeroTruncServer.address().port
      for (const path of ['/two', '/zero']) {
        const zRes = await fetch(`http://127.0.0.1:${zeroPort}${path}`)
        assert.equal(zRes.status, 200)
        assert.equal(zRes.headers.get('content-length'), '0')
        assert.equal(zRes.headers.get('x-kb-preview-truncated'), '1')
        const zBuf = Buffer.from(await zRes.arrayBuffer())
        assert.equal(zBuf.length, 0, `truncated zero-byte stream (${path}) must return empty body`)
      }
    } finally {
      await new Promise(resolve => zeroTruncServer.close(resolve))
    }

    // Issue download ticket & verify Range + tampered 401
    const dlTicketRes = await fetch(base + `${API.knowledgeDocuments}/${encodeURIComponent(textDoc.id)}/ticket`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'download' }),
    })
    assert.equal(dlTicketRes.status, 200)
    const dlTicket = await dlTicketRes.json()
    const rangeRes = await fetch(base + dlTicket.url, { headers: { range: 'bytes=0-15' } })
    assert.equal(rangeRes.status, 206)
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer())
    assert.deepEqual(rangeBuf, bigTextBuf.subarray(0, 16))

    const badTicketRes = await fetch(base + dlTicket.url + 'tampered')
    assert.equal(badTicketRes.status, 401)

    // >20 MB image returns 413 kb_preview_too_large
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const hugePng = Buffer.concat([pngSig, Buffer.alloc(21 * 1024 * 1024, 0x00)])
    const pngDoc = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, hugePng, {
      'X-KB-Rel-Path': encodeURIComponent('images/huge.png'),
    })).body
    const pngPreviewRes = await fetch(base + `/admin/api/kb/documents/${encodeURIComponent(pngDoc.id)}/preview`, {
      headers: { cookie },
    })
    assert.equal(pngPreviewRes.status, 413)
    assert.equal((await pngPreviewRes.json()).error, 'kb_preview_too_large')

    // ── Phase 3: Admin chunked upload (256 KB parts) + idempotent retry ──
    const payloadA = Buffer.alloc(600 * 1024)
    for (let i = 0; i < payloadA.length; i += 1) payloadA[i] = (i * 31 + 7) & 0xff
    const shaA = sha256Hex(payloadA)
    const partSize = 256 * 1024

    const initAdmin = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: spaceA.id,
      relPath: 'chunked/sample.bin',
      title: 'sample.bin',
      totalBytes: payloadA.length,
      partSizeBytes: partSize,
      expectedSha256: shaA,
      batchCommit: true,
    })
    assert.equal(initAdmin.status, 201)
    assert.equal(initAdmin.body.instant, false)
    assert.equal(initAdmin.body.totalParts, 3)
    const uploadIdA = initAdmin.body.uploadId

    // Upload part 0 twice (idempotent) and verify status
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const p0 = payloadA.subarray(0, partSize)
      const put0 = await adminCall('PUT', `/admin/api/kb/uploads/${uploadIdA}/parts/0`, p0, {
        'x-kb-part-sha256': sha256Hex(p0),
      })
      assert.equal(put0.status, 200)
      assert.equal(put0.body.partIndex, 0)
    }
    const status0 = await adminCall('GET', `/admin/api/kb/uploads/${uploadIdA}`)
    assert.equal(status0.status, 200)
    assert.deepEqual(status0.body.uploadedParts, [0])

    for (let idx = 1; idx < 3; idx += 1) {
      const slice = payloadA.subarray(idx * partSize, Math.min(payloadA.length, (idx + 1) * partSize))
      const putRes = await adminCall('PUT', `/admin/api/kb/uploads/${uploadIdA}/parts/${idx}`, slice, {
        'x-kb-part-sha256': sha256Hex(slice),
      })
      assert.equal(putRes.status, 200)
    }
    const compAdmin = await adminCall('POST', `/admin/api/kb/uploads/${uploadIdA}/complete`, {})
    assert.equal(compAdmin.status, 201)
    assert.equal(compAdmin.body.sha256, shaA)
    assert.equal(compAdmin.body.sizeBytes, payloadA.length)

    // ── Phase 3: CAS instant upload + cross-space CAS oracle protection ──
    const instantAdmin = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: spaceB.id,
      relPath: 'chunked/instant-copy.bin',
      totalBytes: payloadA.length,
      expectedSha256: shaA,
    })
    assert.equal(instantAdmin.status, 201)
    assert.equal(instantAdmin.body.instant, true)
    assert.equal(instantAdmin.body.document.sha256, shaA)

    // Upload a secret blob only in Space A (Bob has NO read on Space A)
    const secretPayload = Buffer.from('TOP_SECRET_SPACE_A_ONLY_BLOB_' + 'x'.repeat(2048))
    const secretSha = sha256Hex(secretPayload)
    await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, secretPayload, {
      'X-KB-Rel-Path': encodeURIComponent('secret/only-a.txt'),
    })

    // Bob attempts CAS instant upload using secretSha into Space B -> MUST NOT get instant hit!
    const bobProbeRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'document',
        spaceId: spaceB.id,
        relPath: 'probe/stolen.txt',
        totalBytes: secretPayload.length,
        expectedSha256: secretSha,
      }),
    })
    assert.equal(bobProbeRes.status, 201)
    const bobProbe = await bobProbeRes.json()
    assert.equal(bobProbe.instant, false, 'cross-space CAS instant-upload must be rejected when actor cannot read blob')
    await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(bobProbe.uploadId)}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + bobKbToken },
    })

    // Alice (who CAN read Space A) gets CAS instant hit on secretSha
    const aliceInstantRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'document',
        spaceId: spaceA.id,
        relPath: 'secret/copy-a.txt',
        totalBytes: secretPayload.length,
        expectedSha256: secretSha,
      }),
    })
    assert.equal(aliceInstantRes.status, 201)
    assert.equal((await aliceInstantRes.json()).instant, true)

    // ── Phase 3: Checksum mismatch -> 400 kb_checksum_mismatch ───────────
    const badInit = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: spaceA.id,
      relPath: 'chunked/bad-sha.bin',
      totalBytes: 1024,
      partSizeBytes: partSize,
      expectedSha256: '0'.repeat(64),
    })
    assert.equal(badInit.status, 201)
    await adminCall('PUT', `/admin/api/kb/uploads/${badInit.body.uploadId}/parts/0`, Buffer.alloc(1024, 0x55))
    const badComplete = await adminCall('POST', `/admin/api/kb/uploads/${badInit.body.uploadId}/complete`, {})
    assert.equal(badComplete.status, 400)
    assert.equal(badComplete.body.error, 'kb_checksum_mismatch')
    await adminCall('DELETE', `/admin/api/kb/uploads/${badInit.body.uploadId}`)

    // M10-10 regression: sha256 passed in complete body is verified even when init omitted expectedSha256.
    const completeShaPayload = Buffer.alloc(1024, 0x77)
    const completeShaInit = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: spaceA.id,
      relPath: 'chunked/complete-sha-check.bin',
      totalBytes: completeShaPayload.length,
      partSizeBytes: partSize,
    })
    assert.equal(completeShaInit.status, 201)
    await adminCall('PUT', `/admin/api/kb/uploads/${completeShaInit.body.uploadId}/parts/0`, completeShaPayload)
    const wrongCompleteSha = await adminCall('POST', `/admin/api/kb/uploads/${completeShaInit.body.uploadId}/complete`, {
      sha256: 'f'.repeat(64),
    })
    assert.equal(wrongCompleteSha.status, 400)
    assert.equal(wrongCompleteSha.body.error, 'kb_checksum_mismatch')
    const validCompleteSha = await adminCall('POST', `/admin/api/kb/uploads/${completeShaInit.body.uploadId}/complete`, {
      sha256: sha256Hex(completeShaPayload),
    })
    assert.equal(validCompleteSha.status, 201)
    // Idempotent retry on completed session must still verify caller-supplied sha256.
    const idempotentBadSha = await adminCall('POST', `/admin/api/kb/uploads/${completeShaInit.body.uploadId}/complete`, {
      sha256: 'e'.repeat(64),
    })
    assert.equal(idempotentBadSha.status, 400)
    assert.equal(idempotentBadSha.body.error, 'kb_checksum_mismatch')
    const idempotentGoodSha = await adminCall('POST', `/admin/api/kb/uploads/${completeShaInit.body.uploadId}/complete`, {
      sha256: sha256Hex(completeShaPayload),
    })
    assert.equal(idempotentGoodSha.status, 201)

    // P3 regression: init accepts `sha256` alias (not only `expectedSha256`) and rejects conflicting values.
    const conflictInit = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: spaceA.id,
      relPath: 'chunked/conflict-sha.bin',
      totalBytes: 1024,
      partSizeBytes: partSize,
      sha256: 'a'.repeat(64),
      expectedSha256: 'b'.repeat(64),
    })
    assert.equal(conflictInit.status, 400)
    assert.equal(conflictInit.body.error, 'kb_checksum_mismatch')

    const adminAliasInit = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: spaceA.id,
      relPath: 'chunked/init-sha-alias.bin',
      totalBytes: 1024,
      partSizeBytes: partSize,
      sha256: '0'.repeat(64),
    })
    assert.equal(adminAliasInit.status, 201)
    await adminCall('PUT', `/admin/api/kb/uploads/${adminAliasInit.body.uploadId}/parts/0`, Buffer.alloc(1024, 0x66))
    const adminAliasComplete = await adminCall('POST', `/admin/api/kb/uploads/${adminAliasInit.body.uploadId}/complete`, {})
    assert.equal(adminAliasComplete.status, 400)
    assert.equal(adminAliasComplete.body.error, 'kb_checksum_mismatch')
    await adminCall('DELETE', `/admin/api/kb/uploads/${adminAliasInit.body.uploadId}`)

    const clientAliasPayload = Buffer.alloc(1024, 0x68)
    const clientAliasInitRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        spaceId: spaceA.id,
        relPath: 'chunked/client-init-sha-alias.bin',
        totalBytes: clientAliasPayload.length,
        partSizeBytes: partSize,
        sha256: '1'.repeat(64),
      }),
    })
    assert.equal(clientAliasInitRes.status, 201)
    const clientAliasInit = await clientAliasInitRes.json()
    assert.equal((await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(clientAliasInit.uploadId)}/parts/0`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/octet-stream' },
      body: clientAliasPayload,
    })).status, 200)
    const clientAliasCompRes = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(clientAliasInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(clientAliasCompRes.status, 400)
    assert.equal((await clientAliasCompRes.json()).error, 'kb_checksum_mismatch')
    await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(clientAliasInit.uploadId)}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + aliceKbToken },
    })

    // ── Phase 3: Client chunked submission + permission revocation at complete ─
    const subPayload = Buffer.alloc(300 * 1024, 0x62)
    const subInitRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'submission',
        spaceId: spaceB.id,
        relPath: 'contrib/proposal.bin',
        title: 'proposal.bin',
        note: 'chunked submission test',
        totalBytes: subPayload.length,
        partSizeBytes: partSize,
      }),
    })
    assert.equal(subInitRes.status, 201)
    const subInit = await subInitRes.json()
    for (let idx = 0; idx < subInit.totalParts; idx += 1) {
      const slice = subPayload.subarray(idx * partSize, Math.min(subPayload.length, (idx + 1) * partSize))
      const r = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(subInit.uploadId)}/parts/${idx}`, {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/octet-stream' },
        body: slice,
      })
      assert.equal(r.status, 200)
    }
    const subCompRes = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(subInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(subCompRes.status, 201)
    const subComp = await subCompRes.json()
    assert.equal(subComp.status, 'pending')
    assert.equal(subComp.sizeBytes, subPayload.length)

    // Permission revoked between init and complete -> 403
    const revokeInitRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'document',
        spaceId: spaceB.id,
        relPath: 'revoked/doc.bin',
        totalBytes: 2048,
        partSizeBytes: partSize,
      }),
    })
    assert.equal(revokeInitRes.status, 201)
    const revokeInit = await revokeInitRes.json()
    await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(revokeInit.uploadId)}/parts/0`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(2048, 0x77),
    })
    // Revoke Bob's maintain permission on Space B (downgrade to read)
    await adminCall('PUT', `/admin/api/kb/spaces/${spaceB.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: bob.id, permission: 'read' },
        { targetType: 'user', targetId: alice.id, permission: 'read' },
      ],
    })
    const revokedComp = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(revokeInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(revokedComp.status, 403, 'revoked maintain permission must block chunked upload complete')

    // Ticket revoked after losing space access -> 403
    await adminCall('PUT', `/admin/api/kb/spaces/${spaceA.id}/permissions`, { permissions: [] })
    const revokedTicketRes = await fetch(base + dlTicket.url)
    assert.equal(revokedTicketRes.status, 403, 'existing ticket must fail with 403 after space permission revocation')

    // ── Phase 1: Single-file submission exceeding maxFileBytes -> 413 (not 429) ─
    await adminCall('PATCH', '/admin/api/kb/quota', { maxFileBytes: 512 * 1024 })
    const tooLargeSub = await fetch(base + API.knowledgeSubmissions, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + aliceKbToken,
        'content-type': 'application/octet-stream',
        'x-kb-space-id': encodeURIComponent(spaceB.id),
        'x-kb-rel-path': encodeURIComponent('contrib/too-large.bin'),
      },
      body: Buffer.alloc(600 * 1024, 0x33),
    })
    assert.equal(tooLargeSub.status, 413, 'single-file submission > maxFileBytes must return 413, not 429')
    assert.equal((await tooLargeSub.json()).error, 'kb_file_too_large')

    // ── Phase 3: Abort & Retention GC cleanup of upload sessions/dirs ────
    const abortInit = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: spaceA.id,
      relPath: 'chunked/aborted.bin',
      totalBytes: 1024,
      partSizeBytes: partSize,
    })
    assert.equal(abortInit.status, 201)
    const abortDir = join(phaseKbDir, phaseTenant, '.uploads', abortInit.body.uploadId)
    assert.equal(existsSync(abortDir), true)
    const delAbort = await adminCall('DELETE', `/admin/api/kb/uploads/${abortInit.body.uploadId}`)
    assert.equal(delAbort.status, 200)
    assert.equal(existsSync(abortDir), false, 'aborting upload session must remove part directory')
    const afterAbortPut = await adminCall('PUT', `/admin/api/kb/uploads/${abortInit.body.uploadId}/parts/0`, Buffer.alloc(1024))
    assert.equal(afterAbortPut.status, 409)

    // Create orphan upload dir and verify retention cleans it up
    const orphanDir = join(phaseKbDir, phaseTenant, '.uploads', 'kbu_orphan123456')
    mkdirSync(orphanDir, { recursive: true })
    writeFileSync(join(orphanDir, 'part-0.bin'), Buffer.from('stale'))
    await db.run(
      'UPDATE kb_upload_sessions SET expires_at = $1 WHERE tenant_id = $2 AND id = $3',
      [Date.now() - 10_000, phaseTenant, revokeInit.uploadId],
    )
    const { createKnowledgeStore } = await import('../../../apps/server/src/knowledge-store.ts')
    const { createSealer } = await import('../../../apps/server/src/crypto.ts')
    const ks = createKnowledgeStore(app.store, cfg, createSealer(secret))
    const ret = await ks.runRetention(Date.now() + 2 * 3600_000, { tmpMaxAgeMs: 0 })
    assert.ok(ret.removedTmp >= 1)
    assert.equal(existsSync(orphanDir), false, 'retention must purge orphan .uploads directory')

    // ── Folder boundary permission guard (folder sharers cannot delete/rename/move grant-root folder) ─
    const boundarySrc = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: '产品材料',
      slug: 'product-materials',
      spaceType: 'department',
      syncPolicy: 'auto',
      allowContributions: true,
    })).body
    const boundaryDst = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: '测试空间',
      slug: 'test-target',
      spaceType: 'project',
      syncPolicy: 'auto',
    })).body
    // Alice: manager of boundarySrc; Bob: read-only on boundarySrc root + maintain on boundaryDst
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${boundarySrc.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: alice.id, permission: 'manage' },
        { targetType: 'user', targetId: bob.id, permission: 'read' },
      ],
    })).status, 200)
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${boundaryDst.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: bob.id, permission: 'manage' },
      ],
    })).status, 200)
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'standards' }),
    })).status, 201)
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folder-permissions`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ pathPrefix: 'standards', userIds: [bob.id] }),
    })).status, 200)

    // Bob (sharer of 'standards') CANNOT rename, cross-space move, or delete 'standards' itself
    const bobRenameRoot = await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders/rename`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ fromPrefix: 'standards', toPrefix: 'standards-renamed' }),
    })
    assert.equal(bobRenameRoot.status, 403, 'folder sharer must be forbidden from renaming grant-root folder')

    const bobCrossMoveRoot = await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders/rename`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ fromPrefix: 'standards', toPrefix: 'stolen-standards', targetSpaceId: boundaryDst.id }),
    })
    assert.equal(bobCrossMoveRoot.status, 403, 'folder sharer must be forbidden from moving grant-root folder across spaces')

    const bobDeleteRoot = await fetch(
      base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders?path=${encodeURIComponent('standards')}&recursive=1`,
      { method: 'DELETE', headers: { authorization: 'Bearer ' + bobKbToken } },
    )
    assert.equal(bobDeleteRoot.status, 403, 'folder sharer must be forbidden from deleting grant-root folder')

    // Bob CAN create, rename, move out to another maintainable space, and delete subfolders INSIDE 'standards'
    const bobMkSub = await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'standards/2026' }),
    })
    assert.equal(bobMkSub.status, 201, 'folder sharer must be able to create subfolder inside grant-root')

    const bobRenameSub = await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders/rename`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ fromPrefix: 'standards/2026', toPrefix: 'standards/2027' }),
    })
    assert.equal(bobRenameSub.status, 200, 'folder sharer must be able to rename subfolder inside grant-root')

    // Moving subfolder out to read-only space root must fail 403
    const bobEscapeSub = await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders/rename`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ fromPrefix: 'standards/2027', toPrefix: 'escaped-2027' }),
    })
    assert.equal(bobEscapeSub.status, 403, 'folder sharer must be forbidden from moving subfolder to read-only root')

    // Moving subfolder from 'standards/2027' into Bob's own maintainable space succeeds
    const bobCrossMoveSub = await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders/rename`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ fromPrefix: 'standards/2027', toPrefix: 'imported-2027', targetSpaceId: boundaryDst.id }),
    })
    assert.equal(bobCrossMoveSub.status, 200, 'folder sharer may move child subfolder into another maintainable space')

    // Creating and deleting a child subfolder inside 'standards' succeeds
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bobKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'standards/temp-child' }),
    })).status, 201)
    assert.equal((await fetch(
      base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders?path=${encodeURIComponent('standards/temp-child')}`,
      { method: 'DELETE', headers: { authorization: 'Bearer ' + bobKbToken } },
    )).status, 200, 'folder sharer must be able to delete subfolder inside grant-root')

    // Space manager (Alice) can still rename and delete the top-level 'standards' folder
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders/rename`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + aliceKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ fromPrefix: 'standards', toPrefix: 'standards-v2' }),
    })).status, 200)
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${boundarySrc.id}/folders?path=${encodeURIComponent('standards-v2')}&recursive=1`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + aliceKbToken },
    })).status, 200)

    // ── Regression: B-14/B-15 concurrent parts & completing race preserves part files ─
    await adminCall('PATCH', '/admin/api/kb/quota', { maxFileBytes: 10 * 1024 * 1024 })
    const concPayload = Buffer.alloc(partSize + 4096)
    for (let i = 0; i < concPayload.length; i += 1) concPayload[i] = (i * 17 + 3) & 0xff
    const concSha = sha256Hex(concPayload)
    const concInit = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: spaceA.id,
      relPath: 'chunked/concurrent-parts.bin',
      totalBytes: concPayload.length,
      partSizeBytes: partSize,
      expectedSha256: concSha,
    })
    assert.equal(concInit.status, 201)
    const concId = concInit.body.uploadId
    const [concPut0, concPut1] = await Promise.all([
      adminCall('PUT', `/admin/api/kb/uploads/${concId}/parts/0`, concPayload.subarray(0, partSize)),
      adminCall('PUT', `/admin/api/kb/uploads/${concId}/parts/1`, concPayload.subarray(partSize)),
    ])
    assert.equal(concPut0.status, 200)
    assert.equal(concPut1.status, 200)
    const concStatus = await adminCall('GET', `/admin/api/kb/uploads/${concId}`)
    assert.equal(concStatus.status, 200)
    assert.deepEqual(concStatus.body.uploadedParts, [0, 1], 'concurrent part uploads must not lose parts_json entries')

    // Simulate concurrent completeChunkedUpload holding status = 'completing'
    const concDir = join(phaseKbDir, phaseTenant, '.uploads', concId)
    const part0File = join(concDir, 'part-0.bin')
    assert.equal(existsSync(part0File), true)
    await db.run(
      "UPDATE kb_upload_sessions SET status = 'completing' WHERE tenant_id = $1 AND id = $2",
      [phaseTenant, concId],
    )
    const lateRetry = await adminCall('PUT', `/admin/api/kb/uploads/${concId}/parts/0`, concPayload.subarray(0, partSize))
    assert.equal(lateRetry.status, 409, 'part upload during completing must return 409')
    assert.equal(existsSync(part0File), true, 'rejected late part upload must NOT delete existing valid part-0.bin')
    const leftoverTmp = readdirSync(concDir).filter(name => name.endsWith('.tmp'))
    assert.equal(leftoverTmp.length, 0, 'rejected late part upload must clean up its tmp file')
    await db.run(
      "UPDATE kb_upload_sessions SET status = 'uploading' WHERE tenant_id = $1 AND id = $2",
      [phaseTenant, concId],
    )
    const concComplete = await adminCall('POST', `/admin/api/kb/uploads/${concId}/complete`, {})
    assert.equal(concComplete.status, 201)
    assert.equal(concComplete.body.sha256, concSha)

    // ── Regression: S-01 active chunked uploads counted toward space quota ────
    const quotaSpace = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: 'Quota Space',
      slug: 'quota-space',
      syncPolicy: 'optional',
      quotaBytes: 1024 * 1024,
    })).body
    assert.ok(quotaSpace?.id)
    const qInit1 = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: quotaSpace.id,
      relPath: 'q/first.bin',
      totalBytes: 700 * 1024,
      partSizeBytes: partSize,
    })
    assert.equal(qInit1.status, 201)
    const qInit2 = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: quotaSpace.id,
      relPath: 'q/second.bin',
      totalBytes: 500 * 1024,
      partSizeBytes: partSize,
    })
    assert.equal(qInit2.status, 413, 'in-flight chunked upload bytes must be counted against space quota')
    assert.equal(qInit2.body.error, 'kb_space_quota_exceeded')
    await adminCall('DELETE', `/admin/api/kb/uploads/${qInit1.body.uploadId}`)
    const qInit2Retry = await adminCall('POST', '/admin/api/kb/uploads', {
      spaceId: quotaSpace.id,
      relPath: 'q/second.bin',
      totalBytes: 500 * 1024,
      partSizeBytes: partSize,
    })
    assert.equal(qInit2Retry.status, 201)

    // ── Regression: S-02 invalid partIndex/header drains large PUT body cleanly ─
    const badPartIdx = await adminCall(
      'PUT',
      `/admin/api/kb/uploads/${qInit2Retry.body.uploadId}/parts/not-a-number`,
      Buffer.alloc(256 * 1024, 0x22),
    )
    assert.equal(badPartIdx.status, 400)
    assert.equal(badPartIdx.body.error, 'invalid_part_index')
    const badHeaderRes = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(qInit2Retry.body.uploadId)}/parts/0`, {
      method: 'PUT',
      headers: {
        authorization: 'Bearer ' + aliceKbToken,
        'content-type': 'application/octet-stream',
        'x-kb-part-sha256': '%E0%A4%A',
      },
      body: Buffer.alloc(256 * 1024, 0x23),
    })
    assert.equal(badHeaderRes.status, 400)
    assert.equal((await badHeaderRes.json()).error, 'invalid_kb_header')
    await adminCall('DELETE', `/admin/api/kb/uploads/${qInit2Retry.body.uploadId}`)

    // ── Regression: B-06 ticket redemption revalidates device/session & run lease/allowlist ─
    const b06Doc = (await adminCall('POST', `/admin/api/kb/spaces/${boundarySrc.id}/documents`, Buffer.from('B06_TICKET_PAYLOAD', 'utf8'), {
      'X-KB-Rel-Path': encodeURIComponent('b06/check.txt'),
    })).body
    assert.ok(b06Doc?.id)
    const ticketDev = await enrollDevice(base, 'alice@dcu.test', PROTOCOL_VERSION)
    const ticketDesired = verifyDocument(await (await ticketDev.signedFetch('GET', API.desiredState)).json(), keys)
    assert.equal(ticketDesired.ok, true)
    const ticketDevKbToken = ticketDesired.value.credentials?.DSMATRIX_KB_TOKEN
    assert.ok(typeof ticketDevKbToken === 'string' && ticketDevKbToken.startsWith('kb-dsmatrix-'))

    const devTicketIssue = await fetch(base + `${API.knowledgeDocuments}/${encodeURIComponent(b06Doc.id)}/ticket`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ticketDevKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'download' }),
    })
    assert.equal(devTicketIssue.status, 200)
    const devTicket = await devTicketIssue.json()
    assert.equal((await fetch(base + devTicket.url)).status, 200)
    assert.equal((await fetch(base + devTicket.url, { method: 'HEAD' })).status, 200)

    // Session revoked -> ticket rejected with 401
    await db.run(
      "UPDATE sessions SET revoked = 1, revoked_reason = 'session_revoked' WHERE tenant_id = $1 AND device_id = $2",
      [phaseTenant, ticketDev.deviceId],
    )
    assert.equal((await fetch(base + devTicket.url)).status, 401, 'revoked device session must invalidate issued ticket')

    // Restore session -> works again; revoke device status -> rejected with 401
    await db.run(
      'UPDATE sessions SET revoked = 0, revoked_reason = NULL WHERE tenant_id = $1 AND device_id = $2',
      [phaseTenant, ticketDev.deviceId],
    )
    assert.equal((await fetch(base + devTicket.url)).status, 200)
    await db.run(
      "UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND id = $2",
      [phaseTenant, ticketDev.deviceId],
    )
    assert.equal((await fetch(base + devTicket.url)).status, 401, 'revoked device must invalidate issued ticket')

    // Restore device status, revoke kb_device_tokens -> rejected with 401
    await db.run(
      "UPDATE devices SET status = 'active' WHERE tenant_id = $1 AND id = $2",
      [phaseTenant, ticketDev.deviceId],
    )
    await db.run(
      'DELETE FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2',
      [phaseTenant, ticketDev.deviceId],
    )
    assert.equal((await fetch(base + devTicket.url)).status, 401, 'deleted kb_device_tokens must invalidate issued ticket')

    // Run-scoped ticket: revalidates active task_runs lease/cancellation and allowed space set
    const runId = 'run_b06_' + Date.now()
    const runNow = Date.now()
    await db.run(
      `INSERT INTO task_runs (
        id, tenant_id, trigger_kind, user_id, prompt, status, lease_expires_at, cancelled, queued_at
      ) VALUES ($1, $2, 'manual', $3, 'b06 test', 'running', $4, 0, $5)`,
      [runId, phaseTenant, alice.id, runNow + 600_000, runNow],
    )
    const { token: runKbToken } = await ksZeroTrunc.issueRunToken(runId, alice.id, [boundarySrc.id], runNow + 600_000)
    const runTicketIssue = await fetch(base + `${API.knowledgeDocuments}/${encodeURIComponent(b06Doc.id)}/ticket`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'download' }),
    })
    assert.equal(runTicketIssue.status, 200)
    const runTicket = await runTicketIssue.json()
    assert.equal((await fetch(base + runTicket.url)).status, 200)

    // Cancel task run -> ticket must fail with 401
    await db.run('UPDATE task_runs SET cancelled = 1 WHERE tenant_id = $1 AND id = $2', [phaseTenant, runId])
    assert.equal((await fetch(base + runTicket.url)).status, 401, 'cancelled run must invalidate run ticket')

    // Uncancel run, narrow run allowlist to exclude boundarySrc -> ticket must fail with 403
    await db.run('UPDATE task_runs SET cancelled = 0 WHERE tenant_id = $1 AND id = $2', [phaseTenant, runId])
    await db.run(
      'UPDATE kb_run_tokens SET allowed_space_ids_json = $1 WHERE tenant_id = $2 AND run_id = $3',
      [JSON.stringify([boundaryDst.id]), phaseTenant, runId],
    )
    assert.equal((await fetch(base + runTicket.url)).status, 403, 'space outside run allowlist must fail with 403 at redemption')

    console.log('✓ delivery-limits-and-chunked-uploads phase passed')
  } finally {
    if (app !== undefined) await app.close()
    else if (db !== undefined) await db.close()
  }
  await runReviewRc14KnowledgeRegressions()
}
