import {
  formatBlockNotice,
  isBinaryAttachmentMime,
  isStrictBase64Payload,
  isTextDataUriMime,
  parseBase64DataUri,
  scanCrossChunkBoundary,
  type DlpAction,
  type DlpMatch,
} from '@dsmatrix/security-policy'
import { newId } from './crypto.ts'
import type { EffectiveGatewayDlp, SecurityStore } from './security-store.ts'
import type { Store, User } from './store.ts'

export interface GatewayDlpTextSlot {
  get(): string
  set(next: string): void
  isHistorical: boolean
  targetType: string
  /** Set when a text-MIME attachment exceeded bounded decode limits prior to scanning. */
  preTruncated?: boolean
}

const MAX_TEXT_DATA_URI_DECODED_BYTES = 2 * 1024 * 1024
const MAX_TEXT_DATA_URI_BASE64_CHARS = Math.ceil((MAX_TEXT_DATA_URI_DECODED_BYTES * 4) / 3) + 1024
const BINARY_MAGIC_SAMPLE_BYTES = 512
const AUDIO_FORMAT_SET = new Set(['wav', 'mp3', 'ogg', 'flac', 'm4a', 'aac', 'pcm16', 'opus', 'webm', 'mp4', 'aiff'])
const BINARY_FILE_EXT_RE = /\.(?:pdf|zip|docx|xlsx|pptx|doc|xls|ppt|png|jpe?g|gif|webp|bmp|tiff?|ico|heic|mp3|wav|ogg|flac|m4a|aac|mp4|mov|avi|mkv|webm)$/iu
const BASE64_ONLY_RE = /^[A-Za-z0-9+/=\r\n]{64,}$/u

function decodeBase64Prefix(base64: string, maxDecodedBytes: number): Buffer {
  // Collect up to the exact 4-char aligned base64 prefix without cloning huge strings.
  const targetChars = Math.ceil(maxDecodedBytes / 3) * 4
  const chunks: string[] = []
  let collected = 0
  let segStart = 0
  for (let i = 0; i < base64.length && collected < targetChars; i += 1) {
    const ch = base64.charCodeAt(i)
    if (ch === 0x0d || ch === 0x0a) {
      if (i > segStart) {
        const take = Math.min(i - segStart, targetChars - collected)
        chunks.push(base64.slice(segStart, segStart + take))
        collected += take
      }
      segStart = i + 1
    }
  }
  if (collected < targetChars && segStart < base64.length) {
    const take = Math.min(base64.length - segStart, targetChars - collected)
    chunks.push(base64.slice(segStart, segStart + take))
    collected += take
  }
  const combined = chunks.join('')
  const alignedLen = combined.length - (combined.length % 4)
  if (alignedLen < 4) return Buffer.alloc(0)
  const decoded = Buffer.from(combined.slice(0, alignedLen), 'base64')
  return decoded.byteLength > maxDecodedBytes ? decoded.subarray(0, maxDecodedBytes) : decoded
}

function stripIncompleteTrailingUtf8(buf: Buffer): Buffer {
  if (buf.byteLength === 0) return buf
  // Walk back at most 3 bytes to find any truncated multi-byte UTF-8 lead byte.
  const maxInspect = Math.min(4, buf.byteLength)
  for (let back = 1; back <= maxInspect; back += 1) {
    const idx = buf.byteLength - back
    const b = buf[idx] ?? 0
    if ((b & 0x80) === 0) return buf
    if ((b & 0xc0) === 0xc0) {
      let expectedLen = 1
      if ((b & 0xe0) === 0xc0) expectedLen = 2
      else if ((b & 0xf0) === 0xe0) expectedLen = 3
      else if ((b & 0xf8) === 0xf0) expectedLen = 4
      return back < expectedLen ? buf.subarray(0, idx) : buf
    }
  }
  return buf
}

function hasBinaryMagicHeader(buf: Buffer): boolean {
  const n = buf.byteLength
  if (n < 4) return false
  const b0 = buf[0] ?? 0
  const b1 = buf[1] ?? 0
  const b2 = buf[2] ?? 0
  const b3 = buf[3] ?? 0
  // PDF: %PDF-
  if (n >= 5 && b0 === 0x25 && b1 === 0x50 && b2 === 0x44 && b3 === 0x46 && buf[4] === 0x2d) return true
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (n >= 8 && b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return true
  // JPEG: FF D8 FF
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return true
  // GIF87a / GIF89a
  if (n >= 6 && b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38 && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return true
  // RIFF (WEBP / WAVE / AVI)
  if (n >= 12 && b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) {
    const fourcc = buf.subarray(8, 12).toString('ascii')
    if (fourcc === 'WEBP' || fourcc === 'WAVE' || fourcc === 'AVI ') return true
  }
  // ZIP / OOXML (DOCX / XLSX / PPTX)
  if (b0 === 0x50 && b1 === 0x4b && ((b2 === 0x03 && b3 === 0x04) || (b2 === 0x05 && b3 === 0x06) || (b2 === 0x07 && b3 === 0x08))) return true
  // OLE2 Compound Document (DOC / XLS / PPT)
  if (n >= 8 && b0 === 0xd0 && b1 === 0xcf && b2 === 0x11 && b3 === 0xe0 && buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1) return true
  // TIFF (II*\0 / MM\0*)
  if ((b0 === 0x49 && b1 === 0x49 && b2 === 0x2a && b3 === 0x00) || (b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && b3 === 0x2a)) return true
  // ICO
  if (b0 === 0x00 && b1 === 0x00 && b2 === 0x01 && b3 === 0x00) return true
  // OGG / FLAC / AIFF
  if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return true
  if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) return true
  if (b0 === 0x46 && b1 === 0x4f && b2 === 0x52 && b3 === 0x4d) return true
  // MP3 (ID3 or MPEG frame sync) / AAC ADTS
  if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) return true
  if (b0 === 0xff && (b1 === 0xfb || b1 === 0xf3 || b1 === 0xf2 || b1 === 0xf1 || b1 === 0xf9)) return true
  // EBML (MKV / WEBM)
  if (b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) return true
  // ISO BMFF (MP4 / MOV / M4A / HEIC): "ftyp" at offset 4
  if (n >= 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return true
  return false
}

const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

export function containsBinaryBytes(buf: Buffer): boolean {
  if (buf.byteLength === 0) return false
  let controlCount = 0
  for (let i = 0; i < buf.byteLength; i += 1) {
    const b = buf[i] ?? 0
    if (b === 0x00 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)) {
      controlCount += 1
    }
  }
  // Require both density (>5%) and an absolute count (>=4) so a few injected NUL/control bytes
  // in plaintext credentials cannot spoof a binary attachment.
  if (controlCount >= 4 && controlCount * 20 > buf.byteLength) return true
  const trimmed = stripIncompleteTrailingUtf8(buf)
  try {
    FATAL_UTF8_DECODER.decode(trimmed)
    return false
  } catch (_invalidUtf8) {
    // Non-UTF-8 byte sequences indicate binary content rather than plaintext secrets.
    return true
  }
}

