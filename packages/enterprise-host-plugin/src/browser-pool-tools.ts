import { uploadBufferToBridgeArtifact } from './artifact-upload.ts'
import { callControlBridgeJson, resolveControlBridgeCredentials } from './bridge-client.ts'
import type {
  AttachmentsServiceLike,
  BrowserUseServiceLike,
  EnterpriseHostBrowserPoolConfig,
  HostContextLike,
  SessionLike,
  SystemPromptServiceLike,
  ToolsServiceLike,
} from './types.ts'

const BROWSER_POOL_ROUTING_PROMPT = [
  'Web browsing and workspace escalation routing policy:',
  '- For routine web page reading, DOM interaction, form filling, and page screenshots, prefer the managed isolated browser tools (`dsmatrix_browser_navigate`, `dsmatrix_browser_interact`, `dsmatrix_browser_screenshot`, `dsmatrix_browser_close`).',
  '- Close finished browser sessions with `dsmatrix_browser_close` to release per-user concurrency slots.',
  '- Only escalate to a full virtual desktop (`dsmatrix_escalate_virtual_desktop`, when available) if the task requires native Linux GUI applications, multi-window desktop collaboration, persistent browser login state, or human login/CAPTCHA takeover.',
].join('\n')

function safeGet<T>(ctx: HostContextLike, name: string): T | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name) as T | undefined
  } catch (_missingService) {
    // Optional Cordis service may not be provided in the active profile.
    return undefined
  }
}

