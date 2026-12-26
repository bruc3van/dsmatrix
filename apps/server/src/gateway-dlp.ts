import {
  formatBlockNotice,
  isBinaryAttachmentMime,
  isStrictBase64Payload,
  isTextDataUriMime,
  parseBase64DataUri,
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
const AUDIO_FORMAT_SET = new Set(['wav', 'mp3', 'ogg', 'flac', 'm4a', 'aac', 'pcm16', 'opus', 'webm', 'mp4', 'aiff'])
const BINARY_FILE_EXT_RE = /\.(?:pdf|zip|docx|xlsx|pptx|doc|xls|ppt|png|jpe?g|gif|webp|bmp|tiff?|ico|heic|mp3|wav|ogg|flac|m4a|aac|mp4|mov|avi|mkv|webm)$/iu
const BASE64_ONLY_RE = /^[A-Za-z0-9+/=\r\n]{64,}$/u

function looksLikeBinaryRawBase64(value: string, filename?: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length < 64) return false
  if (trimmed.startsWith('JVBERi0') || trimmed.startsWith('UEsDB') || trimmed.startsWith('/9j/') || trimmed.startsWith('iVBORw0KGgo')) {
    return BASE64_ONLY_RE.test(trimmed) && isStrictBase64Payload(trimmed)
  }
  if (typeof filename === 'string' && BINARY_FILE_EXT_RE.test(filename.trim())) {
    return BASE64_ONLY_RE.test(trimmed) && isStrictBase64Payload(trimmed)
  }
  return false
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
    if (isBinaryAttachmentMime(parsed.mime) && isStrictBase64Payload(parsed.base64)) {
      return
    }
    if (isTextDataUriMime(parsed.mime) && isStrictBase64Payload(parsed.base64)) {
      if (parsed.base64.length > MAX_TEXT_DATA_URI_BASE64_CHARS) {
        slots.push({
          get: () => '',
          set: () => undefined,
          isHistorical,
          targetType,
          preTruncated: true,
        })
        return
      }
      const decodedBuf = Buffer.from(parsed.base64, 'base64')
      if (decodedBuf.byteLength > MAX_TEXT_DATA_URI_DECODED_BYTES) {
        slots.push({
          get: () => '',
          set: () => undefined,
          isHistorical,
          targetType,
          preTruncated: true,
        })
        return
      }
      let decodedText = decodedBuf.toString('utf8')
      const prefix = parsed.prefix
      slots.push({
        get: () => decodedText,
        set: (next) => {
          decodedText = next
          container[field] = prefix + Buffer.from(next, 'utf8').toString('base64')
        },
        isHistorical,
        targetType,
      })
      return
    }
    // Unknown data URI MIME or non-strict base64 payload: keep fail-closed plaintext scan.
    slots.push({
      get: () => String(container[field] ?? ''),
      set: (next) => { container[field] = next },
      isHistorical,
      targetType,
    })
    return
  }

  const trimmedRaw = raw.trim()
  if (options.mimeType !== undefined) {
    if (isBinaryAttachmentMime(options.mimeType) && isStrictBase64Payload(trimmedRaw)) {
      return
    }
    if (isTextDataUriMime(options.mimeType) && isStrictBase64Payload(trimmedRaw)) {
      if (trimmedRaw.length > MAX_TEXT_DATA_URI_BASE64_CHARS) {
        slots.push({
          get: () => '',
          set: () => undefined,
          isHistorical,
          targetType,
          preTruncated: true,
        })
        return
      }
      const decodedBuf = Buffer.from(trimmedRaw, 'base64')
      if (decodedBuf.byteLength > MAX_TEXT_DATA_URI_DECODED_BYTES) {
        slots.push({
          get: () => '',
          set: () => undefined,
          isHistorical,
          targetType,
          preTruncated: true,
        })
        return
      }
      let decodedText = decodedBuf.toString('utf8')
      slots.push({
        get: () => decodedText,
        set: (next) => {
          decodedText = next
          container[field] = Buffer.from(next, 'utf8').toString('base64')
        },
        isHistorical,
        targetType,
      })
      return
    }
  }

  if (options.audioFormat !== undefined) {
    const fmt = options.audioFormat.trim().toLowerCase()
    if (AUDIO_FORMAT_SET.has(fmt) && BASE64_ONLY_RE.test(trimmedRaw) && isStrictBase64Payload(trimmedRaw)) {
      return
    }
  }
  if (looksLikeBinaryRawBase64(raw, options.filename)) {
    return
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

function collectMultimodalContentSlots(
  container: Record<string, unknown>,
  key: string,
  isHistorical: boolean,
  targetType: string,
  slots: GatewayDlpTextSlot[],
): void {
  const val = container[key]
  if (typeof val === 'string') {
    slots.push({
      get: () => String(container[key] ?? ''),
      set: (next) => { container[key] = next },
      isHistorical,
      targetType,
    })
    return
  }
  if (!Array.isArray(val)) return
  for (let i = 0; i < val.length; i += 1) {
    const part = val[i]
    if (typeof part === 'string') {
      const idx = i
      slots.push({
        get: () => String(val[idx] ?? ''),
        set: (next) => { val[idx] = next },
        isHistorical,
        targetType,
      })
      continue
    }
    if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
    const block = part as Record<string, unknown>
    const blockType = typeof block['type'] === 'string' ? block['type'] : ''
    // Skip image payloads explicitly to avoid false positives or scanning large base64 strings.
    if (blockType === 'image_url' || blockType === 'input_image' || blockType === 'image') continue
    if (typeof block['text'] === 'string') {
      slots.push({
        get: () => String(block['text'] ?? ''),
        set: (next) => { block['text'] = next },
        isHistorical,
        targetType: `${targetType}.${blockType || 'text'}`,
      })
    }
    if (typeof block['input_text'] === 'string') {
      slots.push({
        get: () => String(block['input_text'] ?? ''),
        set: (next) => { block['input_text'] = next },
        isHistorical,
        targetType: `${targetType}.input_text`,
      })
    }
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

export function extractLlmSlots(endpoint: string, body: Record<string, unknown>): GatewayDlpTextSlot[] {
  const slots: GatewayDlpTextSlot[] = []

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
        if (typeof rec['reasoning_content'] === 'string') {
          slots.push({
            get: () => String(rec['reasoning_content'] ?? ''),
            set: (next) => { rec['reasoning_content'] = next },
            isHistorical,
            targetType: 'chat.message.reasoning_content',
          })
        }
        const toolCalls = rec['tool_calls']
        if (Array.isArray(toolCalls)) {
          for (const tc of toolCalls) {
            if (tc === null || typeof tc !== 'object' || Array.isArray(tc)) continue
            const fn = (tc as Record<string, unknown>)['function']
            if (fn !== null && typeof fn === 'object' && !Array.isArray(fn) && typeof (fn as Record<string, unknown>)['arguments'] === 'string') {
              const fnRec = fn as Record<string, unknown>
              slots.push({
                get: () => String(fnRec['arguments'] ?? ''),
                set: (next) => { fnRec['arguments'] = next },
                isHistorical,
                targetType: 'chat.tool_call.arguments',
              })
            }
          }
        }
        const legacyFn = rec['function_call']
        if (legacyFn !== null && typeof legacyFn === 'object' && !Array.isArray(legacyFn) && typeof (legacyFn as Record<string, unknown>)['arguments'] === 'string') {
          const fnRec = legacyFn as Record<string, unknown>
          slots.push({
            get: () => String(fnRec['arguments'] ?? ''),
            set: (next) => { fnRec['arguments'] = next },
            isHistorical,
            targetType: 'chat.function_call.arguments',
          })
        }
      }
    }
    return slots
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
    if (typeof input === 'string') {
      slots.push({
        get: () => String(body['input'] ?? ''),
        set: (next) => { body['input'] = next },
        isHistorical: false,
        targetType: 'responses.input',
      })
      return slots
    }
    if (Array.isArray(input)) {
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
        }
      }
    }
    return slots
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

  return slots
}