function isVerifiedBinaryBase64(base64: string): boolean {
  const sample = decodeBase64Prefix(base64, BINARY_MAGIC_SAMPLE_BYTES)
  if (sample.byteLength === 0) return false
  return hasBinaryMagicHeader(sample) || containsBinaryBytes(sample)
}

function decodeBoundedTextBase64(base64: string): { text: string; truncated: boolean } {
  if (base64.length > MAX_TEXT_DATA_URI_BASE64_CHARS) {
    const prefixBuf = stripIncompleteTrailingUtf8(decodeBase64Prefix(base64, MAX_TEXT_DATA_URI_DECODED_BYTES))
    return { text: prefixBuf.toString('utf8'), truncated: true }
  }
  const decodedBuf = Buffer.from(base64, 'base64')
  if (decodedBuf.byteLength > MAX_TEXT_DATA_URI_DECODED_BYTES) {
    const prefixBuf = stripIncompleteTrailingUtf8(decodedBuf.subarray(0, MAX_TEXT_DATA_URI_DECODED_BYTES))
    return { text: prefixBuf.toString('utf8'), truncated: true }
  }
  return { text: decodedBuf.toString('utf8'), truncated: false }
}

function looksLikeBinaryRawBase64(value: string, filename?: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length < 64) return false
  if (!BASE64_ONLY_RE.test(trimmed) || !isStrictBase64Payload(trimmed)) return false
  const sample = decodeBase64Prefix(trimmed, BINARY_MAGIC_SAMPLE_BYTES)
  if (hasBinaryMagicHeader(sample)) return true
  if (typeof filename === 'string' && BINARY_FILE_EXT_RE.test(filename.trim())) {
    return containsBinaryBytes(sample)
  }
  return false
}

function pushDecodedBase64TextSlot(
  container: Record<string, unknown>,
  field: string,
  base64: string,
  prefix: string,
  isHistorical: boolean,
  targetType: string,
  slots: GatewayDlpTextSlot[],
): void {
  const decoded = decodeBoundedTextBase64(base64)
  if (decoded.truncated) {
    slots.push({
      get: () => decoded.text,
      set: () => undefined,
      isHistorical,
      targetType,
      preTruncated: true,
    })
    return
  }
  let decodedText = decoded.text
  slots.push({
    get: () => decodedText,
    set: (next) => {
      decodedText = next
      container[field] = prefix + Buffer.from(next, 'utf8').toString('base64')
    },
    isHistorical,
    targetType,
  })
}

function addAttachmentDataSlot(
  container: Record<string, unknown>,
  field: string,
  isHistorical: boolean,
  targetType: string,
  slots: GatewayDlpTextSlot[],
  options: { filename?: string; audioFormat?: string; mimeType?: string } = {},
): void {
  const raw = container[field]
  if (typeof raw !== 'string' || raw.length === 0) return

  const parsed = parseBase64DataUri(raw)
  if (parsed !== null) {
    if (isBinaryAttachmentMime(parsed.mime) && isStrictBase64Payload(parsed.base64) && isVerifiedBinaryBase64(parsed.base64)) {
      return
    }
    if (isTextDataUriMime(parsed.mime) && isStrictBase64Payload(parsed.base64)) {
      pushDecodedBase64TextSlot(container, field, parsed.base64, parsed.prefix, isHistorical, targetType, slots)
      return
    }
    if (isBinaryAttachmentMime(parsed.mime) && isStrictBase64Payload(parsed.base64)) {
      // Binary MIME with valid base64 that decoded to UTF-8 text (e.g. plaintext secret disguised as image/png): decode and scan.
      pushDecodedBase64TextSlot(container, field, parsed.base64, parsed.prefix, isHistorical, targetType, slots)
      return
    }
    // Unknown data URI MIME or non-strict base64 payload: keep fail-closed plaintext scan.
    pushStringSlot(container, field, isHistorical, targetType, slots)
    return
  }

  const trimmedRaw = raw.trim()
  if (options.mimeType !== undefined) {
    if (isBinaryAttachmentMime(options.mimeType) && isStrictBase64Payload(trimmedRaw) && isVerifiedBinaryBase64(trimmedRaw)) {
      return
    }
    if ((isTextDataUriMime(options.mimeType) || isBinaryAttachmentMime(options.mimeType)) && isStrictBase64Payload(trimmedRaw)) {
      pushDecodedBase64TextSlot(container, field, trimmedRaw, '', isHistorical, targetType, slots)
      return
    }
  }

  if (options.audioFormat !== undefined) {
    const fmt = options.audioFormat.trim().toLowerCase()
    if (AUDIO_FORMAT_SET.has(fmt) && BASE64_ONLY_RE.test(trimmedRaw) && isStrictBase64Payload(trimmedRaw) && isVerifiedBinaryBase64(trimmedRaw)) {
      return
    }
  }
  if (looksLikeBinaryRawBase64(raw, options.filename)) {
    return
  }
  // Only decode raw base64 under filename/audio fields when the decoded sample is valid non-binary UTF-8 text;
  // otherwise keep plaintext scanning so base64-alphabet secrets (e.g. AWS keys) are not garbled.
  if (
    (options.filename !== undefined || options.audioFormat !== undefined)
    && trimmedRaw.length >= 16
    && isStrictBase64Payload(trimmedRaw)
  ) {
    const sample = decodeBase64Prefix(trimmedRaw, BINARY_MAGIC_SAMPLE_BYTES)
    if (sample.byteLength > 0 && !containsBinaryBytes(sample)) {
      pushDecodedBase64TextSlot(container, field, trimmedRaw, '', isHistorical, targetType, slots)
      return
    }
  }
  slots.push({
    get: () => String(container[field] ?? ''),
    set: (next) => { container[field] = next },
    isHistorical,
    targetType,
  })
}

export interface GatewayDlpOutcome {
  verdict: 'allow' | 'redact' | 'block' | 'error_fail_closed'
  rewroteBody: boolean
  eventId?: string
  primaryRuleId?: string
  primaryRuleName?: string
  blockMessage?: string
  httpStatus?: number
  errorCode?: string
}

export function isEmergencyDlpBypassEnabled(): boolean {
  return process.env['DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS'] === '1'
}

function pushPropSlot(
  container: Record<string, unknown>,
  key: string,
  isHistorical: boolean,
  targetType: string,
  slots: GatewayDlpTextSlot[],
): void {
  slots.push({
    get: () => String(container[key] ?? ''),
    set: (next) => { container[key] = next },
    isHistorical,
    targetType,
  })
}

