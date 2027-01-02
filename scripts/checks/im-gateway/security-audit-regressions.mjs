import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import {
  adapterHttpRequest,
  assertSafeImEndpointUrl,
  connectAdapterWebSocket,
  formatMarkdownForFeishu,
  formatMarkdownForProvider,
  isImEndpointHostAllowlisted,
  stripRichMarkdown,
  toInboundFileAttachment,
} from '@dsmatrix/im-adapters'
import { wecomAibotDriver } from '../../../packages/im-adapters/src/drivers/wecom-aibot.ts'
import { AccountReconciler } from '../../../packages/im-gateway/src/reconciler.ts'
import { createApp } from '../../../apps/server/src/app.ts'
import { putArtifactBlobFromBuffer } from '../../../apps/server/src/artifacts.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import {
  attachInputAttachmentsToRun,
  copyRunInputAttachments,
  ingestInboundAttachments,
  listRunInputAttachments,
} from '../../../apps/server/src/im/inbound-attachments.ts'
import {
  decodeTextAttachmentForDlp,
  encodeTextAttachmentAfterDlp,
} from '../../../apps/server/src/im/outbound-format.ts'
import { findPendingInteractiveUserQuestionForRun } from '../../../apps/server/src/im/question-reply.ts'
import {
  verifyDingTalkWebhook,
  verifyFeishuWebhook,
  verifyWeComWebhook,
} from '../../../apps/server/src/im/webhooks.ts'
import {
  WS_GUID,
  closeHttpServer,
  createWeComWsStub,
  reqJson,
  restoreEnvVar,
} from './stubs.mjs'

