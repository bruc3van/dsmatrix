import { h } from '../ui.ts'
import type { ModelCatalogData } from '../types.ts'
import { extensionsTab } from './extensions-tab.ts'
import { modelsTab } from './models-catalog.ts'
import type {
  KnowledgeSpaceSummary,
  LibraryMcpSummary,
  LibrarySkillSummary,
  MarketData,
  ProfileDraft,
  ProfilePageContext,
} from './types.ts'

export function capabilitiesTab(
  ctx: ProfilePageContext,
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  catalog: ModelCatalogData,
  librarySkills: LibrarySkillSummary[],
  libraryMcps: LibraryMcpSummary[],
  marketData: MarketData | null,
  libraryKbSpaces: KnowledgeSpaceSummary[],
): HTMLDivElement {
  return h('div', {},
    modelsTab(ctx, draft, changed, writable, catalog),
    extensionsTab(draft, changed, writable, librarySkills, libraryMcps, marketData, libraryKbSpaces),
  )
}