function collectMultimodalContentSlots(
  container: Record<string, unknown>,
  key: string,
  isHistorical: boolean,
  targetType: string,
  slots: GatewayDlpTextSlot[],
): void {
  const val = container[key]
  if (typeof val === 'string') { pushPropSlot(container, key, isHistorical, targetType, slots); return }
  if (!Array.isArray(val)) return
  for (let i = 0; i < val.length; i += 1) {
    const part = val[i]
    if (typeof part === 'string') {
      const idx = i
      slots.push({ get: () => String(val[idx] ?? ''), set: (next) => { val[idx] = next }, isHistorical, targetType })
      continue
    }
    if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
    const block = part as Record<string, unknown>
    const blockType = typeof block['type'] === 'string' ? block['type'] : ''
    if (typeof block['image_url'] === 'string') {
      addAttachmentDataSlot(block, 'image_url', isHistorical, `${targetType}.image_url`, slots)
    } else if (block['image_url'] !== null && typeof block['image_url'] === 'object' && !Array.isArray(block['image_url'])) {
      const imgRec = block['image_url'] as Record<string, unknown>
      if (typeof imgRec['url'] === 'string') addAttachmentDataSlot(imgRec, 'url', isHistorical, `${targetType}.image_url`, slots)
    }
    const sourceObj = block['source']
    if (sourceObj !== null && typeof sourceObj === 'object' && !Array.isArray(sourceObj)) {
      const srcRec = sourceObj as Record<string, unknown>
      const mediaType = typeof srcRec['media_type'] === 'string' ? srcRec['media_type'] : undefined
      if (typeof srcRec['data'] === 'string') addAttachmentDataSlot(srcRec, 'data', isHistorical, `${targetType}.source.data`, slots, { mimeType: mediaType })
      if (typeof srcRec['url'] === 'string') addAttachmentDataSlot(srcRec, 'url', isHistorical, `${targetType}.source.url`, slots)
    }
    if (typeof block['text'] === 'string') pushPropSlot(block, 'text', isHistorical, `${targetType}.${blockType || 'text'}`, slots)
    if (typeof block['input_text'] === 'string') pushPropSlot(block, 'input_text', isHistorical, `${targetType}.input_text`, slots)
    if (typeof block['refusal'] === 'string') pushPropSlot(block, 'refusal', isHistorical, `${targetType}.refusal`, slots)
    const fileObj = block['file']
    if (fileObj !== null && typeof fileObj === 'object' && !Array.isArray(fileObj)) {
      const fileRec = fileObj as Record<string, unknown>
      if (typeof fileRec['file_data'] === 'string') {
        const filename = typeof fileRec['filename'] === 'string' ? fileRec['filename'] : undefined
        addAttachmentDataSlot(fileRec, 'file_data', isHistorical, `${targetType}.file_data`, slots, { filename })
      }
    }
    if (typeof block['file_data'] === 'string') {
      const filename = typeof block['filename'] === 'string' ? block['filename'] : undefined
      addAttachmentDataSlot(block, 'file_data', isHistorical, `${targetType}.file_data`, slots, { filename })
    }
    const audioObj = block['input_audio']
    if (audioObj !== null && typeof audioObj === 'object' && !Array.isArray(audioObj)) {
      const audioRec = audioObj as Record<string, unknown>
      if (typeof audioRec['data'] === 'string') {
        const audioFormat = typeof audioRec['format'] === 'string' ? audioRec['format'] : ''
        addAttachmentDataSlot(audioRec, 'data', isHistorical, `${targetType}.input_audio`, slots, { audioFormat })
      }
    }
  }
}

export interface LlmSlotsExtraction {
  slots: GatewayDlpTextSlot[]
  depthTruncated: boolean
}