function walkJsonStringSlots(
  container: unknown,
  targetType: string,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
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
          isHistorical: false,
          targetType,
        })
      } else {
        walkJsonStringSlots(val, targetType, slots, state, depth + 1)
      }
    }
    return
  }
  const obj = container as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    const val = obj[key]
    if (typeof val === 'string') {
      slots.push({
        get: () => String(obj[key] ?? ''),
        set: (next) => { obj[key] = next },
        isHistorical: false,
        targetType: `${targetType}.${key}`,
      })
    } else {
      walkJsonStringSlots(val, `${targetType}.${key}`, slots, state, depth + 1)
    }
  }
}

export interface McpExtractedSlots {
  slots: GatewayDlpTextSlot[]
  depthTruncated: boolean
}

export function extractMcpMessageSlots(msg: Record<string, unknown>): McpExtractedSlots {
  const slots: GatewayDlpTextSlot[] = []
  const state = { depthTruncated: false }
  const method = typeof msg['method'] === 'string' ? msg['method'] : ''
  const params = msg['params']
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    return { slots, depthTruncated: false }
  }
  const rec = params as Record<string, unknown>
  if (method === 'tools/call' || method === 'prompts/get') {
    if (rec['arguments'] !== undefined) {
      walkJsonStringSlots(rec['arguments'], `mcp.${method}.arguments`, slots, state)
    }
  } else if (method === 'resources/read') {
    if (typeof rec['uri'] === 'string') {
      slots.push({
        get: () => String(rec['uri'] ?? ''),
        set: (next) => { rec['uri'] = next },
        isHistorical: false,
        targetType: 'mcp.resources/read.uri',
      })
    }
  }
  return { slots, depthTruncated: state.depthTruncated }
}

