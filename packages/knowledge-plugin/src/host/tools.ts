/**
 * Read-only Agent tools for enterprise knowledge base cross-space search and
 * on-demand document reading (`dsmatrix_kb_search`, `dsmatrix_kb_read`).
 * Zero static imports of `@deepseek-ai/*` or `zod`: registers plain ToolDefinition
 * objects onto the live Cordis `ctx.tools` service using its restricted JSON Schema subset.
 */

import type { KnowledgeSyncEngine } from './sync.ts'

export interface ToolsServiceLike {
  register(definition: Record<string, unknown>): (() => void) | void
}

export interface ToolsContextLike {
  get?(name: string): unknown
  tools?: ToolsServiceLike
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [
    { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
  ],
}

function safeGetTools(ctx: ToolsContextLike): ToolsServiceLike | undefined {
  if (typeof ctx.get === 'function') return ctx.get('tools') as ToolsServiceLike | undefined
  return ctx.tools
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function asOptionalInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.floor(value)
}

export function registerKnowledgeTools(ctx: ToolsContextLike, sync: KnowledgeSyncEngine): () => void {
  const tools = safeGetTools(ctx)
  if (tools === undefined || typeof tools.register !== 'function') return () => {}

  const disposers: Array<() => void> = []

  const disposeSearch = tools.register({
    name: 'dsmatrix_kb_search',
    description: 'Search authorized enterprise knowledge base documents across all accessible spaces (including unsynced optional spaces) by keywords or phrases. Returns matching document metadata and context snippets.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search keywords or phrase (supports English and Chinese).',
        },
        spaceId: {
          type: 'string',
          description: 'Optional knowledge space ID or slug to narrow the search.',
        },
        pathPrefix: {
          type: 'string',
          description: 'Optional relative folder path prefix inside the space.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of hits to return (1 to 50, default 10).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args: unknown, exec?: { signal?: AbortSignal }): Promise<string> {
      const record = (args !== null && typeof args === 'object' ? args : {}) as Record<string, unknown>
      const query = asOptionalString(record['query'])
      if (query === undefined) {
        return 'Error: query must be a non-empty string.'
      }
      const rawSpace = asOptionalString(record['spaceId'])
      const resolvedSpaceId = rawSpace === undefined ? undefined : sync.resolveSpaceId(rawSpace)
      const pathPrefix = asOptionalString(record['pathPrefix'])
      const rawLimit = asOptionalInt(record['limit'])
      const limit = rawLimit === undefined ? 10 : Math.max(1, Math.min(50, rawLimit))

      const serverHits = await sync.searchServer(query, {
        ...(resolvedSpaceId !== undefined ? { spaceId: resolvedSpaceId } : {}),
        ...(pathPrefix !== undefined ? { pathPrefix } : {}),
        limit,
        ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
      })
      if (serverHits.length > 0) {
        const lines = serverHits.map((hit, idx) => {
          const syncTag = hit.synced ? 'synced' : 'on-demand'
          const snippetPart = hit.snippet !== '' ? `\n   Snippet: ${hit.snippet}` : ''
          return `${String(idx + 1)}. [${hit.spaceSlug}] ${hit.relPath} (spaceId: ${hit.spaceId}, title: ${hit.title}, v${String(hit.version)}, ${syncTag})${snippetPart}`
        })
        return `Found ${String(serverHits.length)} matching knowledge document(s):\n${lines.join('\n')}\n\nUse dsmatrix_kb_read with spaceId and relPath to read a document's content.`
      }

      const localHits = sync.searchFiles(query, limit, resolvedSpaceId)
        .filter((item) => {
          if (pathPrefix === undefined) return true
          const cleanPrefix = pathPrefix.replace(/^\/+|\/+$/g, '').toLowerCase()
          const lower = item.relPath.toLowerCase()
          return lower === cleanPrefix || lower.startsWith(cleanPrefix + '/')
        })
      if (localHits.length === 0) {
        return `No matching knowledge documents found for "${query}".`
      }
      const lines = localHits.map((item, idx) => (
        `${String(idx + 1)}. [${item.slug}] ${item.relPath} (spaceId: ${item.spaceId}, synced, localPath: ${item.absPath})`
      ))
      return `Found ${String(localHits.length)} locally synced knowledge document(s):\n${lines.join('\n')}`
    },
  })
  if (typeof disposeSearch === 'function') disposers.push(disposeSearch)

  const disposeRead = tools.register({
    name: 'dsmatrix_kb_read',
    description: 'Read an authorized enterprise knowledge base document (including documents from unsynced optional spaces, which are downloaded on demand into a read-only local cache).',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      properties: {
        spaceId: {
          type: 'string',
          description: 'Knowledge space ID or slug.',
        },
        relPath: {
          type: 'string',
          description: 'Relative POSIX path of the document inside the knowledge space.',
        },
        maxChars: {
          type: 'integer',
          description: 'Maximum number of characters to return for text documents (default 32000, max 128000).',
        },
      },
      required: ['spaceId', 'relPath'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args: unknown, exec?: { signal?: AbortSignal }): Promise<string> {
      const record = (args !== null && typeof args === 'object' ? args : {}) as Record<string, unknown>
      const spaceRef = asOptionalString(record['spaceId'])
      const relPath = asOptionalString(record['relPath'])
      if (spaceRef === undefined || relPath === undefined) {
        return 'Error: spaceId and relPath are required.'
      }
      const rawMaxChars = asOptionalInt(record['maxChars'])
      const maxChars = rawMaxChars === undefined ? 32_000 : Math.max(256, Math.min(128_000, rawMaxChars))
      const doc = await sync.readDocumentOnDemand({
        spaceId: spaceRef,
        relPath,
        maxChars,
        ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
      })
      const header = [
        `Document: ${doc.slug}/${doc.relPath}`,
        `Space ID: ${doc.spaceId}`,
        `Local Path (read-only): ${doc.localPath}`,
        `MIME Type: ${doc.mimeType}`,
        `Size: ${String(doc.sizeBytes)} bytes`,
        ...(doc.version !== undefined ? [`Version: v${String(doc.version)}`] : []),
        `Synced Locally: ${doc.synced ? 'yes' : 'no (on-demand cache)'}`,
      ].join('\n')
      if (doc.isBinary) {
        return `${header}\n\nBinary file cached at the read-only local path above.`
      }
      const suffix = doc.truncated ? '\n\n[Truncated. Pass a larger maxChars or inspect the read-only local path directly.]' : ''
      return `${header}\n\n${doc.content}${suffix}`
    },
  })
  if (typeof disposeRead === 'function') disposers.push(disposeRead)

  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