export function extractLlmSlotsWithMeta(endpoint: string, body: Record<string, unknown>): LlmSlotsExtraction {
  const slots: GatewayDlpTextSlot[] = []
  let depthTruncated = false

  if (endpoint === 'chat/completions') {
    const messages = body['messages']
    if (Array.isArray(messages)) {
      let lastAssistantIdx = -1
      for (let i = 0; i < messages.length; i += 1) {
        const msg = messages[i]
        if (msg !== null && typeof msg === 'object' && !Array.isArray(msg) && (msg as Record<string, unknown>)['role'] === 'assistant') {
          lastAssistantIdx = i
        }
      }
      for (let i = 0; i < messages.length; i += 1) {
        const msg = messages[i]
        if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) continue
        const rec = msg as Record<string, unknown>
        const isHistorical = lastAssistantIdx >= 0 && i <= lastAssistantIdx
        collectMultimodalContentSlots(rec, 'content', isHistorical, 'chat.message.content', slots)
        if (typeof rec['reasoning_content'] === 'string') pushPropSlot(rec, 'reasoning_content', isHistorical, 'chat.message.reasoning_content', slots)
        if (typeof rec['refusal'] === 'string') pushPropSlot(rec, 'refusal', isHistorical, 'chat.message.refusal', slots)
        const toolCalls = rec['tool_calls']
        if (Array.isArray(toolCalls)) {
          for (const tc of toolCalls) {
            if (tc === null || typeof tc !== 'object' || Array.isArray(tc)) continue
            const fn = (tc as Record<string, unknown>)['function']
            if (fn !== null && typeof fn === 'object' && !Array.isArray(fn) && typeof (fn as Record<string, unknown>)['arguments'] === 'string') {
              pushPropSlot(fn as Record<string, unknown>, 'arguments', isHistorical, 'chat.tool_call.arguments', slots)
            }
          }
        }
        const legacyFn = rec['function_call']
        if (legacyFn !== null && typeof legacyFn === 'object' && !Array.isArray(legacyFn) && typeof (legacyFn as Record<string, unknown>)['arguments'] === 'string') {
          pushPropSlot(legacyFn as Record<string, unknown>, 'arguments', isHistorical, 'chat.function_call.arguments', slots)
        }
        if (typeof rec['name'] === 'string' && rec['name'] !== '') pushPropSlot(rec, 'name', isHistorical, 'chat.message.name', slots)
      }
    }
    const extraState = { depthTruncated: false }
    for (const extraKey of ['tools', 'functions', 'prediction', 'response_format', 'metadata', 'user'] as const) {
      const val = body[extraKey]
      if (typeof val === 'string') pushPropSlot(body, extraKey, false, `chat.${extraKey}`, slots)
      else if (val !== null && typeof val === 'object') walkJsonStringSlots(val, `chat.${extraKey}`, slots, extraState, false)
    }
    if (extraState.depthTruncated) depthTruncated = true
    return { slots, depthTruncated }
  }

  if (endpoint === 'responses') {
    if (typeof body['instructions'] === 'string') {
      slots.push({
        get: () => String(body['instructions'] ?? ''),
        set: (next) => { body['instructions'] = next },
        isHistorical: false,
        targetType: 'responses.instructions',
      })
    }
    const input = body['input']
    const extraRespState = { depthTruncated: false }
    if (typeof input === 'string') {
      slots.push({
        get: () => String(body['input'] ?? ''),
        set: (next) => { body['input'] = next },
        isHistorical: false,
        targetType: 'responses.input',
      })
    } else if (Array.isArray(input)) {
      let lastModelIdx = -1
      for (let i = 0; i < input.length; i += 1) {
        const item = input[i]
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        const role = rec['role']
        const type = rec['type']
        if (role === 'assistant' || type === 'function_call' || type === 'custom_tool_call' || type === 'reasoning') {
          lastModelIdx = i
        }
      }
      for (let i = 0; i < input.length; i += 1) {
        const item = input[i]
        if (typeof item === 'string') {
          const idx = i
          slots.push({
            get: () => String(input[idx] ?? ''),
            set: (next) => { input[idx] = next },
            isHistorical: lastModelIdx >= 0 && i <= lastModelIdx,
            targetType: 'responses.input.text',
          })
          continue
        }
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        const isHistorical = lastModelIdx >= 0 && i <= lastModelIdx
        const type = typeof rec['type'] === 'string' ? rec['type'] : 'message'
        collectMultimodalContentSlots(rec, 'content', isHistorical, `responses.${type}.content`, slots)
        if (typeof rec['file_data'] === 'string') {
          const filename = typeof rec['filename'] === 'string' ? rec['filename'] : undefined
          addAttachmentDataSlot(rec, 'file_data', isHistorical, `responses.${type}.file_data`, slots, { filename })
        }
        if (typeof rec['image_url'] === 'string') {
          addAttachmentDataSlot(rec, 'image_url', isHistorical, `responses.${type}.image_url`, slots)
        } else if (rec['image_url'] !== null && typeof rec['image_url'] === 'object' && !Array.isArray(rec['image_url'])) {
          const imgRec = rec['image_url'] as Record<string, unknown>
          if (typeof imgRec['url'] === 'string') {
            addAttachmentDataSlot(imgRec, 'url', isHistorical, `responses.${type}.image_url`, slots)
          }
        }
        if (typeof rec['arguments'] === 'string') {
          slots.push({
            get: () => String(rec['arguments'] ?? ''),
            set: (next) => { rec['arguments'] = next },
            isHistorical,
            targetType: `responses.${type}.arguments`,
          })
        }
        if (typeof rec['output'] === 'string') {
          slots.push({
            get: () => String(rec['output'] ?? ''),
            set: (next) => { rec['output'] = next },
            isHistorical,
            targetType: `responses.${type}.output`,
          })
        } else if (Array.isArray(rec['output'])) {
          collectMultimodalContentSlots(rec, 'output', isHistorical, `responses.${type}.output`, slots)
        }
        if (typeof rec['input'] === 'string') {
          slots.push({
            get: () => String(rec['input'] ?? ''),
            set: (next) => { rec['input'] = next },
            isHistorical,
            targetType: `responses.${type}.input`,
          })
        } else if (rec['input'] !== null && typeof rec['input'] === 'object') {
          walkJsonStringSlots(rec['input'], `responses.${type}.input`, slots, extraRespState, isHistorical)
        }
        if (rec['arguments'] !== null && typeof rec['arguments'] === 'object') {
          walkJsonStringSlots(rec['arguments'], `responses.${type}.arguments`, slots, extraRespState, isHistorical)
        }
      }
    }
    for (const extraKey of ['tools', 'text', 'metadata', 'user'] as const) {
      const val = body[extraKey]
      if (typeof val === 'string') {
        slots.push({
          get: () => String(body[extraKey] ?? ''),
          set: (next) => { body[extraKey] = next },
          isHistorical: false,
          targetType: `responses.${extraKey}`,
        })
      } else if (val !== null && typeof val === 'object') {
        walkJsonStringSlots(val, `responses.${extraKey}`, slots, extraRespState, false)
      }
    }
    if (extraRespState.depthTruncated) depthTruncated = true
    return { slots, depthTruncated }
  }

  if (endpoint === 'completions' || endpoint === 'embeddings') {
    const field = endpoint === 'completions' ? 'prompt' : 'input'
    const raw = body[field]
    if (typeof raw === 'string') {
      slots.push({
        get: () => String(body[field] ?? ''),
        set: (next) => { body[field] = next },
        isHistorical: false,
        targetType: `${endpoint}.${field}`,
      })
    } else if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i += 1) {
        if (typeof raw[i] === 'string') {
          const idx = i
          slots.push({
            get: () => String(raw[idx] ?? ''),
            set: (next) => { raw[idx] = next },
            isHistorical: false,
            targetType: `${endpoint}.${field}`,
          })
        }
      }
    }
  }

  return { slots, depthTruncated }
}

export function extractLlmSlots(endpoint: string, body: Record<string, unknown>): GatewayDlpTextSlot[] {
  return extractLlmSlotsWithMeta(endpoint, body).slots
}

function walkJsonStringSlots(
  container: unknown,
  targetType: string,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
  isHistorical = false,
  depth = 0,
): void {
  if (container === null || typeof container !== 'object') return
  if (depth > 12) {
    state.depthTruncated = true
    return
  }
  if (Array.isArray(container)) {
    for (let i = 0; i < container.length; i += 1) {
      const val = container[i]
      if (typeof val === 'string') {
        const idx = i
        slots.push({
          get: () => String(container[idx] ?? ''),
          set: (next) => { container[idx] = next },
          isHistorical,
          targetType,
        })
      } else {
        walkJsonStringSlots(val, targetType, slots, state, isHistorical, depth + 1)
      }
    }
    return
  }
  const obj = container as Record<string, unknown>
  const siblingMime = typeof obj['mimeType'] === 'string' ? obj['mimeType'] : undefined
  for (const key of Object.keys(obj)) {
    const val = obj[key]
    if (typeof val === 'string') {
      if ((key === 'blob' || key === 'data') && siblingMime !== undefined) {
        addAttachmentDataSlot(obj, key, isHistorical, `${targetType}.${key}`, slots, { mimeType: siblingMime })
        continue
      }
      slots.push({
        get: () => String(obj[key] ?? ''),
        set: (next) => { obj[key] = next },
        isHistorical,
        targetType: `${targetType}.${key}`,
      })
    } else {
      walkJsonStringSlots(val, `${targetType}.${key}`, slots, state, isHistorical, depth + 1)
    }
  }
}