async function disposeResource(resource: unknown): Promise<void> {
  if (typeof resource === 'function') {
    await (resource as () => unknown)()
    return
  }
  if (resource !== null && typeof resource === 'object') {
    const disposable = resource as { dispose?: () => unknown }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

function resolveScreenshotArtifactPath(
  agent: unknown,
  activeRunsBySession?: ReadonlyMap<string, string>,
): string | undefined {
  if (activeRunsBySession !== undefined && activeRunsBySession.size > 0) {
    let cursor: unknown = agent
    for (let depth = 0; depth < 8 && cursor !== null && typeof cursor === 'object'; depth += 1) {
      const rec = cursor as {
        session?: SessionLike
        parentSessionId?: unknown
        parent?: unknown
      }
      const candidates = [
        rec.session?.id,
        rec.session?.header?.id,
        rec.session?.header?.parentSession,
        rec.session?.parentSessionId,
        rec.session?.header?.parentSessionId,
        rec.session?.header?.parentId,
        typeof rec.parentSessionId === 'string' ? rec.parentSessionId : undefined,
      ]
      for (const candidate of candidates) {
        if (typeof candidate !== 'string' || candidate === '') continue
        const hostRunId = activeRunsBySession.get(candidate)
        if (hostRunId !== undefined && hostRunId !== '') {
          return `/host-runs/${encodeURIComponent(hostRunId)}/artifacts`
        }
      }
      cursor = rec.parent
    }
  }
  const headlessRunId = process.env['DSMATRIX_RUN_ID']?.trim()
  if (headlessRunId !== undefined && headlessRunId !== '') {
    return '/artifacts'
  }
  return undefined
}

export interface BrowserPoolToolsHandle {
  cleanup(): Promise<void>
}

export function attachBrowserPoolToolsModule(
  ctx: HostContextLike,
  config: EnterpriseHostBrowserPoolConfig,
  activeRunsBySession?: ReadonlyMap<string, string>,
): BrowserPoolToolsHandle {
  if (config.enabled === false) {
    return { cleanup: async () => undefined }
  }
  const disposers: Array<() => Promise<void> | void> = []
  let screenshotSeq = 0

  const callBrowserGateway = async (
    action: 'navigate' | 'interact' | 'screenshot' | 'close',
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const creds = resolveControlBridgeCredentials(config)
    if (creds === undefined) {
      throw new Error('Managed browser pool control bridge is unavailable in this environment')
    }
    const res = await callControlBridgeJson(creds, 'POST', `/browser/${action}`, payload, signal, 50_000)
    if (res.status < 200 || res.status >= 300) {
      const code = typeof res.data['error'] === 'string' ? res.data['error'] : `http_${String(res.status)}`
      const msg = typeof res.data['message'] === 'string' ? res.data['message'] : code
      throw new Error(`Browser pool ${action} failed (${code}): ${msg}`)
    }
    return res.data
  }

  const mountTools = (targetCtx: HostContextLike): (() => void) => {
    const toolsSvc = safeGet<ToolsServiceLike>(targetCtx, 'tools')
    if (toolsSvc === undefined || typeof toolsSvc.register !== 'function') return () => undefined
    const toolDisposers: Array<() => void> = []

    toolDisposers.push(toolsSvc.register({
      name: 'dsmatrix_browser_navigate',
      host: 'independent',
      isConcurrencySafe: () => false,
      description: 'Open an http(s) URL in a stateless managed isolated browser session and return its browserSessionId, title, finalUrl, visible text summary, and interactive elements. Pass browserSessionId to reuse an existing session or omit it to create a new isolated session.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Target http:// or https:// URL to open.' },
          browserSessionId: { type: 'string', description: 'Optional existing browserSessionId to reuse.' },
          waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'] },
        },
        required: ['url'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            browserSessionId: { type: 'string' },
            finalUrl: { type: 'string' },
            title: { type: 'string' },
            textSummary: { type: 'string' },
            interactiveElements: { type: 'array' },
          },
          required: ['browserSessionId', 'finalUrl', 'title', 'textSummary', 'interactiveElements'],
          additionalProperties: false,
        },
        render(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
          const rec = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
          const sid = typeof rec['browserSessionId'] === 'string' ? rec['browserSessionId'] : ''
          const title = typeof rec['title'] === 'string' ? rec['title'] : ''
          const finalUrl = typeof rec['finalUrl'] === 'string' ? rec['finalUrl'] : ''
          const summary = typeof rec['textSummary'] === 'string' ? rec['textSummary'] : ''
          const els = Array.isArray(rec['interactiveElements']) ? rec['interactiveElements'] : []
          const elLines = els.slice(0, 25).map((item) => {
            const r = item !== null && typeof item === 'object' ? item as Record<string, unknown> : {}
            return `- [${String(r['tag'] ?? '')}] ${String(r['selector'] ?? '')}: ${String(r['text'] ?? '')}`
          }).join('\n')
          return [{
            type: 'text',
            text: `Session: ${sid}\nTitle: ${title}\nURL: ${finalUrl}\n\nSummary:\n${summary}${elLines !== '' ? `\n\nInteractive elements:\n${elLines}` : ''}`,
          }]
        },
      },
      async execute(rawArgs: unknown, exec: { signal?: AbortSignal }): Promise<Record<string, unknown>> {
        const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? rawArgs as Record<string, unknown>
          : {}
        const url = typeof args['url'] === 'string' ? args['url'].trim() : ''
        if (url === '') throw new Error('url is required')
        const data = await callBrowserGateway('navigate', {
          url,
          ...(typeof args['browserSessionId'] === 'string' && args['browserSessionId'].trim() !== '' ? { browserSessionId: args['browserSessionId'].trim() } : {}),
          ...(typeof args['waitUntil'] === 'string' ? { waitUntil: args['waitUntil'] } : {}),
        }, exec.signal)
        return {
          browserSessionId: typeof data['browserSessionId'] === 'string' ? data['browserSessionId'] : '',
          finalUrl: typeof data['finalUrl'] === 'string' ? data['finalUrl'] : url,
          title: typeof data['title'] === 'string' ? data['title'] : '',
          textSummary: typeof data['textSummary'] === 'string' ? data['textSummary'] : '',
          interactiveElements: Array.isArray(data['interactiveElements']) ? data['interactiveElements'] : [],
        }
      },
    }))

    toolDisposers.push(toolsSvc.register({
      name: 'dsmatrix_browser_interact',
      host: 'independent',
      isConcurrencySafe: () => false,
      description: 'Perform a DOM interaction (click, fill, type, press, scroll, or wait_for_selector) inside an existing managed browser session identified by browserSessionId.',
      parameters: {
        type: 'object',
        properties: {
          browserSessionId: { type: 'string', description: 'Active browserSessionId returned by dsmatrix_browser_navigate.' },
          action: { type: 'string', enum: ['click', 'fill', 'type', 'press', 'scroll', 'wait_for_selector'] },
          selector: { type: 'string', description: 'CSS selector for click/fill/type/press/wait_for_selector.' },
          text: { type: 'string', description: 'Text input for fill or type.' },
          key: { type: 'string', description: 'Keyboard key name for press (e.g. Enter, Escape).' },
          deltaY: { type: 'number', description: 'Vertical scroll delta in pixels for scroll.' },
          timeoutMs: { type: 'number', description: 'Optional action timeout in milliseconds.' },
        },
        required: ['browserSessionId', 'action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            browserSessionId: { type: 'string' },
            finalUrl: { type: 'string' },
            title: { type: 'string' },
            textSummary: { type: 'string' },
          },
          required: ['browserSessionId', 'finalUrl', 'title', 'textSummary'],
          additionalProperties: false,
        },
        render(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
          const rec = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
          return [{
            type: 'text',
            text: `Session: ${String(rec['browserSessionId'] ?? '')}\nTitle: ${String(rec['title'] ?? '')}\nURL: ${String(rec['finalUrl'] ?? '')}\n\n${String(rec['textSummary'] ?? '')}`,
          }]
        },
      },
      async execute(rawArgs: unknown, exec: { signal?: AbortSignal }): Promise<Record<string, unknown>> {
        const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? rawArgs as Record<string, unknown>
          : {}
        const data = await callBrowserGateway('interact', args, exec.signal)
        return {
          browserSessionId: typeof data['browserSessionId'] === 'string' ? data['browserSessionId'] : String(args['browserSessionId'] ?? ''),
          finalUrl: typeof data['finalUrl'] === 'string' ? data['finalUrl'] : '',
          title: typeof data['title'] === 'string' ? data['title'] : '',
          textSummary: typeof data['textSummary'] === 'string' ? data['textSummary'] : '',
        }
      },
    }))

    toolDisposers.push(toolsSvc.register({
      name: 'dsmatrix_browser_screenshot',
      host: 'independent',
      isConcurrencySafe: () => false,
      description: 'Capture a PNG screenshot of the current viewport or full page in an existing managed browser session.',
      parameters: {
        type: 'object',
        properties: {
          browserSessionId: { type: 'string', description: 'Active browserSessionId.' },
          fullPage: { type: 'boolean', description: 'Capture full scrollable page when true; viewport only by default.' },
        },
        required: ['browserSessionId'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            browserSessionId: { type: 'string' },
            finalUrl: { type: 'string' },
            title: { type: 'string' },
            width: { type: 'number' },
            height: { type: 'number' },
            bytes: { type: 'number' },
            attachment: { type: 'object' },
          },
          required: ['browserSessionId', 'finalUrl', 'title', 'width', 'height', 'bytes'],
          additionalProperties: false,
        },
        render(_args: unknown, value: unknown): Array<Record<string, unknown>> {
          const rec = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
          const blocks: Array<Record<string, unknown>> = [{
            type: 'text',
            text: `Screenshot captured (${String(rec['width'] ?? 0)}x${String(rec['height'] ?? 0)}, ${String(rec['bytes'] ?? 0)} bytes) for ${String(rec['finalUrl'] ?? '')}`,
          }]
          if (rec['attachment'] !== null && typeof rec['attachment'] === 'object') {
            blocks.push({ type: 'image', attachment: rec['attachment'] })
          }
          return blocks
        },
      },
      async execute(
        rawArgs: unknown,
        exec: { signal?: AbortSignal; agent?: { session?: SessionLike } },
      ): Promise<Record<string, unknown>> {
        const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? rawArgs as Record<string, unknown>
          : {}
        const data = await callBrowserGateway('screenshot', {
          browserSessionId: typeof args['browserSessionId'] === 'string' ? args['browserSessionId'].trim() : '',
          fullPage: args['fullPage'] === true,
        }, exec.signal)
        const pngBase64 = typeof data['pngBase64'] === 'string' ? data['pngBase64'] : ''
        let attachment: Record<string, unknown> | undefined
        const attachmentsSvc = safeGet<AttachmentsServiceLike>(targetCtx, 'attachments') ?? safeGet<AttachmentsServiceLike>(ctx, 'attachments')
        if (pngBase64 !== '') {
          const buf = Buffer.from(pngBase64, 'base64')
          if (attachmentsSvc !== undefined && typeof attachmentsSvc.saveImage === 'function') {
            attachment = await attachmentsSvc.saveImage({
              data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
              mediaType: 'image/png',
              name: 'browser-screenshot.png',
            })
          }
          const creds = resolveControlBridgeCredentials(config)
          if (creds !== undefined && buf.byteLength > 0) {
            const artifactPath = resolveScreenshotArtifactPath(exec.agent, activeRunsBySession)
            if (artifactPath !== undefined) {
              screenshotSeq += 1
              const relPath = `screenshots/browser-${String(Date.now())}-${String(screenshotSeq)}.png`
              await uploadBufferToBridgeArtifact(creds, artifactPath, relPath, buf, 'image/png', {
                ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
              }).catch(() => undefined)
            }
          }
        }
        return {
          browserSessionId: typeof data['browserSessionId'] === 'string' ? data['browserSessionId'] : String(args['browserSessionId'] ?? ''),
          finalUrl: typeof data['finalUrl'] === 'string' ? data['finalUrl'] : '',
          title: typeof data['title'] === 'string' ? data['title'] : '',
          width: typeof data['width'] === 'number' ? data['width'] : 0,
          height: typeof data['height'] === 'number' ? data['height'] : 0,
          bytes: typeof data['bytes'] === 'number' ? data['bytes'] : 0,
          ...(attachment !== undefined ? { attachment } : {}),
        }
      },
    }))

    toolDisposers.push(toolsSvc.register({
      name: 'dsmatrix_browser_close',
      host: 'independent',
      isConcurrencySafe: () => false,
      description: 'Explicitly close a managed isolated browser session and release its concurrency slot.',
      parameters: {
        type: 'object',
        properties: {
          browserSessionId: { type: 'string', description: 'Active browserSessionId to close.' },
        },
        required: ['browserSessionId'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            closed: { type: 'boolean' },
            browserSessionId: { type: 'string' },
          },
          required: ['closed', 'browserSessionId'],
          additionalProperties: false,
        },
        render(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
          const rec = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
          return [{
            type: 'text',
            text: rec['closed'] === true
              ? `Closed browser session ${String(rec['browserSessionId'] ?? '')}`
              : `Browser session ${String(rec['browserSessionId'] ?? '')} was already closed`,
          }]
        },
      },
      async execute(rawArgs: unknown, exec: { signal?: AbortSignal }): Promise<Record<string, unknown>> {
        const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? rawArgs as Record<string, unknown>
          : {}
        const sid = typeof args['browserSessionId'] === 'string' ? args['browserSessionId'].trim() : ''
        const data = await callBrowserGateway('close', { browserSessionId: sid }, exec.signal)
        return {
          closed: data['closed'] === true,
          browserSessionId: typeof data['browserSessionId'] === 'string' ? data['browserSessionId'] : sid,
        }
      },
    }))

    return () => {
      for (const dispose of toolDisposers.reverse()) dispose()
    }
  }

  const mountBrowserUsePlaceholder = (targetCtx: HostContextLike): (() => Promise<void> | void) => {
    const browserUse = safeGet<BrowserUseServiceLike>(targetCtx, 'browserUse')
    if (browserUse === undefined || typeof browserUse.register !== 'function') return () => undefined
    try {
      return browserUse.register('dsmatrix-browser-pool')
    } catch (_alreadyRegistered) {
      // Another provider already claimed browserUse; avoid failing host plugin startup.
      return () => undefined
    }
  }

  const mountSystemPrompt = (targetCtx: HostContextLike): (() => void) => {
    const sp = safeGet<SystemPromptServiceLike>(targetCtx, 'systemPrompt')
    if (sp === undefined || typeof sp.context !== 'function') return () => undefined
    return sp.context({
      name: 'dsmatrix-browser-workspace-routing',
      order: 117,
      interpolate: false,
      text: (assembleCtx: unknown) => {
        const ac = assembleCtx as { scope?: unknown } | undefined
        const toolsSvc = safeGet<ToolsServiceLike>(targetCtx, 'tools')
        if (toolsSvc !== undefined && typeof toolsSvc.get === 'function') {
          if (toolsSvc.get('dsmatrix_browser_navigate', ac?.scope) === undefined) return ''
        }
        return BROWSER_POOL_ROUTING_PROMPT
      },
    })
  }

  if (typeof ctx.inject === 'function') {
    const toolsFork = ctx.inject(['tools'], (child) => mountTools(child))
    disposers.push(() => disposeResource(toolsFork))
    const browserUseFork = ctx.inject(['browserUse'], (child) => mountBrowserUsePlaceholder(child))
    disposers.push(() => disposeResource(browserUseFork))
    const promptFork = ctx.inject(['systemPrompt'], (child) => mountSystemPrompt(child))
    disposers.push(() => disposeResource(promptFork))
  } else {
    disposers.push(mountTools(ctx))
    disposers.push(mountBrowserUsePlaceholder(ctx))
    disposers.push(mountSystemPrompt(ctx))
  }

  return {
    async cleanup(): Promise<void> {
      for (const dispose of disposers.reverse()) {
        await dispose()
      }
    },
  }
}
