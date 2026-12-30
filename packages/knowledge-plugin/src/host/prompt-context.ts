/**
 * Builds the concise read-only enterprise knowledge base directory summary
 * injected into the DSH Agent system prompt (`dsmatrix:knowledge-spaces`).
 */

import { join } from 'node:path'
import { type KnowledgeSnapshot, normalizePosixPath } from '../shared/types.ts'

export function buildKnowledgeSpacesPrompt(snapshot: KnowledgeSnapshot): string {
  if (!snapshot.enabled || snapshot.spaces.length === 0) return ''
  const lines: string[] = [
    'Authorized enterprise knowledge base spaces (read-only):',
  ]
  for (const space of snapshot.spaces) {
    const isSynced = (space.syncPolicy === 'auto' || space.subscribed) && space.status !== 'idle'
    if (isSynced) {
      const localDir = normalizePosixPath(join(snapshot.knowledgeDir, space.slug))
      const onDemandNote = (space.onDemandFiles ?? 0) > 0
        ? `, ${String(space.onDemandFiles)} large file(s) on-demand`
        : ''
      lines.push(`- [${space.slug}] ${space.name} (spaceId: ${space.id}, synced -> ${localDir}/, ${String(space.syncedFiles)} local file(s)${onDemandNote})`)
    } else {
      lines.push(`- [${space.slug}] ${space.name} (spaceId: ${space.id}, on-demand)`)
    }
  }
  lines.push(
    'For synced spaces, inspect files directly under the read-only local directory using native file, grep, document, image/vision, or Python tools. For on-demand spaces or deferred large files, use dsmatrix_kb_list or dsmatrix_kb_search to locate paths, then call dsmatrix_kb_read (with materializeOnly: true for binary/large files) to download the full file to a read-only localPath for direct processing.',
  )
  return lines.join('\n')
}