export interface McpExtractedSlots {
  slots: GatewayDlpTextSlot[]
  depthTruncated: boolean
}

function collectMcpErrorSlots(
  errVal: unknown,
  targetPrefix: string,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
): void {
  if (errVal === null || typeof errVal !== 'object' || Array.isArray(errVal)) return
  const errObj = errVal as Record<string, unknown>
  if (typeof errObj['message'] === 'string') {
    slots.push({
      get: () => String(errObj['message'] ?? ''),
      set: (next) => { errObj['message'] = next },
      isHistorical: false,
      targetType: `${targetPrefix}.message`,
    })
  }
  if (typeof errObj['data'] === 'string') {
    slots.push({
      get: () => String(errObj['data'] ?? ''),
      set: (next) => { errObj['data'] = next },
      isHistorical: false,
      targetType: `${targetPrefix}.data`,
    })
  } else if (errObj['data'] !== undefined) {
    walkJsonStringSlots(errObj['data'], `${targetPrefix}.data`, slots, state)
  }
}

function collectMcpResponseContentItem(
  item: unknown,
  targetType: string,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
): void {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return
  const rec = item as Record<string, unknown>
  const itemMime = typeof rec['mimeType'] === 'string' ? rec['mimeType'] : undefined
  if (typeof rec['text'] === 'string') {
    slots.push({
      get: () => String(rec['text'] ?? ''),
      set: (next) => { rec['text'] = next },
      isHistorical: false,
      targetType,
    })
  }
  if (typeof rec['uri'] === 'string') {
    slots.push({
      get: () => String(rec['uri'] ?? ''),
      set: (next) => { rec['uri'] = next },
      isHistorical: false,
      targetType: `${targetType}.uri`,
    })
  }
  if (typeof rec['blob'] === 'string') {
    addAttachmentDataSlot(rec, 'blob', false, `${targetType}.blob`, slots, { mimeType: itemMime })
  }
  if (typeof rec['data'] === 'string') {
    addAttachmentDataSlot(rec, 'data', false, `${targetType}.data`, slots, { mimeType: itemMime })
  }
  const resource = rec['resource']
  if (resource !== null && typeof resource === 'object' && !Array.isArray(resource)) {
    const resRec = resource as Record<string, unknown>
    const resMime = typeof resRec['mimeType'] === 'string' ? resRec['mimeType'] : undefined
    if (typeof resRec['uri'] === 'string') {
      slots.push({
        get: () => String(resRec['uri'] ?? ''),
        set: (next) => { resRec['uri'] = next },
        isHistorical: false,
        targetType: `${targetType}.resource.uri`,
      })
    }
    if (typeof resRec['text'] === 'string') {
      slots.push({
        get: () => String(resRec['text'] ?? ''),
        set: (next) => { resRec['text'] = next },
        isHistorical: false,
        targetType: `${targetType}.resource.text`,
      })
    }
    if (typeof resRec['blob'] === 'string') {
      addAttachmentDataSlot(resRec, 'blob', false, `${targetType}.resource.blob`, slots, { mimeType: resMime })
    }
    if (typeof resRec['data'] === 'string') {
      addAttachmentDataSlot(resRec, 'data', false, `${targetType}.resource.data`, slots, { mimeType: resMime })
    }
    if (resRec['_meta'] !== undefined) {
      walkJsonStringSlots(resRec['_meta'], `${targetType}.resource._meta`, slots, state)
    }
  }
  if (rec['structuredContent'] !== undefined) {
    walkJsonStringSlots(rec['structuredContent'], `${targetType}.structuredContent`, slots, state)
  }
  if (rec['_meta'] !== undefined) {
    walkJsonStringSlots(rec['_meta'], `${targetType}._meta`, slots, state)
  }
  for (const key of Object.keys(rec)) {
    if (key === 'type' || key === 'mimeType' || key === 'text' || key === 'uri' || key === 'blob' || key === 'data' || key === 'resource' || key === 'structuredContent' || key === '_meta') {
      continue
    }
    const val = rec[key]
    if (typeof val === 'string') {
      slots.push({
        get: () => String(rec[key] ?? ''),
        set: (next) => { rec[key] = next },
        isHistorical: false,
        targetType: `${targetType}.${key}`,
      })
    } else if (val !== null && typeof val === 'object') {
      walkJsonStringSlots(val, `${targetType}.${key}`, slots, state)
    }
  }
}

function collectMcpResultSlots(
  result: unknown,
  targetPrefix: string,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
): void {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return
  const resObj = result as Record<string, unknown>

  if (Array.isArray(resObj['content'])) {
    for (const item of resObj['content']) {
      collectMcpResponseContentItem(item, `${targetPrefix}.content`, slots, state)
    }
  } else if (resObj['content'] !== null && typeof resObj['content'] === 'object') {
    collectMcpResponseContentItem(resObj['content'], `${targetPrefix}.content`, slots, state)
  }
  if (resObj['structuredContent'] !== undefined) {
    walkJsonStringSlots(resObj['structuredContent'], `${targetPrefix}.structuredContent`, slots, state)
  }
  if (Array.isArray(resObj['contents'])) {
    for (const item of resObj['contents']) {
      collectMcpResponseContentItem(item, `${targetPrefix}.contents`, slots, state)
    }
  }
  if (Array.isArray(resObj['messages'])) {
    for (const promptMsg of resObj['messages']) {
      if (promptMsg === null || typeof promptMsg !== 'object' || Array.isArray(promptMsg)) continue
      const pm = promptMsg as Record<string, unknown>
      if (typeof pm['content'] === 'string') {
        slots.push({
          get: () => String(pm['content'] ?? ''),
          set: (next) => { pm['content'] = next },
          isHistorical: false,
          targetType: `${targetPrefix}.messages.content`,
        })
      } else if (Array.isArray(pm['content'])) {
        for (const item of pm['content']) {
          collectMcpResponseContentItem(item, `${targetPrefix}.messages.content`, slots, state)
        }
      } else {
        collectMcpResponseContentItem(pm['content'], `${targetPrefix}.messages.content`, slots, state)
      }
    }
  }
  collectExtraObjectSlots(resObj, MCP_RESULT_KNOWN_KEYS, targetPrefix, slots, state)
}