function collectMcpResponseContentItem(
  item: unknown,
  targetType: string,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
): void {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return
  const rec = item as Record<string, unknown>
  if (typeof rec['text'] === 'string') {
    slots.push({
      get: () => String(rec['text'] ?? ''),
      set: (next) => { rec['text'] = next },
      isHistorical: false,
      targetType,
    })
  }
  if (typeof rec['blob'] === 'string') {
    const mimeType = typeof rec['mimeType'] === 'string' ? rec['mimeType'] : undefined
    addAttachmentDataSlot(rec, 'blob', false, `${targetType}.blob`, slots, { mimeType })
  }
  if (typeof rec['data'] === 'string') {
    const mimeType = typeof rec['mimeType'] === 'string' ? rec['mimeType'] : undefined
    addAttachmentDataSlot(rec, 'data', false, `${targetType}.data`, slots, { mimeType })
  }
  const resource = rec['resource']
  if (resource !== null && typeof resource === 'object' && !Array.isArray(resource)) {
    const resRec = resource as Record<string, unknown>
    if (typeof resRec['text'] === 'string') {
      slots.push({
        get: () => String(resRec['text'] ?? ''),
        set: (next) => { resRec['text'] = next },
        isHistorical: false,
        targetType: `${targetType}.resource.text`,
      })
    }
    if (typeof resRec['blob'] === 'string') {
      const mimeType = typeof resRec['mimeType'] === 'string' ? resRec['mimeType'] : undefined
      addAttachmentDataSlot(resRec, 'blob', false, `${targetType}.resource.blob`, slots, { mimeType })
    }
  }
  if (rec['structuredContent'] !== undefined) {
    walkJsonStringSlots(rec['structuredContent'], `${targetType}.structuredContent`, slots, state)
  }
}