function buildCustomZip(entries, opts = {}) {
  const localParts = []
  const cdParts = []
  let offset = 0
  const entryOffsets = []

  for (const entry of entries) {
    const cdNameBuf = Buffer.from(entry.name, 'utf8')
    const lfhNameBuf = Buffer.from(entry.lfhName ?? entry.name, 'utf8')
    const rawData = entry.data ?? Buffer.alloc(0)
    const method = entry.method ?? 0
    const payload = method === 8 ? deflateRawSync(rawData) : rawData
    const compSize = entry.compSizeOverride ?? payload.byteLength
    const uncompSize = entry.uncompSizeOverride ?? rawData.byteLength
    const lfhCompSize = entry.lfhCompSizeOverride ?? compSize
    const lfhUncompSize = entry.lfhUncompSizeOverride ?? uncompSize
    const flags = entry.flags ?? 0x0800
    const lfhExtra = entry.lfhExtra ?? Buffer.alloc(0)
    const cdExtra = entry.cdExtra ?? Buffer.alloc(0)
    const dataDescriptor = entry.dataDescriptor ?? Buffer.alloc(0)
    const lfhOff = entry.reuseLfhIndex !== undefined ? entryOffsets[entry.reuseLfhIndex] : offset
    entryOffsets.push(lfhOff)

    if (entry.reuseLfhIndex === undefined) {
      const lfh = Buffer.alloc(30)
      lfh.writeUInt32LE(0x04034b50, 0)
      lfh.writeUInt16LE(20, 4)
      lfh.writeUInt16LE(flags, 6)
      lfh.writeUInt16LE(method, 8)
      lfh.writeUInt32LE(0, 10)
      lfh.writeUInt32LE(0, 14)
      lfh.writeUInt32LE(lfhCompSize, 18)
      lfh.writeUInt32LE(lfhUncompSize, 22)
      lfh.writeUInt16LE(lfhNameBuf.byteLength, 26)
      lfh.writeUInt16LE(lfhExtra.byteLength, 28)
      localParts.push(lfh, lfhNameBuf, lfhExtra, payload, dataDescriptor)
      offset += lfh.byteLength + lfhNameBuf.byteLength + lfhExtra.byteLength + payload.byteLength + dataDescriptor.byteLength
    }

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(flags, 8)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt32LE(0, 12)
    cdh.writeUInt32LE(0, 16)
    cdh.writeUInt32LE(compSize, 20)
    cdh.writeUInt32LE(uncompSize, 24)
    cdh.writeUInt16LE(cdNameBuf.byteLength, 28)
    cdh.writeUInt16LE(cdExtra.byteLength, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt16LE(0, 34)
    cdh.writeUInt16LE(0, 36)
    cdh.writeUInt32LE(0, 38)
    cdh.writeUInt32LE(lfhOff, 42)
    cdParts.push(cdh, cdNameBuf, cdExtra)
  }

  const cdBuf = Buffer.concat(cdParts)
  if (opts.zip64 === true) {
    const eocd64Offset = offset + cdBuf.byteLength
    const eocd64 = Buffer.alloc(56)
    eocd64.writeUInt32LE(0x06064b50, 0)
    eocd64.writeBigUInt64LE(44n, 4)
    eocd64.writeUInt16LE(45, 12)
    eocd64.writeUInt16LE(45, 14)
    eocd64.writeUInt32LE(0, 16)
    eocd64.writeUInt32LE(0, 20)
    eocd64.writeBigUInt64LE(BigInt(entries.length), 24)
    eocd64.writeBigUInt64LE(BigInt(entries.length), 32)
    eocd64.writeBigUInt64LE(BigInt(opts.cdSizeOverride ?? cdBuf.byteLength), 40)
    eocd64.writeBigUInt64LE(BigInt(opts.cdOffsetOverride ?? offset), 48)

    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeUInt32LE(0, 4)
    locator.writeBigUInt64LE(BigInt(eocd64Offset), 8)
    locator.writeUInt32LE(1, 16)

    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(0xffff, 8)
    eocd.writeUInt16LE(0xffff, 10)
    eocd.writeUInt32LE(0xffffffff, 12)
    eocd.writeUInt32LE(0xffffffff, 16)
    eocd.writeUInt16LE(0, 20)
    return Buffer.concat([...localParts, cdBuf, eocd64, locator, eocd])
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(opts.cdSizeOverride ?? cdBuf.byteLength, 12)
  eocd.writeUInt32LE(opts.cdOffsetOverride ?? offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

function encodeUnmaskedServerFrame(opcode, payload) {
  const len = payload.byteLength
  let hdr
  if (len < 126) {
    hdr = Buffer.from([0x80 | (opcode & 0x0f), len])
  } else {
    hdr = Buffer.alloc(4)
    hdr[0] = 0x80 | (opcode & 0x0f)
    hdr[1] = 126
    hdr.writeUInt16BE(len, 2)
  }
  return Buffer.concat([hdr, payload])
}

export function registerSecurityAuditRegressionsTests(sharedServerSecret) {
  test('Security Audit Target 1: OOXML/ZIP64 bomb, LFH-vs-CD spoofing, macro/external-rels, and attachment bounds', async () => {
    const baseEntries = [
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8'), method: 8 },
      { name: 'word/document.xml', data: Buffer.from('<w:document/>', 'utf8'), method: 8 },
    ]

    // 1. Valid ZIP64 DOCX with a safe external hyperlink relationship must pass.
    const validZip64Docx = buildCustomZip([
      ...baseEntries,
      {
        name: 'word/_rels/document.xml.rels',
        method: 8,
        data: Buffer.from(
          '<Relationships><!-- TargetMode="External" --><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://dsmatrix.example/docs?a=1&amp;b=2" TargetMode=" External "/></Relationships>',
          'utf8',
        ),
      },
    ], { zip64: true })
    const validRes = toInboundFileAttachment('ok_z64', validZip64Docx, 0, 'ok.docx')
    assert.equal(validRes.downloadError, undefined, `valid ZIP64 DOCX with external hyperlink must pass: ${validRes.downloadError}`)

    // 1a. UTF-16LE [Content_Types].xml carrying macroEnabled must be decoded and rejected (fail-closed).
    const utf16MacroCt = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('<Types><Override ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>', 'utf16le'),
    ])
    const utf16MacroDocx = buildCustomZip([
      { name: '[Content_Types].xml', data: utf16MacroCt, method: 8 },
      { name: 'word/document.xml', data: Buffer.from('<w:document/>', 'utf8'), method: 8 },
    ])
    assert.equal(
      toInboundFileAttachment('utf16_macro', utf16MacroDocx, 0, 'utf16-macro.docx').downloadError,
      'unsupported_file_format',
      'UTF-16LE [Content_Types].xml macro bypass must be rejected',
    )

    // 1a2. Dot-segment ./[Content_Types].xml duplicate/bypass entry must be rejected.
    const dotSegDocx = buildCustomZip([
      ...baseEntries,
      { name: './[Content_Types].xml', data: Buffer.from('<Types><Override ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>', 'utf8'), method: 8 },
    ])
    assert.equal(
      toInboundFileAttachment('dot_seg', dotSegDocx, 0, 'dot-seg.docx').downloadError,
      'unsupported_file_format',
      'entry containing ./ segment must be rejected',
    )

    // 1a3. Non-metadata DEFLATE entry with spoofed small uncompSize must be rejected when actual inflated size disagrees.
    const realDocPayload = Buffer.from('<w:document>' + 'x'.repeat(4096) + '</w:document>', 'utf8')
    const spoofedUncompDocx = buildCustomZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8'), method: 8 },
      { name: 'word/document.xml', data: realDocPayload, method: 8, uncompSizeOverride: 32, lfhUncompSizeOverride: 32 },
    ])
    assert.equal(
      toInboundFileAttachment('spoof_uncomp', spoofedUncompDocx, 0, 'spoof-uncomp.docx').downloadError,
      'unsupported_file_format',
      'DEFLATE entry whose actual inflated length disagrees with declared uncompSize must be rejected',
    )

    // 1b. Valid GPBF bit-3 (0x0008) streaming DOCX with 16-byte signatured, 12-byte signatureless, and 24-byte ZIP64 Data Descriptors.
    const makeDd16 = (comp, uncomp) => {
      const dd = Buffer.alloc(16)
      dd.writeUInt32LE(0x08074b50, 0)
      dd.writeUInt32LE(0, 4)
      dd.writeUInt32LE(comp, 8)
      dd.writeUInt32LE(uncomp, 12)
      return dd
    }
    const makeDd12 = (comp, uncomp) => {
      const dd = Buffer.alloc(12)
      dd.writeUInt32LE(0, 0)
      dd.writeUInt32LE(comp, 4)
      dd.writeUInt32LE(uncomp, 8)
      return dd
    }
    const makeDd24 = (comp, uncomp) => {
      const dd = Buffer.alloc(24)
      dd.writeUInt32LE(0x08074b50, 0)
      dd.writeUInt32LE(0, 4)
      dd.writeBigUInt64LE(BigInt(comp), 8)
      dd.writeBigUInt64LE(BigInt(uncomp), 16)
      return dd
    }
    const ctXml = Buffer.from('<Types/>', 'utf8')
    const docXml = Buffer.from('<w:document><w:body/></w:document>', 'utf8')
    const relsXml = Buffer.from('<Relationships/>', 'utf8')
    const ctDeflated = deflateRawSync(ctXml)
    const docDeflated = deflateRawSync(docXml)
    const streamingDocx = buildCustomZip([
      {
        name: '[Content_Types].xml',
        data: ctXml,
        method: 8,
        flags: 0x0808,
        lfhCompSizeOverride: 0,
        lfhUncompSizeOverride: 0,
        dataDescriptor: makeDd16(ctDeflated.byteLength, ctXml.byteLength),
      },
      {
        name: 'word/document.xml',
        data: docXml,
        method: 8,
        flags: 0x0808,
        lfhCompSizeOverride: 0,
        lfhUncompSizeOverride: 0,
        dataDescriptor: makeDd12(docDeflated.byteLength, docXml.byteLength),
      },
      {
        name: '_rels/.rels',
        data: relsXml,
        method: 0,
        flags: 0x0808,
        lfhCompSizeOverride: 0,
        lfhUncompSizeOverride: 0,
        dataDescriptor: makeDd24(relsXml.byteLength, relsXml.byteLength),
      },
    ])
    assert.equal(
      toInboundFileAttachment('ok_stream_bit3', streamingDocx, 0, 'stream.docx').downloadError,
      undefined,
      'valid GPBF bit-3 streaming DOCX with data descriptors must pass',
    )

    // 1c. ZIP64 LFH extra field validation: matching 16-byte layout & minimal 8-byte layout pass; mismatch fails closed.
    const makeZ64Extra16 = (uncomp, comp) => {
      const ex = Buffer.alloc(20)
      ex.writeUInt16LE(0x0001, 0)
      ex.writeUInt16LE(16, 2)
      ex.writeBigUInt64LE(BigInt(uncomp), 4)
      ex.writeBigUInt64LE(BigInt(comp), 12)
      return ex
    }
    const makeZ64Extra8 = (val) => {
      const ex = Buffer.alloc(12)
      ex.writeUInt16LE(0x0001, 0)
      ex.writeUInt16LE(8, 2)
      ex.writeBigUInt64LE(BigInt(val), 4)
      return ex
    }
    const validZ64Lfh = buildCustomZip([
      {
        name: '[Content_Types].xml',
        data: ctXml,
        method: 8,
        lfhCompSizeOverride: 0xffffffff,
        lfhUncompSizeOverride: 0xffffffff,
        lfhExtra: makeZ64Extra16(ctXml.byteLength, ctDeflated.byteLength),
      },
      {
        name: 'word/document.xml',
        data: docXml,
        method: 8,
        lfhCompSizeOverride: 0xffffffff,
        lfhExtra: makeZ64Extra8(docDeflated.byteLength),
      },
    ], { zip64: true })
    assert.equal(
      toInboundFileAttachment('ok_z64_lfh', validZ64Lfh, 0, 'z64lfh.docx').downloadError,
      undefined,
      'valid ZIP64 LFH extra fields must pass',
    )
    const badZ64Lfh = buildCustomZip([
      {
        name: '[Content_Types].xml',
        data: ctXml,
        method: 8,
        lfhCompSizeOverride: 0xffffffff,
        lfhUncompSizeOverride: 0xffffffff,
        lfhExtra: makeZ64Extra16(ctXml.byteLength + 10, ctDeflated.byteLength),
      },
      { name: 'word/document.xml', data: docXml, method: 8 },
    ], { zip64: true })
    assert.equal(
      toInboundFileAttachment('bad_z64_lfh', badZ64Lfh, 0, 'badz64lfh.docx').downloadError,
      'unsupported_file_format',
      'mismatched ZIP64 LFH extra field sizes must be rejected',
    )

    // 2. ZIP64 CD overlapping ZIP64 EOCD must be rejected.
    const overlapZ64 = buildCustomZip(baseEntries, { zip64: true, cdSizeOverride: 2000 })
    assert.equal(toInboundFileAttachment('bad_z64_cd', overlapZ64, 0, 'bad.docx').downloadError, 'unsupported_file_format')

    // 3. Multi-entry sub-1MiB aggregate compression ratio ZIP bomb (>100:1 against archive size) must be rejected.
    const zeroChunk = Buffer.alloc(600 * 1024, 0)
    const bombEntries = [...baseEntries]
    for (let i = 0; i < 6; i += 1) {
      bombEntries.push({ name: `word/pad_${String(i)}.xml`, data: zeroChunk, method: 8 })
    }
    const multiEntryBomb = buildCustomZip(bombEntries)
    assert.equal(
      toInboundFileAttachment('agg_bomb', multiEntryBomb, 0, 'bomb.docx').downloadError,
      'unsupported_file_format',
      'multi-entry sub-1MiB aggregate ratio bomb must be rejected',
    )

    // 4. Overlapping LFH reference (two CD entries pointing to same LFH offset) must be rejected.
    const overlappingLfh = buildCustomZip([
      ...baseEntries,
      { name: 'word/dup_ref.xml', data: Buffer.from('<w:p/>'), method: 8, reuseLfhIndex: 1 },
    ])
    assert.equal(
      toInboundFileAttachment('overlap_lfh', overlappingLfh, 0, 'overlap.docx').downloadError,
      'unsupported_file_format',
      'overlapping LFH entries must be rejected',
    )

    // 5. LFH-vs-CD filename spoofing must be rejected.
    const spoofedLfhName = buildCustomZip([
      ...baseEntries,
      { name: 'word/safe.xml', lfhName: 'word/vbaProject.bin', data: Buffer.from('x'), method: 0 },
    ])
    assert.equal(
      toInboundFileAttachment('spoof_lfh', spoofedLfhName, 0, 'spoof.docx').downloadError,
      'unsupported_file_format',
      'LFH vs CD filename mismatch must be rejected',
    )

    // 6. Duplicate normalized entry names must be rejected.
    const duplicateEntry = buildCustomZip([
      ...baseEntries,
      { name: 'WORD/DOCUMENT.XML', data: Buffer.from('<w:document/>'), method: 0 },
    ])
    assert.equal(
      toInboundFileAttachment('dup_name', duplicateEntry, 0, 'dup.docx').downloadError,
      'unsupported_file_format',
      'duplicate normalized OOXML entry names must be rejected',
    )

    // 7. Macro, XLM macrosheet, ActiveX, macroEnabled Content_Types, XXE, and external template/OLE rels must be rejected.
    const xlmMacroXlsx = buildCustomZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
      { name: 'xl/macrosheets/sheet1.xml', data: Buffer.from('<macrosheet/>') },
    ])
    assert.equal(toInboundFileAttachment('xlm', xlmMacroXlsx, 0, 'sheet.xlsx').downloadError, 'unsupported_file_format')

    const activeXDocx = buildCustomZip([
      ...baseEntries,
      { name: 'word/activeX/activeX1.bin', data: Buffer.from('ctl') },
    ])
    assert.equal(toInboundFileAttachment('activex', activeXDocx, 0, 'ctl.docx').downloadError, 'unsupported_file_format')

    const macroContentTypeDocx = buildCustomZip([
      {
        name: '[Content_Types].xml',
        method: 8,
        data: Buffer.from('<Types><Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>'),
      },
      { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
    ])
    assert.equal(toInboundFileAttachment('macro_ct', macroContentTypeDocx, 0, 'renamed.docx').downloadError, 'unsupported_file_format')

    const xxeContentTypeDocx = buildCustomZip([
      { name: '[Content_Types].xml', data: Buffer.from('<!DOCTYPE foo [<!ENTITY xxe "test">]><Types/>') },
      { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
    ])
    assert.equal(toInboundFileAttachment('xxe_ct', xxeContentTypeDocx, 0, 'xxe.docx').downloadError, 'unsupported_file_format')

    const externalTemplateDocx = buildCustomZip([
      ...baseEntries,
      {
        name: 'word/_rels/settings.xml.rels',
        method: 8,
        data: Buffer.from(
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://example.invalid/template.dotm" TargetMode="External"/></Relationships>',
        ),
      },
    ])
    assert.equal(
      toInboundFileAttachment('ext_tpl', externalTemplateDocx, 0, 'tpl.docx').downloadError,
      'unsupported_file_format',
      'external attachedTemplate relationship must be rejected',
    )

    const externalFileHyperlinkDocx = buildCustomZip([
      ...baseEntries,
      {
        name: 'word/_rels/document.xml.rels',
        data: Buffer.from(
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="file:///etc/hosts" TargetMode="External"/></Relationships>',
        ),
      },
    ])
    assert.equal(
      toInboundFileAttachment('ext_file_link', externalFileHyperlinkDocx, 0, 'link.docx').downloadError,
      'unsupported_file_format',
      'external file:// hyperlink relationship must be rejected',
    )

    // 7b. XML numeric entity obfuscation bypasses in [Content_Types].xml and *.rels must be rejected.
    const entityMacroCt = buildCustomZip([
      {
        name: '[Content_Types].xml',
        data: Buffer.from('<Types><Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.&#x6d;acroEnabled.main+xml"/></Types>'),
      },
      { name: 'word/document.xml', data: Buffer.from('<w:document/>') },
    ])
    assert.equal(toInboundFileAttachment('ent_macro_ct', entityMacroCt, 0, 'ent.docx').downloadError, 'unsupported_file_format')

    const entityExtTpl = buildCustomZip([
      ...baseEntries,
      {
        name: 'word/_rels/settings.xml.rels',
        data: Buffer.from(
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://example.invalid/t.dotm" TargetMode="&#69;xternal"/></Relationships>',
        ),
      },
    ])
    assert.equal(toInboundFileAttachment('ent_ext_tpl', entityExtTpl, 0, 'enttpl.docx').downloadError, 'unsupported_file_format')

    const entityFileTarget = buildCustomZip([
      ...baseEntries,
      {
        name: 'word/_rels/document.xml.rels',
        data: Buffer.from(
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="&#102;ile:///etc/passwd" TargetMode="External"/></Relationships>',
        ),
      },
    ])
    assert.equal(toInboundFileAttachment('ent_file', entityFileTarget, 0, 'entfile.docx').downloadError, 'unsupported_file_format')

    // 8. Trailing-dot extension spoofing must be rejected instead of falling back to declaredMime.
    const trailingDotRes = toInboundFileAttachment('trail_dot', Buffer.from('echo hello'), 0, 'runner.exe.', 'text/plain')
    assert.equal(trailingDotRes.downloadError, 'unsupported_file_format')

    // 9. Direct ingestInboundAttachments enforces MAX_WIRE_BASE64_CHARS before decoding,
    // and copyRunInputAttachments preserves monotonic sort_order onto non-empty target runs.
    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-audit1-'))
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(dir, 'audit1.sqlite')}`
    let db
    let app
    try {
      db = await openDb(dbUrl)
      const cfg = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_TENANT_ID: `audit1-${randomBytes(4).toString('hex')}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ARTIFACTS_DIR: join(dir, 'artifacts'),
      })
      app = await createApp({ db, config: cfg })
      const tenantId = app.store.tenantId
      const oversizedBase64 = 'A'.repeat(15 * 1024 * 1024 + 4)
      const ingested = await ingestInboundAttachments(db, tenantId, cfg.artifactsDir, [
        { kind: 'file', ref: 'huge_b64', name: 'huge.txt', dataBase64: oversizedBase64 },
      ])
      assert.equal(ingested.stored.length, 0)
      assert.equal(ingested.failed[0]?.error, 'file_too_large')

      const admin = await app.store.createUser({ name: 'Audit Admin', role: 'admin' })
      const svc = await app.store.createServiceAccount({ name: 'Audit Svc', ownerUserId: admin.id })
      const job = await app.automationStore.saveJob(undefined, {
        name: 'order-job',
        ownerUserId: svc.id,
        prompt: 'test',
        scheduleKind: 'daily',
        scheduleExpr: '12:00',
        timeZone: 'UTC',
      }, admin.id, admin)
      const runFrom = await app.automationStore.enqueueRunForJob(job, 'im', admin.id)
      const runTo = await app.automationStore.enqueueRunForJob(job, 'im', admin.id)
      const b0 = await putArtifactBlobFromBuffer(db, tenantId, cfg.artifactsDir, Buffer.from('existing'))
      const b1 = await putArtifactBlobFromBuffer(db, tenantId, cfg.artifactsDir, Buffer.from('copied-1'))
      const b2 = await putArtifactBlobFromBuffer(db, tenantId, cfg.artifactsDir, Buffer.from('copied-2'))
      await attachInputAttachmentsToRun(db, tenantId, runTo.id, [{ fileName: '0-existing.txt', mimeType: 'text/plain', sha256: b0.sha256, sizeBytes: b0.sizeBytes }])
      await attachInputAttachmentsToRun(db, tenantId, runFrom.id, [
        { fileName: '1-first.txt', mimeType: 'text/plain', sha256: b1.sha256, sizeBytes: b1.sizeBytes },
        { fileName: '2-second.txt', mimeType: 'text/plain', sha256: b2.sha256, sizeBytes: b2.sizeBytes },
      ])
      await copyRunInputAttachments(db, tenantId, runFrom.id, runTo.id)
      const listed = (await listRunInputAttachments(db, tenantId, runTo.id)).map((a) => a.fileName)
      assert.deepEqual(listed, ['0-existing.txt', '1-first.txt', '2-second.txt'])
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Security Audit Target 2: Webhook fail-closed chatType/replay, WS control frame guard, and driver disconnect awaiting in-flight inbound', async () => {
    // 1. Feishu webhook fail-closed chat_type='topic' and deterministic fallback dedupKey when message_id/event_id/nonce absent.
    const fsTopic = verifyFeishuWebhook(
      JSON.stringify({
        token: 'verify-tok-1',
        event: { message: { chat_id: 'oc_topic_1', chat_type: 'topic', content: JSON.stringify({ text: 'hello' }) } },
      }),
      {},
      { verificationToken: 'verify-tok-1', apiBase: 'https://open.feishu.cn' },
    )
    assert.equal(fsTopic.chatType, 'group', 'Feishu webhook topic chat must fail-closed to group')
    assert.ok(fsTopic.dedupKey !== null && fsTopic.dedupKey.startsWith('fs_sig:'), 'Feishu webhook must always emit a replay dedupKey')
    const fsNonStringType = verifyFeishuWebhook(
      JSON.stringify({
        token: 'verify-tok-1',
        event: { message: { chat_id: 'oc_num_1', chat_type: 2, content: JSON.stringify({ text: 'hello' }) } },
      }),
      {},
      { verificationToken: 'verify-tok-1', apiBase: 'https://open.feishu.cn' },
    )
    assert.equal(fsNonStringType.chatType, 'group', 'Feishu webhook non-string chat_type must fail-closed to group')

    const fsMissingType = verifyFeishuWebhook(
      JSON.stringify({
        token: 'verify-tok-1',
        event: { message: { chat_id: 'oc_missing_1', content: JSON.stringify({ text: 'hello' }) } },
      }),
      {},
      { verificationToken: 'verify-tok-1', apiBase: 'https://open.feishu.cn' },
    )
    assert.equal(fsMissingType.chatType, 'group', 'Feishu webhook missing chat_type must fail-closed to group')

    // 2. DingTalk webhook unknown or missing conversationType fails closed to group.
    const dtTs = String(Date.now())
    const dtSig = createHmac('sha256', 'dt-sec-1').update(`${dtTs}\ndt-sec-1`).digest('base64')
    const dtTopic = verifyDingTalkWebhook(
      JSON.stringify({ conversationId: 'cid_topic', conversationType: 'topic', msgId: 'm_dt_1', text: { content: 'hi' } }),
      { timestamp: dtTs, sign: dtSig },
      { signSecret: 'dt-sec-1', apiBase: 'https://api.dingtalk.com' },
    )
    assert.equal(dtTopic.chatType, 'group', 'DingTalk webhook unknown conversationType must fail-closed to group')
    const dtMissing = verifyDingTalkWebhook(
      JSON.stringify({ conversationId: 'cid_missing', msgId: 'm_dt_missing', text: { content: 'hi' } }),
      { timestamp: dtTs, sign: dtSig },
      { signSecret: 'dt-sec-1', apiBase: 'https://api.dingtalk.com' },
    )
    assert.equal(dtMissing.chatType, 'group', 'DingTalk webhook missing conversationType must fail-closed to group')

    // 3. WeCom webhook rejects missing nonce or msg_signature.
    const wcTs = String(Math.floor(Date.now() / 1000))
    assert.throws(
      () => verifyWeComWebhook(
        '<xml><Encrypt><![CDATA[abc]]></Encrypt></xml>',
        new URLSearchParams({ timestamp: wcTs, msg_signature: 'deadbeef' }),
        { callbackToken: 'tok', callbackAesKey: 'a'.repeat(43), corpId: 'corp_1', apiBase: 'https://qyapi.weixin.qq.com' },
      ),
      /missing_im_signature/,
    )

    // 4. RFC 6455 control frame guard: oversized (>125 byte) server ping destroys WS socket cleanly.
    const prevAllowed = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    const wsSockets = new Set()
    let wsServer
    let wecomStub
    let wcConn
    try {
      process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'
      const wsErrors = []
      wsServer = createServer((_req, res) => { res.writeHead(426); res.end() })
      wsServer.on('upgrade', (req, socket) => {
        wsSockets.add(socket)
        socket.on('close', () => wsSockets.delete(socket))
        socket.on('error', () => wsSockets.delete(socket))
        const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        if (req.url === '/frag-ok') {
          const f1 = Buffer.from('hello ', 'utf8')
          const f2 = Buffer.from('frag', 'utf8')
          const f3 = Buffer.from('ment', 'utf8')
          socket.write(Buffer.concat([Buffer.from([0x01, f1.byteLength]), f1]))
          socket.write(Buffer.concat([Buffer.from([0x00, f2.byteLength]), f2]))
          socket.write(Buffer.concat([Buffer.from([0x80, f3.byteLength]), f3]))
        } else {
          socket.write(encodeUnmaskedServerFrame(0x9, Buffer.alloc(130, 0x41)))
        }
      })
      await new Promise((r) => wsServer.listen(0, '127.0.0.1', r))
      const wsPort = String(wsServer.address().port)
      const fragText = await new Promise((resolveText, rejectText) => {
        let sock
        connectAdapterWebSocket(`ws://127.0.0.1:${wsPort}/frag-ok`, {
          onText: (t) => { sock?.close(1000, 'done'); resolveText(t) },
          onError: (err) => rejectText(err),
          onClose: () => undefined,
        }).then((s) => { sock = s }).catch(rejectText)
      })
      assert.equal(fragText, 'hello fragment', 'fragmented RFC 6455 text data frames must remain allowed')

      const badWsUrl = `ws://127.0.0.1:${wsPort}/bad-ctrl`
      let closePromiseResolve
      const closedPromise = new Promise((r) => { closePromiseResolve = r })
      await connectAdapterWebSocket(badWsUrl, {
        onText: () => undefined,
        onError: (err) => { wsErrors.push(err.message) },
        onClose: () => { closePromiseResolve(true) },
      })
      await closedPromise
      assert.ok(wsErrors.some((m) => m.includes('ws_invalid_control_frame')), `oversized control frame must trigger ws_invalid_control_frame, got: ${wsErrors.join(',')}`)

      // 5. WeCom driver disconnect() awaits in-flight onInbound handler completion and fail-closed unknown chattype -> group.
      wecomStub = createWeComWsStub()
      const wcWsUrl = await wecomStub.start()
      let releaseInbound
      let inboundStartedResolve
      const inboundStarted = new Promise((r) => { inboundStartedResolve = r })
      const inboundEvents = []
      let inboundCompleted = false
      wcConn = await wecomAibotDriver.connect(
        {
          accountId: 'acc_wc_lifecycle',
          credentials: { botId: 'bot_lc', secret: 'sec_lc' },
          endpoints: { wsUrl: wcWsUrl },
        },
        {
          onInbound: async (ev) => {
            inboundEvents.push(ev)
            inboundStartedResolve()
            await new Promise((r) => { releaseInbound = r })
            inboundCompleted = true
          },
          onCursor: () => undefined,
          onStatus: () => undefined,
        },
      )
      wecomStub.broadcast({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'req_lc_1' },
        body: {
          msgid: 'msg_lc_1',
          chattype: 'external_group',
          chatid: 'wr_ext_1',
          from: { userid: 'u_lc_1' },
          msgtype: 'text',
          text: { content: '@bot hello' },
        },
      })
      await inboundStarted
      assert.equal(inboundEvents[0]?.chatType, 'group', 'unknown WeCom chattype must fail-closed to group')

      let disconnectSettled = false
      const disconnectPromise = wcConn.disconnect().then(() => { disconnectSettled = true })
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(disconnectSettled, false, 'disconnect() must wait for in-flight onInbound handler to finish')
      releaseInbound()
      await disconnectPromise
      assert.equal(inboundCompleted, true)
      assert.equal(disconnectSettled, true)
      wcConn = undefined

      // 6. AccountReconciler stopAccount aborts in-flight postInbound promptly instead of hanging for 15-30s.
      let abortFired = false
      const reconciler = new AccountReconciler({
        instanceId: 'gw-abort-test',
        poolTag: 'default',
        maxAccounts: 4,
        serverCallbackUrl: 'http://127.0.0.1:1',
        token: 'tok-abort-test',
        fetchImpl: async (url, init) => {
          const urlStr = String(url)
          if (urlStr.endsWith('/internal/im/reconcile')) {
            return new Response(JSON.stringify({ accounts: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (urlStr.endsWith('/internal/im/inbound')) {
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                abortFired = true
                reject(new Error('aborted'))
              }, { once: true })
            })
          }
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
        },
      })
      const fakeEntry = {
        accountId: 'acc_abort_1',
        provider: 'feishu',
        revision: 1,
        conn: undefined,
        status: 'connected',
        lastError: null,
        cursor: undefined,
        stopped: false,
        stopAbort: new AbortController(),
        evictTimer: undefined,
        leaseDeadlineMono: performance.now() + 60_000,
        leaseTimer: undefined,
      }
      reconciler.running.set('acc_abort_1', fakeEntry)
      const postPromise = reconciler.postInbound({
        provider: 'feishu',
        accountId: 'acc_abort_1',
        transportMode: 'gateway',
        kind: 'message',
        chatType: 'p2p',
        externalChatId: 'oc_abort',
        threadId: '',
        sender: { externalUserId: 'ou_abort' },
        messageId: 'm_abort_1',
        text: 'hello',
        mentionedBot: true,
        occurredAt: Date.now(),
      }, fakeEntry).catch(() => 'aborted')
      await Promise.resolve()
      await reconciler.stopAccount('acc_abort_1', fakeEntry)
      assert.equal(await postPromise, 'aborted')
      assert.equal(abortFired, true, 'stopAccount must abort in-flight postInbound immediately')
      await reconciler.close()
    } finally {
      await wcConn?.disconnect().catch(() => undefined)
      await wecomStub?.close().catch(() => undefined)
      for (const sock of wsSockets) sock.destroy()
      await closeHttpServer(wsServer)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowed)
    }
  })

  test('Security Audit Target 3 & 4: Claim-loss isolation, leased-run questions, personal WeChat approval policy, truncation/Markdown DLP, fence balance & proxy SSRF pinning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-audit34-'))
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(dir, 'audit34.sqlite')}`
    const prevAllowed = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    const prevHttpProxy = process.env['HTTP_PROXY']
    const prevNoProxy = process.env['NO_PROXY']
    let db
    let app
    let proxyServer
    try {
      db = await openDb(dbUrl)
      const cfg = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_TENANT_ID: `audit34-${randomBytes(4).toString('hex')}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.example',
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-im-audit34',
        DSMATRIX_ARTIFACTS_DIR: join(dir, 'artifacts'),
      })
      app = await createApp({ db, config: cfg })
      const base = await app.listen()
      cfg.publicUrl = base
      const tenantId = app.store.tenantId

      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-im-audit34' })
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')
      const profRes = await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'Audit34 Policy',
        spec: {
          workspace: { cloudExecutionEnabled: true, defaultKind: 'web' },
          im: { personalDmMode: 'enabled', personalWeixinMode: 'disabled', replyBodyMode: 'summary' },
        },
      }, { cookie: adminCookie })
      await reqJson(base, 'POST', '/admin/api/bindings', { profileId: profRes.json.id, targetType: 'tenant' }, { cookie: adminCookie })

      const alice = await app.store.createUser({ name: 'Alice Audit', email: 'alice-audit34@example.com', role: 'member' })
      const bob = await app.store.createUser({ name: 'Bob Audit', email: 'bob-audit34@example.com', role: 'member' })
      const devId = `dev_a34_${randomUUID().slice(0, 8)}`
      await db.run(
        `INSERT INTO devices (id, tenant_id, user_id, hostname, platform, device_kind, status, remote_dispatch_enabled, public_key, created_at, last_seen_at)
         VALUES ($1, $2, $3, 'ws-a34', 'linux', 'web_managed', 'active', 1, 'pk', $4, $4)`,
        [devId, tenantId, alice.id, Date.now()],
      )
      const ws = await app.webWorkspaceStore.getOrCreateWorkspace(alice.id, {
        workspaceKind: 'web',
        diskQuotaBytes: 1024 * 1024 * 1024,
        memoryLimitBytes: 1024 * 1024 * 1024,
      })
      await db.run(
        `UPDATE web_workspaces SET device_id = $1, status = 'running', internal_endpoint = 'http://127.0.0.1:1' WHERE tenant_id = $2 AND id = $3`,
        [devId, tenantId, ws.id],
      )

      // 1. Leased run pending interactive user_question must be found by findPendingInteractiveUserQuestionForRun.
      const leasedRun = await app.automationStore.createMemberRun({
        userId: alice.id,
        triggeredBy: alice.id,
        targetDeviceId: devId,
        targetWorkspaceId: ws.id,
        prompt: 'interactive check',
        triggerKind: 'im',
      })
      await db.run("UPDATE task_runs SET status = 'leased' WHERE tenant_id = $1 AND id = $2", [tenantId, leasedRun.id])
      const createdQ = await app.approvalStore.createApproval(alice.id, {
        runId: leasedRun.id,
        kind: 'user_question',
        reason: '请选择目标环境',
        payload: { questions: [{ id: 'env', question: '部署到哪个环境？', options: [{ label: 'Staging' }, { label: 'Prod' }] }] },
      })
      await db.run("UPDATE task_runs SET status = 'leased' WHERE tenant_id = $1 AND id = $2", [tenantId, leasedRun.id])
      const foundQ = await findPendingInteractiveUserQuestionForRun(db, tenantId, leasedRun.id)
      assert.equal(foundQ?.id, createdQ.id, 'pending interactive question on leased run must be discoverable')

      // 2. Personal WeChat policy disabled blocks /approve and /answer even when sender owns the personal account.
      const wxAcc = await app.imStore.createAccount({
        provider: 'weixin',
        scope: 'user',
        ownerUserId: alice.id,
        label: 'Alice WX',
        transportMode: 'plugin_gateway',
        credentials: { botToken: 'wx_tok_a34', ilinkUserId: 'wx_alice_a34' },
        createdBy: alice.id,
      })
      const wxDenied = await app.imDispatch.handleInbound({
        provider: 'weixin',
        accountId: wxAcc.id,
        transportMode: 'gateway',
        kind: 'message',
        chatType: 'p2p',
        externalChatId: 'wx_alice_a34',
        threadId: '',
        sender: { externalUserId: 'wx_alice_a34' },
        messageId: 'wx_deny_appr_1',
        text: `/answer ${createdQ.shortCode} 1`,
        mentionedBot: true,
        occurredAt: Date.now(),
      })
      assert.equal(wxDenied.reason, 'personal_weixin_disabled')
      assert.equal((await app.approvalStore.getApproval(createdQ.id))?.status, 'pending')

      // 3. Cross-user approval short-code spoofing (Bob trying to answer Alice's question) must be denied.
      const fsAcc = await app.imStore.createAccount({
        provider: 'feishu',
        scope: 'tenant',
        label: 'Tenant FS',
        transportMode: 'plugin_gateway',
        credentials: { appId: 'cli_a34', appSecret: 'sec_a34' },
        createdBy: 'admin',
      })
      await app.imStore.upsertUserLink('feishu', 'ou_bob_a34', bob.id, 'bind_code')
      const bobSpoof = await app.imDispatch.handleInbound({
        provider: 'feishu',
        accountId: fsAcc.id,
        transportMode: 'gateway',
        kind: 'message',
        chatType: 'p2p',
        externalChatId: 'oc_bob_a34',
        threadId: '',
        sender: { externalUserId: 'ou_bob_a34' },
        messageId: 'fs_bob_spoof_1',
        text: `/answer ${createdQ.shortCode} 2`,
        mentionedBot: true,
        occurredAt: Date.now(),
      })
      assert.equal(bobSpoof.reason, 'forbidden')
      assert.equal((await app.approvalStore.getApproval(createdQ.id))?.status, 'pending')

      // 4. Stale claim loss (`taken_over`) must NOT wipe newer queued messages in im_session_queue.
      const sess = await app.imStore.getOrCreateChatSession({
        accountId: fsAcc.id,
        provider: 'feishu',
        externalChatId: 'oc_alice_queue_a34',
        threadId: '',
        userId: alice.id,
      })
      const q1 = await app.imStore.enqueueSessionMessage({ sessionId: sess.id, messageId: 'm_q1', prompt: 'first queued' })
      const q2 = await app.imStore.enqueueSessionMessage({ sessionId: sess.id, messageId: 'm_q2', prompt: 'second queued' })
      assert.equal(q1.ok, true)
      assert.equal(q2.ok, true)
      const qRows = await db.all('SELECT id FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2 ORDER BY created_at ASC, id ASC', [tenantId, sess.id])
      await app.imStore.updateChatSession(sess.id, { activeRunId: 'pending:live_worker_b' })
      const bindRes = await app.imStore.bindClaimedSessionRunAndAckQueue(sess.id, 'pending:stale_worker_a', leasedRun.id, qRows[0].id, {})
      assert.equal(bindRes, 'taken_over')
      assert.equal(await app.imStore.countSessionQueue(sess.id), 2, 'taken_over must preserve queued messages')

      // 5. Outbound DLP: secret straddling 3,600-char truncation boundary is redacted BEFORE truncation,
      // and Markdown/think-obfuscated secrets are redacted before downstream WeChat/Feishu formatting.
      const syntheticBoundaryToken = 'ghp_9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f'
      const longReplyWithBoundarySecret = 'A'.repeat(3_580) + ' ' + syntheticBoundaryToken + ' ' + 'Z'.repeat(200)
      const termRun = await app.automationStore.createMemberRun({
        userId: alice.id,
        triggeredBy: alice.id,
        targetDeviceId: devId,
        targetWorkspaceId: ws.id,
        prompt: 'boundary dlp test',
        triggerKind: 'im',
        imProvider: 'feishu',
        imChatId: 'oc_dlp_boundary',
        imAccountId: fsAcc.id,
        imSessionId: sess.id,
      })
      await db.run(
        "UPDATE task_runs SET status = 'succeeded', final_reply_text = $1, finished_at = $2 WHERE tenant_id = $3 AND id = $4",
        [longReplyWithBoundarySecret, Date.now(), tenantId, termRun.id],
      )
      const loadedTermRun = await app.automationStore.getRun(termRun.id)
      await app.imOutbound.notifyRunTerminal(loadedTermRun)
      const outboxBoundary = await db.get(
        "SELECT envelope_json FROM im_outbound_deliveries WHERE tenant_id = $1 AND external_chat_id = 'oc_dlp_boundary' ORDER BY created_at DESC LIMIT 1",
        [tenantId],
      )
      const boundaryEnv = JSON.parse(outboxBoundary.envelope_json)
      assert.equal(String(boundaryEnv.body).includes('ghp_9a8b7c6d5e4f'), false, 'truncated secret prefix must never leak across 3,600-char boundary')
      assert.ok(String(boundaryEnv.body).includes('[REDACTED:'), 'boundary secret must be redacted before truncation')

      // 5b. Oversized (>2 MB) final_reply_text must NOT trigger whole-reply DLP scan-limit hiding for benign prefix,
      // must still redact secrets straddling char 3,600, and must preserve truncation notice.
      const hugeReply = 'B'.repeat(3_580) + ' ' + syntheticBoundaryToken + ' ' + 'Y'.repeat(2_200_000)
      const hugeRun = await app.automationStore.createMemberRun({
        userId: alice.id,
        triggeredBy: alice.id,
        targetDeviceId: devId,
        targetWorkspaceId: ws.id,
        prompt: 'huge reply dlp test',
        triggerKind: 'im',
        imProvider: 'feishu',
        imChatId: 'oc_dlp_huge',
        imAccountId: fsAcc.id,
        imSessionId: sess.id,
      })
      await db.run(
        "UPDATE task_runs SET status = 'succeeded', final_reply_text = $1, finished_at = $2 WHERE tenant_id = $3 AND id = $4",
        [hugeReply, Date.now(), tenantId, hugeRun.id],
      )
      await app.imOutbound.notifyRunTerminal(await app.automationStore.getRun(hugeRun.id))
      const outboxHuge = await db.get(
        "SELECT envelope_json FROM im_outbound_deliveries WHERE tenant_id = $1 AND external_chat_id = 'oc_dlp_huge' ORDER BY created_at DESC LIMIT 1",
        [tenantId],
      )
      const hugeBody = String(JSON.parse(outboxHuge.envelope_json).body)
      assert.equal(hugeBody.includes('内容触发安全扫描上限'), false, 'oversized >2 MB reply must scan bounded summary prefix without hiding benign content')
      assert.equal(hugeBody.includes('ghp_9a8b7c6d5e4f'), false, 'boundary secret in >2 MB reply must still be redacted')
      assert.ok(hugeBody.includes('[REDACTED:'), 'boundary secret in >2 MB reply must be redacted')
      assert.ok(hugeBody.includes('内容已截断'), 'truncation notice must be preserved for >2 MB reply')

      const obfuscatedMd = 'Token: sk-**9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d** and sk-<think>skip</think>8f7e6d5c4b3a291807f6e5d4c3b2a190'
      const obfEnq = await app.imOutbound.enqueueAndTryDeliver({
        accountId: fsAcc.id,
        provider: 'weixin',
        externalChatId: 'oc_dlp_obf',
        tryImmediate: false,
        envelope: { kind: 'notice', title: 'DLP Check', body: obfuscatedMd },
      })
      const obfRow = await db.get('SELECT envelope_json FROM im_outbound_deliveries WHERE tenant_id = $1 AND id = $2', [tenantId, obfEnq.deliveryId])
      const obfBody = String(JSON.parse(obfRow.envelope_json).body)
      const wxRendered = stripRichMarkdown(obfBody)
      const fsRendered = formatMarkdownForFeishu(obfBody)
      assert.equal(wxRendered.includes('9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d'), false, 'Markdown-obfuscated secret must not reconstruct in WeChat')
      assert.equal(fsRendered.includes('9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d'), false, 'Markdown-obfuscated secret must not reconstruct in Feishu')
      assert.equal(wxRendered.includes('8f7e6d5c4b3a291807f6e5d4c3b2a190'), false, '<think>-split secret must not reconstruct')

      // 5c. Outbound UTF-16LE/BE text attachment decoding, DLP redaction, and fail-closed rejection on NUL-contaminated UTF-8.
      const utf16SecretRaw = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('Secret: sk-9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d', 'utf16le'),
      ])
      const decodedUtf16 = decodeTextAttachmentForDlp(utf16SecretRaw)
      assert.ok(decodedUtf16 !== undefined && decodedUtf16.encoding === 'utf16le')
      assert.equal(decodedUtf16.text, 'Secret: sk-9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d')
      const reEncodedUtf16 = encodeTextAttachmentAfterDlp('Secret: [REDACTED:api-key]', decodedUtf16.encoding)
      assert.equal(reEncodedUtf16[0], 0xff)
      assert.equal(reEncodedUtf16[1], 0xfe)
      assert.equal(reEncodedUtf16.subarray(2).toString('utf16le'), 'Secret: [REDACTED:api-key]')
      assert.equal(
        decodeTextAttachmentForDlp(Buffer.from('Secret: sk-\x009a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d', 'utf8')),
        undefined,
        'UTF-8 text attachment containing NUL bytes must fail closed',
      )
      // End-to-end outbound attachment hydration: UTF-16LE .txt artifact must be redacted before delivery to IM gateway.
      const utf16Blob = await putArtifactBlobFromBuffer(
        db,
        tenantId,
        join(dir, 'artifacts'),
        utf16SecretRaw,
      )
      const utf16ArtId = 'art_utf16_dlp_1'
      const utf16ArtRecord = {
        id: utf16ArtId,
        tenant_id: tenantId,
        run_id: termRun.id,
        rel_path: 'report-utf16.txt',
        mime_type: 'text/plain',
        size_bytes: utf16SecretRaw.byteLength,
        sha256: utf16Blob.sha256,
        kb_space_id: null,
        kb_document_id: null,
        created_at: Date.now(),
      }
      const deliveredAttachments = []
      const fakeGwServer = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          if (req.url === '/gateway/deliver') {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            deliveredAttachments.push(payload)
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ outcome: 'delivered', externalMessageId: 'msg_utf16_ok' }))
        })
      })
      await new Promise((r) => fakeGwServer.listen(0, '127.0.0.1', r))
      try {
        const gwPort = fakeGwServer.address().port
        const prevGwUrl = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
        process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'
        const { createImGatewayClient } = await import('@dsmatrix/im-gateway/client')
        const gwClient = createImGatewayClient({
          url: `http://127.0.0.1:${String(gwPort)}`,
          token: sharedServerSecret,
        })
        const { createImOutbound } = await import('../../../apps/server/src/im/outbound.ts')
        const { openArtifactStream } = await import('../../../apps/server/src/artifacts.ts')
        const testOutbound = createImOutbound({
          config: app.config,
          store: app.store,
          imStore: app.imStore,
          automationStore: app.automationStore,
          webhookSender: { send: async () => ({ delivered: true }) },
          getGatewayClient: () => gwClient,
          redactText: async (t) => t,
          redactTextFull: async (t) => ({
            ok: true,
            timedOut: false,
            text: t.replace(/sk-[a-zA-Z0-9]{16,}/g, '[REDACTED:api-key]'),
          }),
          resolveImPolicy: async () => ({ replyBodyMode: 'summary', allowAttachments: true, maxAttachmentBytes: 10 * 1024 * 1024 }),
          isAdminRole: () => false,
          formatErrorSummary: (e) => e,
          getArtifactById: async (id) => (id === utf16ArtId ? utf16ArtRecord : undefined),
          openArtifactBuffer: async (sha) => {
            const opened = await openArtifactStream(db, tenantId, join(dir, 'artifacts'), sha)
            if (opened === undefined) return undefined
            const chunks = []
            for await (const chunk of opened.stream) chunks.push(chunk)
            return Buffer.concat(chunks)
          },
        })
        await testOutbound.enqueueAndTryDeliver({
          accountId: fsAcc.id,
          provider: 'feishu',
          externalChatId: 'oc_utf16_att',
          tryImmediate: true,
          envelope: {
            kind: 'attachment',
            artifactId: utf16ArtId,
            fileName: 'report-utf16.txt',
            mimeType: 'text/plain',
            mediaKind: 'file',
            sizeBytes: utf16SecretRaw.byteLength,
          },
        })
        restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevGwUrl)
      } finally {
        await closeHttpServer(fakeGwServer)
      }
      assert.equal(deliveredAttachments.length, 1, 'UTF-16LE .txt attachment must be hydrated and delivered')
      const deliveredBytes = Buffer.from(deliveredAttachments[0].envelope.dataBase64, 'base64')
      assert.equal(deliveredBytes[0], 0xff)
      assert.equal(deliveredBytes[1], 0xfe)
      const deliveredUtf16Text = deliveredBytes.subarray(2).toString('utf16le')
      assert.equal(deliveredUtf16Text.includes('sk-9a8b7c6d5e4f'), false, 'UTF-16LE secret in outbound attachment must be redacted')
      assert.ok(deliveredUtf16Text.includes('[REDACTED:api-key]'), 'redacted placeholder must appear in re-encoded UTF-16LE payload')

      // 6. Fence balancing must not emit an empty ```lang\n``` or ~~~\n~~~ chunk when split falls before closing fence + trailing text.
      const tightCode = `\`\`\`python\n${'x'.repeat(70)}\n\`\`\`\nAfter code`
      const tightChunks = formatMarkdownForProvider('wecom', tightCode, 128)
      for (const chunk of tightChunks) {
        assert.equal(chunk.includes('```python\n```'), false, `must not emit empty code block chunk: ${JSON.stringify(chunk)}`)
        assert.ok(Buffer.byteLength(chunk, 'utf8') <= 128)
      }
      const tildeCode = `~~~yaml\n${'k: v\n'.repeat(18)}~~~   \nAfter tilde`
      const tildeChunks = formatMarkdownForProvider('wecom', tildeCode, 128)
      for (const chunk of tildeChunks) {
        assert.equal(chunk.includes('~~~yaml\n~~~'), false, `must not emit empty tilde block chunk: ${JSON.stringify(chunk)}`)
        assert.ok(Buffer.byteLength(chunk, 'utf8') <= 128)
      }
      assert.ok(tildeChunks.some((c) => c.includes('After tilde')), 'trailing text after tilde fence close must be preserved')

      // 7. SSRF guard: benchmark/IETF IPv4 ranges, IPv6 IMDS, bracketed IPv6 & default-port allowlist, and HTTP proxy IP pinning.
      delete process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
      for (const bad of ['https://198.18.0.1/x', 'https://192.0.0.1/x', 'https://[fd00:ec2::254]/latest']) {
        assert.throws(() => assertSafeImEndpointUrl(bad, { allowedProtocols: ['https:'] }), `must block ${bad}`)
      }
      assert.equal(isImEndpointHostAllowlisted(new URL('https://127.0.0.1/api'), '127.0.0.1:443'), true)
      assert.equal(isImEndpointHostAllowlisted(new URL('https://[::1]:8443/api'), '[::1]:8443'), true)

      const proxyRequests = []
      proxyServer = createServer((req, res) => {
        proxyRequests.push({ url: req.url, host: req.headers.host })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r))
      const proxyPort = proxyServer.address().port
      process.env['HTTP_PROXY'] = `http://127.0.0.1:${String(proxyPort)}`
      delete process.env['NO_PROXY']
      // Non-loopback public TEST-NET-2 target routes via local HTTP proxy with pinned IP in request line.
      const proxied = await adapterHttpRequest('http://198.51.100.1/ping', { timeoutMs: 5_000 })
      assert.equal(proxied.status, 200)
      assert.equal(proxyRequests.length, 1)
      assert.equal(proxyRequests[0]?.url, 'http://198.51.100.1/ping')
      assert.equal(proxyRequests[0]?.host, '198.51.100.1')
      // Loopback private target must still be blocked by preflight SSRF guard even when HTTP_PROXY is set.
      await assert.rejects(
        () => adapterHttpRequest('http://169.254.169.254/latest/meta-data/', { timeoutMs: 5_000 }),
        /blocked_im_endpoint_host/,
      )
    } finally {
      await closeHttpServer(proxyServer)
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowed)
      restoreEnvVar('HTTP_PROXY', prevHttpProxy)
      restoreEnvVar('NO_PROXY', prevNoProxy)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