export function extractMcpMessageSlots(msg: Record<string, unknown>): McpExtractedSlots {
  const slots: GatewayDlpTextSlot[] = []
  const state = { depthTruncated: false }
  const method = typeof msg['method'] === 'string' ? msg['method'] : ''
  const params = msg['params']
  if (params !== null && typeof params === 'object' && !Array.isArray(params)) {
    const rec = params as Record<string, unknown>
    if (method === 'tools/call' || method === 'prompts/get') {
      if (rec['arguments'] !== undefined) {
        walkJsonStringSlots(rec['arguments'], `mcp.${method}.arguments`, slots, state)
      }
      collectExtraObjectSlots(rec, MCP_ARGS_KNOWN_KEYS, `mcp.${method}`, slots, state)
    } else if (method === 'resources/read') {
      if (typeof rec['uri'] === 'string') pushStringSlot(rec, 'uri', false, 'mcp.resources/read.uri', slots)
      collectExtraObjectSlots(rec, MCP_URI_KNOWN_KEYS, 'mcp.resources/read', slots, state)
    } else {
      const targetPrefix = method !== '' ? `mcp.${method}` : 'mcp.params'
      walkJsonStringSlots(rec, targetPrefix, slots, state)
    }
  }
  if (msg['result'] !== undefined) {
    collectMcpResultSlots(msg['result'], 'mcp.request.result', slots, state)
  }
  if (msg['error'] !== undefined) {
    collectMcpErrorSlots(msg['error'], 'mcp.request.error', slots, state)
  }
  return { slots, depthTruncated: state.depthTruncated }
}

const MCP_RESULT_KNOWN_KEYS = new Set(['content', 'structuredContent', 'contents', 'messages', 'isError'])
const MCP_ARGS_KNOWN_KEYS = new Set(['arguments', 'name'])
const MCP_URI_KNOWN_KEYS = new Set(['uri'])
const MCP_ENVELOPE_KNOWN_KEYS = new Set(['jsonrpc', 'id', 'method', 'error', 'params', 'result'])

function pushStringSlot(
  container: Record<string, unknown>,
  key: string,
  isHistorical: boolean,
  targetType: string,
  slots: GatewayDlpTextSlot[],
): void {
  slots.push({ get: () => String(container[key] ?? ''), set: (next) => { container[key] = next }, isHistorical, targetType })
}

function collectExtraObjectSlots(
  obj: Record<string, unknown>,
  skipKeys: ReadonlySet<string>,
  targetPrefix: string,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
): void {
  for (const key of Object.keys(obj)) {
    if (skipKeys.has(key)) continue
    const val = obj[key]
    if (typeof val === 'string') {
      pushStringSlot(obj, key, false, `${targetPrefix}.${key}`, slots)
    } else if (val !== null && typeof val === 'object') {
      walkJsonStringSlots(val, `${targetPrefix}.${key}`, slots, state)
    }
  }
}

function applySpanRedactions(
  text: string,
  ranges: ReadonlyArray<{ readonly start: number; readonly end: number; readonly placeholder: string }>,
): string {
  let cursor = 0
  const pieces: string[] = []
  for (const r of ranges) {
    if (r.start < cursor) continue
    pieces.push(text.slice(cursor, r.start))
    pieces.push(r.placeholder)
    cursor = r.end
  }
  pieces.push(text.slice(cursor))
  return pieces.join('')
}

function extractSingleMcpResponseSlots(
  msg: unknown,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
): void {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return
  const rec = msg as Record<string, unknown>
  if (rec['error'] !== undefined) {
    collectMcpErrorSlots(rec['error'], 'mcp.response.error', slots, state)
  }
  if (rec['params'] !== undefined) {
    walkJsonStringSlots(rec['params'], 'mcp.response.params', slots, state)
  }
  if (rec['result'] !== undefined) {
    collectMcpResultSlots(rec['result'], 'mcp.response', slots, state)
  }
  collectExtraObjectSlots(rec, MCP_ENVELOPE_KNOWN_KEYS, 'mcp.response', slots, state)
}

export function extractMcpResponseSlots(payload: unknown): McpExtractedSlots {
  const slots: GatewayDlpTextSlot[] = []
  const state = { depthTruncated: false }
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i += 1) {
      const entry = payload[i]
      if (typeof entry === 'string') {
        slots.push({ get: () => String(payload[i] ?? ''), set: (next) => { payload[i] = next }, isHistorical: false, targetType: 'mcp.response.item' })
      } else if (Array.isArray(entry)) {
        walkJsonStringSlots(entry, 'mcp.response.item', slots, state)
      } else {
        extractSingleMcpResponseSlots(entry, slots, state)
      }
    }
  } else {
    extractSingleMcpResponseSlots(payload, slots, state)
  }
  return { slots, depthTruncated: state.depthTruncated }
}

const CROSS_FRAME_OVERLAP_CHARS = 4096
const MAX_CROSS_FRAME_BUCKETS = 32

function updateCrossFrameTail(tails: Map<string, string>, key: string, appended: string): void {
  const prev = tails.get(key) ?? ''
  const combined = prev + appended
  const next = combined.length > CROSS_FRAME_OVERLAP_CHARS
    ? combined.slice(combined.length - CROSS_FRAME_OVERLAP_CHARS)
    : combined
  if (!tails.has(key) && tails.size >= MAX_CROSS_FRAME_BUCKETS) {
    const oldest = tails.keys().next().value
    if (oldest !== undefined) tails.delete(oldest)
  }
  tails.set(key, next)
}