function extractSingleMcpResponseSlots(
  msg: unknown,
  slots: GatewayDlpTextSlot[],
  state: { depthTruncated: boolean },
): void {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return
  const rec = msg as Record<string, unknown>
  const errVal = rec['error']
  if (errVal !== null && typeof errVal === 'object' && !Array.isArray(errVal)) {
    const errObj = errVal as Record<string, unknown>
    if (typeof errObj['message'] === 'string') {
      slots.push({
        get: () => String(errObj['message'] ?? ''),
        set: (next) => { errObj['message'] = next },
        isHistorical: false,
        targetType: 'mcp.response.error.message',
      })
    }
    if (typeof errObj['data'] === 'string') {
      slots.push({
        get: () => String(errObj['data'] ?? ''),
        set: (next) => { errObj['data'] = next },
        isHistorical: false,
        targetType: 'mcp.response.error.data',
      })
    } else if (errObj['data'] !== undefined) {
      walkJsonStringSlots(errObj['data'], 'mcp.response.error.data', slots, state)
    }
  }
  if (rec['params'] !== undefined) {
    walkJsonStringSlots(rec['params'], 'mcp.response.params', slots, state)
  }
  const result = rec['result']
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return
  const resObj = result as Record<string, unknown>

  if (Array.isArray(resObj['content'])) {
    for (const item of resObj['content']) {
      collectMcpResponseContentItem(item, 'mcp.response.content', slots, state)
    }
  }
  if (resObj['structuredContent'] !== undefined) {
    walkJsonStringSlots(resObj['structuredContent'], 'mcp.response.structuredContent', slots, state)
  }
  if (Array.isArray(resObj['contents'])) {
    for (const item of resObj['contents']) {
      collectMcpResponseContentItem(item, 'mcp.response.contents', slots, state)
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
          targetType: 'mcp.response.messages.content',
        })
      } else if (Array.isArray(pm['content'])) {
        for (const item of pm['content']) {
          collectMcpResponseContentItem(item, 'mcp.response.messages.content', slots, state)
        }
      } else {
        collectMcpResponseContentItem(pm['content'], 'mcp.response.messages.content', slots, state)
      }
    }
  }
}

export function extractMcpResponseSlots(payload: unknown): McpExtractedSlots {
  const slots: GatewayDlpTextSlot[] = []
  const state = { depthTruncated: false }
  if (Array.isArray(payload)) {
    for (const entry of payload) {
      extractSingleMcpResponseSlots(entry, slots, state)
    }
  } else {
    extractSingleMcpResponseSlots(payload, slots, state)
  }
  return { slots, depthTruncated: state.depthTruncated }
}

