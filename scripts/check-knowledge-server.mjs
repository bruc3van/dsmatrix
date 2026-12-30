import { rmSync } from 'node:fs'
import { parseSectionArgs } from './lib/section-runner.mjs'
import { initHarness, pgUrl, work } from './checks/knowledge-server/harness.mjs'
import { runGatewayAndSetupPhase } from './checks/knowledge-server/gateway-and-setup.mjs'
import { runSpacesAndAclPhase } from './checks/knowledge-server/spaces-and-acl.mjs'
import { runIsolationAndFoldersPhase } from './checks/knowledge-server/isolation-and-folders.mjs'
import { runSearchAndV17Phase } from './checks/knowledge-server/search-and-v17.mjs'
import { runMovesAndRegressionsPhase } from './checks/knowledge-server/moves-and-regressions.mjs'
import { runSubtreeAndStoragePhase } from './checks/knowledge-server/subtree-and-storage.mjs'
import { runDeliveryLimitsAndChunkedUploadsPhase } from './checks/knowledge-server/delivery-limits-and-chunked-uploads.mjs'

export const KNOWLEDGE_SERVER_SECTIONS = [
  "gateway-and-setup",
  "spaces-and-acl",
  "isolation-and-folders",
  "search-and-v17",
  "moves-and-regressions",
  "subtree-and-storage",
  "delivery-limits-and-chunked-uploads"
]

const DEPENDENCIES = {
  'spaces-and-acl': ['gateway-and-setup'],
  'isolation-and-folders': ['gateway-and-setup', 'spaces-and-acl'],
  'search-and-v17': ['gateway-and-setup', 'spaces-and-acl', 'isolation-and-folders'],
  'moves-and-regressions': ['gateway-and-setup', 'spaces-and-acl', 'isolation-and-folders', 'search-and-v17'],
}

const { listSections, sections } = parseSectionArgs('check-knowledge-server', KNOWLEDGE_SERVER_SECTIONS, process.argv.slice(2), DEPENDENCIES)
if (listSections) {
  console.log(KNOWLEDGE_SERVER_SECTIONS.join('\n'))
} else {
  initHarness()
  const ctx = {}
  try {
    try {
      if (sections.has('gateway-and-setup')) await runGatewayAndSetupPhase(ctx)
      if (sections.has('spaces-and-acl')) await runSpacesAndAclPhase(ctx)
      if (sections.has('isolation-and-folders')) await runIsolationAndFoldersPhase(ctx)
      if (sections.has('search-and-v17')) await runSearchAndV17Phase(ctx)
      if (sections.has('moves-and-regressions')) await runMovesAndRegressionsPhase(ctx)
    } finally {
      if (ctx.app !== undefined) await ctx.app.close()
      else if (ctx.db !== undefined) await ctx.db.close()
    }
    if (sections.has('subtree-and-storage')) await runSubtreeAndStoragePhase(ctx)
    if (sections.has('delivery-limits-and-chunked-uploads')) await runDeliveryLimitsAndChunkedUploadsPhase(ctx)
    console.log(`✓ enterprise knowledge base server integration checks passed (${pgUrl ? 'postgres' : 'sqlite'})`)
  } finally {
    if (ctx.upstream !== undefined) await ctx.upstream.close()
    if (work) rmSync(work, { recursive: true, force: true })
  }
}