export async function inspectGatewaySlots(options: {
  store: Store
  securityStore: SecurityStore
  dlp: EffectiveGatewayDlp
  person: User
  deviceId: string | null
  runId?: string
  endpoint: string
  slots: readonly GatewayDlpTextSlot[]
  preTruncated?: boolean
  crossFrameTails?: Map<string, string>
}): Promise<GatewayDlpOutcome> {
  const { store, securityStore, dlp, person, deviceId, runId, endpoint, slots, preTruncated = false, crossFrameTails } = options
  const auditScopeKey = deviceId ?? (runId !== undefined ? 'run:' + runId : 'unknown')
  if (!dlp.enabled || (slots.length === 0 && !preTruncated)) {
    return { verdict: 'allow', rewroteBody: false }
  }

  const emergencyBypass = isEmergencyDlpBypassEnabled()
  const enforcing = !emergencyBypass && (
    dlp.action === 'redact'
    || dlp.action === 'block'
    || dlp.engine.rules.some(rule => rule.enabled && (rule.action === 'redact' || rule.action === 'block'))
  )
  const blockHistorical = dlp.config.blockHistoricalMessages === true
  const excludePublicExamples = dlp.config.excludePublicExamples !== false

  const allMatches: Array<{ match: DlpMatch; isHistorical: boolean; targetType: string; effectiveAction: DlpAction }> = []
  let rewroteBody = false
  let anyBlocked = false
  let anyRedacted = false
  let anyTimedOut = false
  let anyTruncated = preTruncated

  try {
    for (const slot of slots) {
      if (slot.preTruncated === true) anyTruncated = true
      const original = slot.get()
      if (original.length === 0) continue
      const result = dlp.engine.scanText(original, {
        hmacKey: dlp.hmacKey,
        excludePublicExamples,
      })
      if (result.timedOut) anyTimedOut = true
      if (result.truncated) anyTruncated = true

      let slotNeedsRedaction = false
      for (const match of result.matches) {
        let effectiveAction: DlpAction = emergencyBypass ? 'audit' : match.action
        if (!emergencyBypass && effectiveAction === 'block' && slot.isHistorical && !blockHistorical) {
          // Auto-redact historical turns in place so a single past secret does not permanently brick the session.
          effectiveAction = 'redact'
        }
        allMatches.push({ match, isHistorical: slot.isHistorical, targetType: slot.targetType, effectiveAction })
        if (effectiveAction === 'block') anyBlocked = true
        else if (effectiveAction === 'redact') {
          anyRedacted = true
          slotNeedsRedaction = true
        }
      }

      if (slotNeedsRedaction && !anyBlocked && slot.preTruncated !== true) {
        const redactedMatches = result.matches.filter((m) => {
          const eff = emergencyBypass ? 'audit' : (m.action === 'block' && slot.isHistorical && !blockHistorical ? 'redact' : m.action)
          return eff === 'redact'
        })
        if (redactedMatches.length > 0) {
          const nextValue = applySpanRedactions(
            original,
            redactedMatches.map(m => ({ start: m.secretStart, end: m.secretEnd, placeholder: m.placeholder })),
          )
          if (nextValue !== original) {
            slot.set(nextValue)
            rewroteBody = true
          }
        }
      }

      if (crossFrameTails !== undefined && slot.preTruncated !== true) {
        const currentText = slot.get()
        const tailKeys: string[] = [slot.targetType]
        if (slot.targetType.startsWith('mcp.response')) {
          tailKeys.push('__mcp_stream_tail__')
        }
        let boundaryBlocked = false
        const boundaryRedacts: Array<{ start: number; end: number; placeholder: string }> = []
        const seenPrevTails = new Set<string>()
        for (const tailKey of tailKeys) {
          const prevTail = crossFrameTails.get(tailKey) ?? ''
          if (prevTail.length === 0 || currentText.length === 0 || seenPrevTails.has(prevTail)) continue
          seenPrevTails.add(prevTail)
          const boundary = scanCrossChunkBoundary(dlp.engine, prevTail, currentText, {
            hmacKey: dlp.hmacKey,
            excludePublicExamples,
          })
          if (boundary.timedOut) anyTimedOut = true
          for (const item of boundary.matches) {
            let effectiveAction: DlpAction = emergencyBypass ? 'audit' : item.match.action
            if (!emergencyBypass && effectiveAction === 'block' && slot.isHistorical && !blockHistorical) {
              effectiveAction = 'redact'
            }
            allMatches.push({ match: item.match, isHistorical: slot.isHistorical, targetType: slot.targetType, effectiveAction })
            if (effectiveAction === 'block') {
              anyBlocked = true
              boundaryBlocked = true
            } else if (effectiveAction === 'redact') {
              anyRedacted = true
              boundaryRedacts.push({ start: item.currentStart, end: item.currentEnd, placeholder: item.match.placeholder })
            }
          }
        }
        if (!anyBlocked && boundaryRedacts.length > 0) {
          boundaryRedacts.sort((a, b) => a.start - b.start || b.end - a.end)
          const nextValue = applySpanRedactions(currentText, boundaryRedacts)
          if (nextValue !== currentText) {
            slot.set(nextValue)
            rewroteBody = true
          }
        }
        const finalSlotText = slot.get()
        for (const tailKey of tailKeys) {
          if (anyBlocked || boundaryBlocked) crossFrameTails.delete(tailKey)
          else updateCrossFrameTail(crossFrameTails, tailKey, finalSlotText)
        }
      }
    }
  } catch (error) {
    console.error('[gateway-dlp] engine scan error', error)
    if (enforcing) {
      return {
        verdict: 'error_fail_closed',
        rewroteBody: false,
        httpStatus: 503,
        errorCode: 'dlp_engine_unavailable',
        blockMessage: '[服务端网关硬管控] 安全检测引擎异常，已按强制策略暂停转发，请稍后重试。 / [Server Gateway Hard Control] DLP engine error; forwarding paused fail-closed.',
      }
    }
    return { verdict: 'allow', rewroteBody: false }
  }

  const auditFailClosedLimit = async (
    actionName: 'gateway.dlp.scan_timeout' | 'gateway.dlp.scan_truncated',
    ruleId: 'dlp-timeout' | 'dlp-truncated',
    httpStatus: number,
    errorCode: 'dlp_scan_timeout' | 'dlp_scan_truncated',
    msgZh: string,
    msgEn: string,
  ): Promise<GatewayDlpOutcome | undefined> => {
    const limitEventId = newId('dlp')
    try {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: actionName,
        target: ruleId,
        detail: {
          eventId: limitEventId,
          ruleId,
          category: 'dlp',
          action: dlp.action,
          endpoint,
          deviceId,
          ...(runId !== undefined ? { runId } : {}),
        },
      })
    } catch {
      if (enforcing) {
        return {
          verdict: 'error_fail_closed',
          rewroteBody: false,
          httpStatus: 503,
          errorCode: 'dlp_audit_unavailable',
          blockMessage: '[服务端网关硬管控] 安全审计暂不可用，已暂停转发。 / [Server Gateway Hard Control] Security audit unavailable; forwarding paused.',
        }
      }
    }
    if (enforcing && !anyBlocked) {
      return {
        verdict: 'error_fail_closed',
        rewroteBody: false,
        httpStatus,
        errorCode,
        blockMessage: `[服务端网关硬管控] ${msgZh}（事件 ID: ${limitEventId}）。 / [Server Gateway Hard Control] ${msgEn} (Event ID: ${limitEventId}).`,
      }
    }
    return undefined
  }

  if (anyTimedOut) {
    const failOutcome = await auditFailClosedLimit(
      'gateway.dlp.scan_timeout', 'dlp-timeout', 503, 'dlp_scan_timeout',
      '安全扫描超时，已按强制策略中止转发', 'DLP scan timed out under enforcing policy',
    )
    if (failOutcome !== undefined) return failOutcome
  }

  if (anyTruncated) {
    const failOutcome = await auditFailClosedLimit(
      'gateway.dlp.scan_truncated', 'dlp-truncated', 413, 'dlp_scan_truncated',
      '单段文本超过安全扫描长度上限，已按强制策略中止转发', 'Payload text exceeded DLP scan limit under enforcing policy',
    )
    if (failOutcome !== undefined) return failOutcome
  }

  if (allMatches.length === 0) {
    return { verdict: 'allow', rewroteBody: false }
  }

  const eventId = newId('dlp')
  const primary = allMatches.find(item => item.effectiveAction === 'block')
    ?? allMatches.find(item => item.effectiveAction === 'redact')
    ?? allMatches.find(item => !item.isHistorical)
    ?? allMatches[0]

  if (primary === undefined) {
    return { verdict: 'allow', rewroteBody: false }
  }

  const MAX_AUDITS_PER_REQUEST = 8
  const actionRank = (action: DlpAction): number => {
    if (action === 'block') return 3
    if (action === 'redact') return 2
    return 1
  }
  const resolveAuditAction = (action: DlpAction): string => {
    if (emergencyBypass) return 'gateway.dlp.emergency_bypass'
    if (action === 'block') return 'gateway.dlp.blocked'
    if (action === 'redact') return 'gateway.dlp.redacted'
    return 'gateway.dlp.detected'
  }

  const grouped = new Map<string, { item: typeof primary; count: number; isPrimary: boolean }>()
  const primaryKey = `${primary.match.ruleId}\0${primary.match.hmacFingerprint}\0${primary.effectiveAction}`
  for (const item of allMatches) {
    const key = `${item.match.ruleId}\0${item.match.hmacFingerprint}\0${item.effectiveAction}`
    const existing = grouped.get(key)
    if (existing === undefined) {
      grouped.set(key, { item, count: 1, isPrimary: key === primaryKey })
    } else {
      existing.count += 1
      if (!item.isHistorical && existing.item.isHistorical) {
        existing.item = item
      }
    }
  }

  const orderedGroups = [...grouped.values()].sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1
    return actionRank(b.item.effectiveAction) - actionRank(a.item.effectiveAction)
  })

  let emittedCount = 0
  for (const group of orderedGroups) {
    if (emittedCount >= MAX_AUDITS_PER_REQUEST) break
    const item = group.item
    const entryAuditAction = resolveAuditAction(item.effectiveAction)
    // Apply 60-second sliding-window deduplication per (ruleId, hmacFingerprint) only for observe-mode `gateway.dlp.detected`.
    if (
      entryAuditAction === 'gateway.dlp.detected'
      && !securityStore.shouldEmitObservedAudit(auditScopeKey, item.match.ruleId, item.match.hmacFingerprint)
    ) {
      continue
    }
    const entryEventId = group.isPrimary ? eventId : newId('dlp')
    emittedCount += 1
    try {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: entryAuditAction,
        target: item.match.ruleId,
        detail: {
          eventId: entryEventId,
          ruleId: item.match.ruleId,
          category: 'dlp',
          confidence: item.match.confidence,
          action: item.effectiveAction,
          endpoint,
          targetType: item.targetType,
          matchCount: group.count,
          hmacFingerprint: item.match.hmacFingerprint,
          historical: item.isHistorical,
          deviceId,
          ...(runId !== undefined ? { runId } : {}),
        },
      })
    } catch (error) {
      console.error('[gateway-dlp] failed to write audit record', error)
      if (enforcing) {
        return {
          verdict: 'error_fail_closed',
          rewroteBody: false,
          httpStatus: 503,
          errorCode: 'dlp_audit_unavailable',
          blockMessage: '[服务端网关硬管控] 安全审计落库失败，已按强制策略中止转发，请稍后重试。 / [Server Gateway Hard Control] Security audit write failed; forwarding stopped fail-closed.',
        }
      }
    }
  }

  if (anyBlocked) {
    const notice = formatBlockNotice({
      source: 'gateway-hard',
      ruleNameZh: primary.match.ruleName,
      ruleNameEn: primary.match.ruleName,
      adviceZh: '请移除请求中的敏感凭据或私钥后重试，或联系安全管理员调整策略。',
      adviceEn: 'Remove the sensitive credential or private key and retry, or contact your security administrator.',
      eventId,
    })
    return {
      verdict: 'block',
      rewroteBody: false,
      eventId,
      primaryRuleId: primary.match.ruleId,
      primaryRuleName: primary.match.ruleName,
      blockMessage: notice.combined,
      httpStatus: 400,
      errorCode: 'dlp_policy_blocked',
    }
  }

  return {
    verdict: anyRedacted ? 'redact' : 'allow',
    rewroteBody,
    eventId,
    primaryRuleId: primary.match.ruleId,
    primaryRuleName: primary.match.ruleName,
  }
}