export async function inspectGatewaySlots(options: {
  store: Store
  securityStore: SecurityStore
  dlp: EffectiveGatewayDlp
  person: User
  deviceId: string
  endpoint: string
  slots: readonly GatewayDlpTextSlot[]
  preTruncated?: boolean
}): Promise<GatewayDlpOutcome> {
  const { store, securityStore, dlp, person, deviceId, endpoint, slots, preTruncated = false } = options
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
      if (result.matches.length === 0) continue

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

      if (slotNeedsRedaction && !anyBlocked) {
        // Apply redactions only for matches whose effective action is redact (low-confidence audit matches stay intact).
        const redactedMatches = result.matches.filter((m) => {
          const eff = emergencyBypass ? 'audit' : (m.action === 'block' && slot.isHistorical && !blockHistorical ? 'redact' : m.action)
          return eff === 'redact'
        })
        if (redactedMatches.length > 0) {
          let cursor = 0
          const pieces: string[] = []
          for (const m of redactedMatches) {
            pieces.push(original.slice(cursor, m.secretStart))
            pieces.push(m.placeholder)
            cursor = m.secretEnd
          }
          pieces.push(original.slice(cursor))
          const nextValue = pieces.join('')
          if (nextValue !== original) {
            slot.set(nextValue)
            rewroteBody = true
          }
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

  if (anyTimedOut) {
    const timeoutEventId = newId('dlp')
    try {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'gateway.dlp.scan_timeout',
        target: 'dlp-timeout',
        detail: {
          eventId: timeoutEventId,
          ruleId: 'dlp-timeout',
          category: 'dlp',
          action: dlp.action,
          endpoint,
          deviceId,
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
        httpStatus: 503,
        errorCode: 'dlp_scan_timeout',
        blockMessage: `[服务端网关硬管控] 安全扫描超时，已按强制策略中止转发（事件 ID: ${timeoutEventId}）。 / [Server Gateway Hard Control] DLP scan timed out under enforcing policy (Event ID: ${timeoutEventId}).`,
      }
    }
  }

  if (anyTruncated) {
    const truncatedEventId = newId('dlp')
    try {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'gateway.dlp.scan_truncated',
        target: 'dlp-truncated',
        detail: {
          eventId: truncatedEventId,
          ruleId: 'dlp-truncated',
          category: 'dlp',
          action: dlp.action,
          endpoint,
          deviceId,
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
        httpStatus: 413,
        errorCode: 'dlp_scan_truncated',
        blockMessage: `[服务端网关硬管控] 单段文本超过安全扫描长度上限，已按强制策略中止转发（事件 ID: ${truncatedEventId}）。 / [Server Gateway Hard Control] Payload text exceeded DLP scan limit under enforcing policy (Event ID: ${truncatedEventId}).`,
      }
    }
  }

  if (allMatches.length === 0) {
    return { verdict: 'allow', rewroteBody: false }
  }

  const eventId = newId('dlp')
  const primary = allMatches.find(item => item.effectiveAction === 'block')
    ?? allMatches.find(item => item.effectiveAction === 'redact')
    ?? allMatches[0]

  if (primary === undefined) {
    return { verdict: 'allow', rewroteBody: false }
  }

  const auditAction = emergencyBypass
    ? 'gateway.dlp.emergency_bypass'
    : anyBlocked
      ? 'gateway.dlp.blocked'
      : anyRedacted
        ? 'gateway.dlp.redacted'
        : 'gateway.dlp.detected'

  // Apply 60-second sliding-window deduplication only for observe-mode `gateway.dlp.detected`.
  const shouldWriteAudit = auditAction !== 'gateway.dlp.detected'
    || securityStore.shouldEmitObservedAudit(deviceId, primary.match.ruleId, primary.match.hmacFingerprint)

  if (shouldWriteAudit) {
    try {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: auditAction,
        target: primary.match.ruleId,
        detail: {
          eventId,
          ruleId: primary.match.ruleId,
          category: 'dlp',
          confidence: primary.match.confidence,
          action: primary.effectiveAction,
          endpoint,
          targetType: primary.targetType,
          matchCount: allMatches.length,
          hmacFingerprint: primary.match.hmacFingerprint,
          historical: primary.isHistorical,
          deviceId,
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
  deviceId: string
  endpoint: string
}): { push(text: string): void; flush(): void } {
  const { store, securityStore, dlp, person, deviceId, endpoint } = options
  const OVERLAP_CHARS = 4096
  const WINDOW_TRIGGER_CHARS = 16_384
  let buffer = ''

  const MAX_AUDITS_PER_WINDOW = 8

  const scanWindow = (windowText: string): void => {
    if (windowText.length === 0) return
    const res = dlp.engine.scanText(windowText, {
      hmacKey: dlp.hmacKey,
      excludePublicExamples: dlp.config.excludePublicExamples !== false,
      actionOverride: 'audit',
    })
    if (res.matches.length === 0) return
    const seen = new Set<string>()
    let emitted = 0
    for (const match of res.matches) {
      if (emitted >= MAX_AUDITS_PER_WINDOW) break
      const key = match.ruleId + ':' + match.hmacFingerprint
      if (seen.has(key)) continue
      seen.add(key)
      if (!securityStore.shouldEmitObservedAudit(deviceId, match.ruleId, match.hmacFingerprint)) continue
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