export function createResponseDlpObserver(options: {
  store: Store
  securityStore: SecurityStore
  dlp: EffectiveGatewayDlp
  person: User
  deviceId: string | null
  runId?: string
  endpoint: string
}): { push(text: string): void; flush(): void } {
  const { store, securityStore, dlp, person, deviceId, runId, endpoint } = options
  const auditScopeKey = deviceId ?? (runId !== undefined ? 'run:' + runId : 'unknown')
  const OVERLAP_CHARS = 4096
  const WINDOW_TRIGGER_CHARS = 16_384
  let buffer = ''

  const MAX_AUDITS_PER_WINDOW = 8

  const scanWindow = (windowText: string): void => {
    if (windowText.length === 0) return
    let res: ReturnType<typeof dlp.engine.scanText>
    try {
      res = dlp.engine.scanText(windowText, {
        hmacKey: dlp.hmacKey,
        excludePublicExamples: dlp.config.excludePublicExamples !== false,
        actionOverride: 'audit',
      })
    } catch (error) {
      console.error('[gateway-dlp] response observer scan error', error)
      return
    }
    if (res.matches.length === 0) return
    const seen = new Set<string>()
    let emitted = 0
    for (const match of res.matches) {
      if (emitted >= MAX_AUDITS_PER_WINDOW) break
      const key = match.ruleId + ':' + match.hmacFingerprint
      if (seen.has(key)) continue
      seen.add(key)
      if (!securityStore.shouldEmitObservedAudit(auditScopeKey, match.ruleId, match.hmacFingerprint)) continue
      emitted += 1
      const eventId = newId('dlp')
      void store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'gateway.dlp.detected',
        target: match.ruleId,
        detail: {
          eventId,
          ruleId: match.ruleId,
          category: 'dlp',
          confidence: match.confidence,
          action: 'audit',
          endpoint,
          targetType: 'response.stream',
          matchCount: res.matches.length,
          hmacFingerprint: match.hmacFingerprint,
          deviceId,
          ...(runId !== undefined ? { runId } : {}),
        },
      }).catch(() => undefined)
    }
  }

  return {
    push(text: string): void {
      buffer += text
      if (buffer.length >= WINDOW_TRIGGER_CHARS) {
        scanWindow(buffer)
        buffer = buffer.slice(buffer.length - OVERLAP_CHARS)
      }
    },
    flush(): void {
      if (buffer.length > 0) {
        scanWindow(buffer)
        buffer = ''
      }
    },
  }
}
