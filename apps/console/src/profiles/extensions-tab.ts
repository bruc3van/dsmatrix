import { t, tf } from '../i18n.ts'
import { loc } from '../localized.ts'
import { api, isApiError } from '../api.ts'
import { mcpJsonErrorText, parseMcpJsonDetailed } from '../mcp-json.ts'
import {
  badge, busy, button, callout, confirmAction, empty, field, h, icon, openDialog, panel, searchBox, select, table, toast, } from '../ui.ts'
import type { ManagedMcpServer, ManagedSkill, PluginInstallPolicy, RequiredPlugin } from '@dsmatrix/protocol/desired-state'
import type { KnowledgeLibraryEntry, ProfileSpec } from '@dsmatrix/protocol/profile'
import { isPluginInstallPolicy, sameMembers } from './resolver.ts'
import { addRow, chips } from './tools-tab.ts'
import type {
  ApprovedMarketPlugin,
  KnowledgeDocumentSummary,
  KnowledgeSelectionRef,
  KnowledgeSpaceSummary,
  LibraryMcpSummary,
  LibrarySkillSummary,
  MarketData,
  McpTableRow,
  ProfileDraft,
  PromotedSkillResponse,
} from './types.ts'

export function extractSkillMeta(skill: ManagedSkill): { title: string; description: string } {
  const md = String(skill.files?.['SKILL.md'] ?? '')
  const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  let description = ''
  if (fm?.[1]) {
    const block = fm[1].match(/^description:\s*[|>][-+]?\s*\r?\n((?:[ \t]+.*\r?\n?)+)/m)
    if (block?.[1]) {
      description = block[1].split(/\r?\n/).map(line => line.trim()).filter(Boolean).join(' ').slice(0, 500)
    } else {
      const line = fm[1].match(/^description:\s*(.+)$/m)
      if (line?.[1]) {
        const raw = line[1].trim()
        if (!/^[|>][-+]?$/.test(raw)) description = raw.replace(/^(['"])(.*)\1$/, '$2').slice(0, 500)
      }
    }
  }
  const heading = md.match(/^#\s+(.+)$/m)
  const title = (heading?.[1] ? heading[1].trim() : skill.name).slice(0, 120) || skill.name
  return { title, description }
}

export async function promoteInlineSkill(
  skill: ManagedSkill,
  spec: ProfileSpec,
  libraryRef: { items: LibrarySkillSummary[] },
  redraw: () => void,
): Promise<void> {
  const id = String(skill.name).trim()
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
    toast(t('Skill ID 只能包含小写字母、数字和 . _ -，且以字母或数字开头'), 'bad')
    return
  }
  const { title, description } = extractSkillMeta(skill)
  let promoted: PromotedSkillResponse | null = null
  let reused = false
  try {
    promoted = await api<PromotedSkillResponse>('PUT', '/admin/api/skills/' + encodeURIComponent(id), {
      createOnly: true,
      title,
      description,
      distribution: 'profile',
      files: skill.files,
    })
  } catch (error) {
    if (!isApiError(error) || error.code !== 'skill_id_taken') throw error
    const ok = await confirmAction({
      title: tf('Skill 库中已存在「{id}」', { id }),
      text: t('是否将此场景包改为引用 Skill 库中的现有版本，并移除内嵌副本？'),
      confirmLabel: t('改用 Skill 库版本'),
      danger: false,
    })
    if (!ok) return
    reused = true
  }
  if (promoted) {
    const promotedSummary: LibrarySkillSummary = {
      id: promoted.id,
      title: promoted.title,
      description: promoted.description,
      distribution: promoted.distribution,
      version: promoted.version,
      files: Object.keys(promoted.files ?? {}),
    }
    libraryRef.items = [...libraryRef.items.filter(item => item.id !== promoted.id), promotedSummary]
  } else {
    libraryRef.items = await api<LibrarySkillSummary[]>('GET', '/admin/api/skills').catch(() => libraryRef.items)
  }
  spec.skills = (spec.skills ?? []).filter(item => item !== skill)
  if (spec.skills.length === 0) delete spec.skills
  spec.skillLibrary = [...new Set([...(spec.skillLibrary ?? []), id])]
  redraw()
  toast(reused
    ? tf('已改用 Skill 库中的「{name}」，请保存场景包生效', { name: id })
    : tf('已将「{name}」转入 Skill 库并建立引用，请保存场景包生效', { name: id }))
}

export function formatPluginSpecVersion(plugin: { name?: string; spec?: string } | null | undefined): string {
  const name = typeof plugin?.name === 'string' ? plugin.name : ''
  const spec = typeof plugin?.spec === 'string' ? plugin.spec : ''
  if (name !== '' && spec.startsWith(name + '@')) {
    return spec.slice(name.length + 1)
  }
  if (/^git\+/i.test(spec)) {
    const hash = spec.split('#')[1]?.split('&')[0] ?? ''
    if (hash !== '') return 'git#' + hash.slice(0, 7)
  }
  return spec
}

export function pluginRegistryMismatchWarning(
  spec: ProfileSpec | null | undefined,
  marketData: MarketData | null | undefined,
): string[] {
  const effectiveRegistry = (spec?.plugins?.registry || marketData?.settings?.registry || '').trim()
  if (effectiveRegistry === '') return []
  const effectiveFallbacks = Array.isArray(spec?.plugins?.fallbackRegistries)
    ? spec.plugins.fallbackRegistries
    : marketData?.settings?.fallbackRegistries
  if (!Array.isArray(effectiveFallbacks) || effectiveFallbacks.length > 0) return []
  const hostedVersionsByName = new Map<string, Set<string>>()
  const addHostedVersion = (name: string, version: string) => {
    if (name === '' || version === '') return
    let set = hostedVersionsByName.get(name)
    if (set === undefined) {
      set = new Set<string>()
      hostedVersionsByName.set(name, set)
    }
    set.add(version)
  }
  for (const [name, versions] of Object.entries(marketData?.hostedVersions ?? {})) {
    if (!Array.isArray(versions)) continue
    for (const version of versions) {
      if (typeof version === 'string') addHostedVersion(name, version)
    }
  }
  const customRegistryNames = new Set<string>()
  for (const item of marketData?.plugins ?? []) {
    if (item?.status !== 'approved') continue
    if (item.version?.source?.type === 'hosted' && typeof item.version.version === 'string') {
      addHostedVersion(item.name, item.version.version)
    } else if (item.version?.source?.type === 'npm' && typeof item.version.source.registry === 'string' && item.version.source.registry.trim() !== '') {
      customRegistryNames.add(item.name)
    }
  }
  return (spec?.plugins?.required ?? [])
    .filter((plugin) => {
      if (/^git\+/i.test(plugin.spec) || /^https?:\/\//i.test(plugin.spec)) return false
      if (customRegistryNames.has(plugin.name)) return false
      const hostedSet = hostedVersionsByName.get(plugin.name)
      if (hostedSet !== undefined && hostedSet.size > 0) {
        const prefix = plugin.name + '@'
        const specVersion = plugin.spec.startsWith(prefix) ? plugin.spec.slice(prefix.length) : undefined
        return specVersion === undefined || !hostedSet.has(specVersion)
      }
      return true
    })
    .map(plugin => plugin.name)
}

export function pluginPolicyLabel(policy: PluginInstallPolicy | undefined): string {
  if (policy === 'min') return t('最低版本必装（允许升级）')
  if (policy === 'seed') return t('首次预装（仅装一次，允许升级与卸载）')
  if (policy === 'manual') return t('工作台按需安装（不自动拉取）')
  return t('强制锁定版本')
}

export function pluginPolicySelect(
  value: PluginInstallPolicy | undefined,
  onChange: (next: PluginInstallPolicy) => void,
  writable: boolean,
  label = t('分发策略'),
  className?: string,
): HTMLSelectElement {
  const el = select([
    ['exact', pluginPolicyLabel('exact')],
    ['min', pluginPolicyLabel('min')],
    ['seed', pluginPolicyLabel('seed')],
    ['manual', pluginPolicyLabel('manual')],
  ], value ?? 'exact', (next) => {
    if (isPluginInstallPolicy(next)) onChange(next)
  }, label, className)
  el.disabled = !writable
  return el
}

export function extensionsTab(
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  librarySkills: LibrarySkillSummary[] = [],
  libraryMcps: LibraryMcpSummary[] = [],
  marketData: MarketData | null = null,
  libraryKbSpaces: KnowledgeSpaceSummary[] = [],
): HTMLDivElement {
  const spec = draft.spec
  const libraryRef = { items: librarySkills }
  const mcpLibraryRef = { items: libraryMcps }
  const kbLibraryRef = { items: libraryKbSpaces }
  let defaultPolicy: PluginInstallPolicy = 'seed'
  let pluginAdvancedOpen = false
  let globalSkillsOpen = false
  let globalMcpsOpen = false
  const host = h('div')
  const redraw = () => { changed(); host.replaceChildren(...sections()) }
  const sections = (): HTMLElement[] => {
    const skillById = new Map<string, LibrarySkillSummary>(libraryRef.items.map(item => [item.id, item]))
    const kbById = new Map<string, KnowledgeSpaceSummary>(kbLibraryRef.items.map(item => [item.id, item]))
    const globalSkills = libraryRef.items.filter(item => item.distribution === 'everyone')
    const globalMcps = mcpLibraryRef.items.filter(item => item.distribution === 'everyone' && item.config?.enabled !== false)
    const unhostedWarnings = pluginRegistryMismatchWarning(spec, marketData)
    const mcpRows: McpTableRow[] = [
      ...(spec.mcpLibrary ?? []).map((name): McpTableRow => ({ library: true, name })),
      ...(spec.mcp ?? []).map((server): McpTableRow => ({ library: false, name: server.name, server })),
    ]
    const pluginAdvCount = (spec.plugins?.indexes?.length ?? 0)
      + (spec.plugins?.blocked?.length ?? 0)
      + (spec.plugins?.registry ? 1 : 0)
      + (Array.isArray(spec.plugins?.fallbackRegistries) ? 1 : 0)
    const pluginAdvSummary = pluginAdvCount > 0
      ? tf('源设置与高级插件策略（已覆盖 {n} 项）', { n: pluginAdvCount })
      : t('源设置与高级插件策略（默认继承组织设置）')

    return [
      // 1. knowledge library (highest daily frequency after models)
      panel({
        title: t('知识库'),
        description: t('命中此场景包的成员自动获得对应知识库的访问与自动同步权限'),
        actions: writable ? [
          button(t('从知识库选择'), { kind: 'small', iconName: 'folder', onclick: (event) => {
            const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
            void busy(btn, () => pickKnowledgeFromLibrary(spec, kbLibraryRef, redraw))
          } }),
        ] : [],
        body: [
          (spec.knowledgeLibrary ?? []).length > 0 && table([
            { label: t('知识库 / 目录'), cell: entry => {
              const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
              const space = kbById.get(ref.spaceId)
              return h('div', {},
                h('a', { class: 'cell-title', href: '#/knowledge/' + encodeURIComponent(ref.spaceId) }, space?.name ?? ref.spaceId),
                h('div', { class: 'cell-sub mono' }, ref.pathPrefix ? `${space?.slug ?? ref.spaceId} / ${ref.pathPrefix}` : space?.slug ?? ref.spaceId))
            } },
            { label: t('状态'), cell: entry => {
              const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
              return badge(kbById.has(ref.spaceId) ? t('自动同步') : t('库中已归档或删除'), kbById.has(ref.spaceId) ? 'plain' : 'warn')
            } },
            { label: '', className: 'right', cell: entry => writable && button('', { kind: 'ghost icon-only small', iconName: 'x', title: t('移除'), onclick: () => {
              const ref = typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
              spec.knowledgeLibrary = (spec.knowledgeLibrary ?? []).filter(item => {
                const current = typeof item === 'string' ? { spaceId: item, pathPrefix: '' } : item
                return current.spaceId !== ref.spaceId || (current.pathPrefix ?? '') !== (ref.pathPrefix ?? '')
              })
              if (spec.knowledgeLibrary.length === 0) delete spec.knowledgeLibrary
              redraw()
            } }) },
          ], spec.knowledgeLibrary ?? []),
          (spec.knowledgeLibrary ?? []).length === 0 && h('p', { class: 'muted' }, t('暂无场景包关联知识库')),
        ],
      }),
      // 2. skills
      panel({
        title: 'Skill',
        description: t('随场景包自动下发至员工电脑，不会覆盖员工同名的个人 Skill'),
        actions: writable ? [
          button(t('从 Skill 库选择'), { kind: 'small', iconName: 'book', onclick: (event) => {
            const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
            void busy(btn, () => pickSkillFromLibrary(spec, libraryRef, redraw))
          } }),
          button(t('新建内嵌 Skill'), { kind: 'small ghost', iconName: 'plus', onclick: () => {
            spec.skills ??= []
            let name = 'new-skill'
            for (let n = 2; spec.skills.some(skill => skill.name === name); n += 1) name = 'new-skill-' + String(n)
            spec.skills.push({ name, files: { 'SKILL.md': tf('---\nname: {name}\ndescription: 一句话说明什么时候用它\n---\n\n', { name }) } })
            redraw()
          } }),
        ] : [],
        body: [
          (spec.skillLibrary ?? []).length > 0 && table([
            { label: 'Skill', cell: id => h('div', {},
              h('a', { class: 'cell-title', href: '#/skills/' + encodeURIComponent(id) }, skillById.get(id)?.title ?? id),
              h('div', { class: 'cell-sub mono' }, id)) },
            { label: t('来源'), cell: id => {
              const libSkill = skillById.get(id)
              return badge(libSkill ? t('Skill 库 · v{n}').replace('{n}', String(libSkill.version)) : t('库中已删除'), libSkill ? 'plain' : 'warn')
            } },
            { label: '', className: 'right', cell: id => writable && button('', { kind: 'ghost icon-only small', iconName: 'x', title: tf('移除 {name}', { name: id }), onclick: () => {
              if (!spec.skillLibrary) return
              spec.skillLibrary = spec.skillLibrary.filter(item => item !== id)
              if (spec.skillLibrary.length === 0) delete spec.skillLibrary
              redraw()
            } }) },
          ], spec.skillLibrary ?? []),
          ...(spec.skills ?? []).map(skill => {
            const skillFiles = skill.files ?? {}
            return h('div', { class: 'subsection' },
              h('div', { class: 'subsection-head' }, icon('book'),
                h('input', { value: skill.name, disabled: !writable, 'aria-label': t('Skill 名称'), class: 'mono', oninput: (event: Event) => { skill.name = (event.target as HTMLInputElement).value; changed() } }),
                Object.keys(skillFiles).length > 1 && h('span', { class: 'faint' }, tf('另含 {n} 个附带文件，可在「版本与运维 → JSON」中编辑', { n: Object.keys(skillFiles).length - 1 })),
                writable && button(t('转入 Skill 库'), { kind: 'small ghost', onclick: (event) => {
                  const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
                  void busy(btn, () => promoteInlineSkill(skill, spec, libraryRef, redraw))
                } }),
                writable && button(t('移除'), { kind: 'small ghost', onclick: () => {
                  spec.skills = (spec.skills ?? []).filter(item => item !== skill)
                  if (spec.skills.length === 0) delete spec.skills
                  redraw()
                } })),
              h('textarea', { class: 'skill', disabled: !writable, 'aria-label': tf('{name} 的 SKILL.md', { name: skill.name }), value: skillFiles['SKILL.md'] ?? '', oninput: (event: Event) => {
                skill.files ??= {}
                skill.files['SKILL.md'] = (event.target as HTMLTextAreaElement).value
                changed()
              } }))
          }),
          (spec.skillLibrary ?? []).length === 0 && (spec.skills ?? []).length === 0 && h('p', { class: 'muted' }, t('暂无场景包专属 Skill')),
          globalSkills.length > 0 && h('details', {
            class: 'schedule-advanced',
            ...(globalSkillsOpen ? { open: '' } : {}),
            ontoggle: (ev: Event) => { globalSkillsOpen = (ev.currentTarget as HTMLDetailsElement).open },
          },
            h('summary', { class: 'schedule-advanced-summary' }, tf('另有 {n} 个 Skill 已设为全员下发（查看）', { n: globalSkills.length })),
            h('div', { class: 'schedule-advanced-body' },
              h('p', { class: 'muted' },
                ...globalSkills.flatMap((item, index) => [index > 0 && '、', h('a', { href: '#/skills/' + encodeURIComponent(item.id) }, item.title)]),
                ' · ',
                h('a', { href: '#/skills' }, t('前往 Skill 库调整'))))),
        ],
      }),
      // 3. mcp
      panel({
        title: 'MCP',
        description: t('随场景包自动同步到员工客户端；若与 MCP 库同名，以场景包配置为准'),
        actions: writable ? [
          button(t('从 MCP 库选择'), { kind: 'small', iconName: 'plug', onclick: (event) => {
            const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
            void busy(btn, () => pickMcpFromLibrary(spec, mcpLibraryRef, redraw))
          } }),
          button(t('粘贴 JSON'), { kind: 'small ghost', iconName: 'copy', onclick: () => { void pasteMcpToProfile(spec, redraw) } }),
        ] : [],
        body: [
          table([
            { label: 'MCP', cell: row => h('span', { class: 'mono cell-title' }, row.name) },
            { label: t('协议'), cell: row => badge(row.library ? t('MCP 库') : row.server.transport === 'streamable-http' ? 'Streamable HTTP' : 'Stdio', 'plain') },
            { label: t('服务地址 / 命令'), className: 'wrap', cell: row => row.library
              ? h('a', { href: '#/mcps' }, t('同步自 MCP 库'))
              : h('span', { class: 'mono' }, row.server.transport === 'streamable-http' ? (row.server.url ?? '') : [row.server.command ?? '', ...(row.server.args ?? [])].join(' ')) },
            { label: '', className: 'right', cell: row => writable && button('', { kind: 'ghost icon-only small', iconName: 'x', title: tf('移除 {name}', { name: row.name }), onclick: () => {
              if (row.library) {
                spec.mcpLibrary = (spec.mcpLibrary ?? []).filter(id => id !== row.name)
                if (spec.mcpLibrary.length === 0) delete spec.mcpLibrary
              } else {
                spec.mcp = (spec.mcp ?? []).filter(item => item !== row.server)
                if (spec.mcp.length === 0) delete spec.mcp
              }
              redraw()
            } }) },
          ], mcpRows, { emptyState: h('p', { class: 'muted' }, t('暂无场景包专属 MCP')) }),
          globalMcps.length > 0 && h('details', {
            class: 'schedule-advanced',
            ...(globalMcpsOpen ? { open: '' } : {}),
            ontoggle: (ev: Event) => { globalMcpsOpen = (ev.currentTarget as HTMLDetailsElement).open },
          },
            h('summary', { class: 'schedule-advanced-summary' }, tf('另有 {n} 个 MCP 已设为全员下发（查看）', { n: globalMcps.length })),
            h('div', { class: 'schedule-advanced-body' },
              h('p', { class: 'muted' },
                ...globalMcps.flatMap((item, index) => [index > 0 && '、', item.title || item.id]),
                ' · ',
                h('a', { href: '#/mcps' }, t('前往 MCP 库调整'))))),
        ].filter(Boolean),
      }),
      // 4. plugins (low-frequency registry/blocked/index controls tucked into collapsible section)
      panel({
        title: t('插件'),
        description: t('按场景包分发插件并设置版本策略；未覆盖源设置时自动继承插件市场组织配置'),
        actions: writable ? [
          button(t('从插件市场选择'), { kind: 'small', iconName: 'store', onclick: () => { void pickFromMarket(spec, redraw, defaultPolicy) } }),
        ] : [],
        body: [
          unhostedWarnings.length > 0 && callout('warn', tf('当前配置了私有 npm 源且禁止回退公网；请确认私服已镜像以下非托管插件：{names}，否则客户端将报 404。建议在「插件市场」上传 .tgz 由服务端内置源托管。', { names: unhostedWarnings.join('、') })),
          table([
            { label: t('插件'), cell: plugin => h('span', { class: 'mono' }, plugin.name) },
            { label: t('版本'), cell: plugin => h('span', { class: 'mono' }, formatPluginSpecVersion(plugin)) },
            { label: t('分发策略'), cell: plugin => pluginPolicySelect(plugin.policy, (nextPolicy) => {
              if (nextPolicy === 'exact') delete plugin.policy
              else plugin.policy = nextPolicy
              redraw()
            }, writable, t('分发策略'), 'small') },
            { label: '', className: 'right', cell: plugin => writable && button('', { kind: 'ghost icon-only small', iconName: 'x', title: tf('移除 {name}', { name: plugin.name }), onclick: () => {
              if (!spec.plugins?.required) return
              spec.plugins.required = spec.plugins.required.filter(item => item !== plugin)
              if (spec.plugins.required.length === 0) delete spec.plugins.required
              if (Object.keys(spec.plugins).length === 0) delete spec.plugins
              redraw()
            } }) },
          ], spec.plugins?.required ?? [], { emptyState: h('p', { class: 'muted' }, t('暂未配置场景包插件')) }),
          h('details', {
            class: 'schedule-advanced',
            ...(pluginAdvancedOpen ? { open: '' } : {}),
            ontoggle: (ev: Event) => {
              pluginAdvancedOpen = (ev.currentTarget as HTMLDetailsElement).open
            },
          },
          h('summary', { class: 'schedule-advanced-summary' }, pluginAdvSummary),
          h('div', { class: 'schedule-advanced-body' },
            writable && field(t('手动指定插件包与默认策略'), h('div', { class: 'schedule-field-stack' },
              pluginPolicySelect(defaultPolicy, (next) => { defaultPolicy = next }, writable, t('新添加插件的默认策略')),
              addRow(t('例如：dsh-im@1.2.3'), (value) => {
                const at = value.lastIndexOf('@')
                const pkgName = value.slice(0, at)
                spec.plugins ??= {}
                const entry: RequiredPlugin = { name: pkgName, spec: value, ...(defaultPolicy !== 'exact' ? { policy: defaultPolicy } : {}) }
                spec.plugins.required = [...(spec.plugins.required ?? []).filter(item => item.name !== pkgName), entry]
                redraw()
              }, writable, value => (/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(-[\w.-]+)?$/i.test(value) ? undefined : t('请按「插件名@完整版本号」格式填写，例如 dsh-im@1.2.3（Git 仓库请在 JSON 中配置）'))))),
            h('div', { class: 'section-title' }, t('插件索引')),
            h('p', { class: 'section-desc' }, t('添加到员工「发现」页的额外插件索引；公司插件市场会自动置顶，无需重复填写')),
            chips(spec.plugins?.indexes ?? [], (url) => {
              if (!spec.plugins?.indexes) return
              spec.plugins.indexes = spec.plugins.indexes.filter(item => item !== url)
              if (spec.plugins.indexes.length === 0) delete spec.plugins.indexes
              if (Object.keys(spec.plugins).length === 0) delete spec.plugins
              redraw()
            }, writable),
            addRow('https://example.com/index.json', (url) => { spec.plugins ??= {}; spec.plugins.indexes = [...new Set([...(spec.plugins.indexes ?? []), url])]; redraw() }, writable,
              value => (/^https?:\/\/[^\s#]+$/.test(value) ? undefined : t('请填写以 http:// 或 https:// 开头的完整地址'))),
            h('div', { class: 'section-title' }, t('禁止的插件')),
            h('p', { class: 'section-desc' }, t('已安装的将自动卸载，且禁止员工再次安装')),
            chips(spec.plugins?.blocked ?? [], (name) => {
              if (!spec.plugins?.blocked) return
              spec.plugins.blocked = spec.plugins.blocked.filter(item => item !== name)
              if (spec.plugins.blocked.length === 0) delete spec.plugins.blocked
              if (Object.keys(spec.plugins).length === 0) delete spec.plugins
              redraw()
            }, writable),
            addRow(t('插件名'), (name) => { spec.plugins ??= {}; spec.plugins.blocked = [...new Set([...(spec.plugins.blocked ?? []), name])]; redraw() }, writable),
            h('div', { class: 'section-title' }, t('npm 源')),
            h('p', { class: 'section-desc' }, t('留空则继承「插件市场 → 镜像与源设置」中的组织默认源')),
            h('input', { value: spec.plugins?.registry ?? '', disabled: !writable, placeholder: 'https://npm.example.com/', oninput: (event: Event) => {
              const target = event.target as HTMLInputElement
              spec.plugins ??= {}
              if (target.value === '') delete spec.plugins.registry; else spec.plugins.registry = target.value
              if (Object.keys(spec.plugins).length === 0) delete spec.plugins
              changed()
            } }),
            h('div', { class: 'section-title' }, t('备用镜像源')),
            h('p', { class: 'section-desc' }, t('主 npm 源不可用时按顺序尝试；如需继承组织设置请保持未覆盖')),
            h('label', { class: 'check' + (Array.isArray(spec.plugins?.fallbackRegistries) ? ' on' : '') },
              h('input', {
                type: 'checkbox',
                checked: Array.isArray(spec.plugins?.fallbackRegistries),
                disabled: !writable,
                onchange: (event: Event) => {
                  const target = event.target as HTMLInputElement
                  spec.plugins ??= {}
                  if (target.checked) spec.plugins.fallbackRegistries ??= []
                  else delete spec.plugins.fallbackRegistries
                  if (Object.keys(spec.plugins).length === 0) delete spec.plugins
                  redraw()
                },
              }),
              t('覆盖组织默认备用镜像（留空列表将严格禁止回退）')),
            Array.isArray(spec.plugins?.fallbackRegistries)
              ? [
                  chips(spec.plugins.fallbackRegistries, (url) => {
                    if (!spec.plugins?.fallbackRegistries) return
                    spec.plugins.fallbackRegistries = spec.plugins.fallbackRegistries.filter(item => item !== url)
                    redraw()
                  }, writable),
                  addRow('https://registry.npmmirror.com/', (url) => {
                    spec.plugins ??= {}
                    spec.plugins.fallbackRegistries = [...new Set([...(spec.plugins.fallbackRegistries ?? []), url])]
                    redraw()
                  }, writable, value => (/^https?:\/\/[^\s#]+$/.test(value) ? undefined : t('请填写以 http:// 或 https:// 开头的完整地址'))),
                ]
              : h('p', { class: 'faint' }, t('当前继承「插件市场 → 镜像与源设置」中的组织默认备用源')))),
        ],
      }),
    ]
  }
  host.replaceChildren(...sections())
  return host
}

export function buildKnowledgeSelectionMap(entries: readonly KnowledgeLibraryEntry[] | null | undefined): Map<string, KnowledgeSelectionRef> {
  const chosen = new Map<string, KnowledgeSelectionRef>()
  for (const entry of entries ?? []) {
    const ref: KnowledgeSelectionRef = typeof entry === 'string'
      ? { spaceId: entry, pathPrefix: '' }
      : { spaceId: entry.spaceId, pathPrefix: entry.pathPrefix ?? '' }
    const key = ref.spaceId + '\0' + ref.pathPrefix.toLowerCase()
    chosen.set(key, ref)
  }
  return chosen
}

export function serializeKnowledgeSelectionMap(chosenMap: Map<string, KnowledgeSelectionRef>): KnowledgeLibraryEntry[] {
  return [...chosenMap.values()].map(({ spaceId, pathPrefix }) => (pathPrefix === '' ? spaceId : { spaceId, pathPrefix }))
}

export async function pickKnowledgeFromLibrary(
  spec: ProfileSpec,
  kbLibraryRef: { items: KnowledgeSpaceSummary[] },
  redraw: () => void,
): Promise<void> {
  const allList = await api<KnowledgeSpaceSummary[]>('GET', '/admin/api/kb/spaces?includeArchived=0&includeFolders=1')
  const list = allList.filter(item => item.spaceType !== 'project')
  const projectSpaces = allList.filter(item => item.spaceType === 'project')
  kbLibraryRef.items = allList
  const foldersBySpace = new Map<string, string[]>()
  const missingFolders: KnowledgeSpaceSummary[] = []
  for (const space of list) {
    if (Array.isArray(space.folders)) {
      foldersBySpace.set(space.id, ['', ...space.folders])
    } else {
      missingFolders.push(space)
    }
  }
  for (let i = 0; i < missingFolders.length; i += 4) {
    const batch = missingFolders.slice(i, i + 4)
    await Promise.all(batch.map(async (space) => {
      const docs = await api<KnowledgeDocumentSummary[]>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/documents').catch(() => [] as KnowledgeDocumentSummary[])
      const folders = new Set<string>([''])
      for (const doc of docs) {
        const parts = doc.relPath.split('/')
        for (let j = 1; j < parts.length; j += 1) folders.add(parts.slice(0, j).join('/'))
      }
      foldersBySpace.set(space.id, [...folders])
    }))
  }
  const chosen = buildKnowledgeSelectionMap(spec.knowledgeLibrary)
  const initialKeys = new Set<string>(chosen.keys())
  let query = ''
  const picked = await openDialog<boolean>({
    title: t('从知识库选择'),
    wide: true,
    isDirty: () => !sameMembers(new Set(chosen.keys()), initialKeys),
    build: (close) => {
      const listHost = h('div', { class: 'preset-picker-list' })
      const matchesQuery = (item: KnowledgeSpaceSummary, q: string) => q === ''
        || item.name.toLowerCase().includes(q)
        || item.slug.toLowerCase().includes(q)
        || (item.description ?? '').toLowerCase().includes(q)
      const drawList = () => {
        const q = query.trim().toLowerCase()
        const matched = list.filter(item => matchesQuery(item, q))
        const matchedProjects = projectSpaces.filter(item => matchesQuery(item, q))
        if (matched.length === 0 && matchedProjects.length === 0) {
          listHost.replaceChildren(h('p', { class: 'muted' }, t('没有匹配的知识库')))
          return
        }
        const options = matched.flatMap(item => {
          const folders = new Set<string>(foldersBySpace.get(item.id) ?? [''])
          folders.add('')
          return [...folders].sort().map(pathPrefix => ({ item, pathPrefix }))
        })
        const deptCards = options.map(({ item, pathPrefix }) => {
          const key = item.id + '\0' + pathPrefix.toLowerCase()
          return h('label', { class: 'check' + (chosen.has(key) ? ' on' : '') },
            h('input', { type: 'checkbox', checked: chosen.has(key), onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              if (target.checked) chosen.set(key, { spaceId: item.id, pathPrefix })
              else chosen.delete(key)
              target.closest('.check')?.classList.toggle('on', target.checked)
            } }),
            h('div', {},
              h('div', { class: 'check-title title-line' }, item.name, pathPrefix ? h('span', { class: 'mono' }, ' / ' + pathPrefix) : '', badge(item.syncPolicy === 'auto' ? t('自动同步') : t('员工自选'), 'plain')),
              item.description && h('div', { class: 'check-desc' }, item.description),
              h('div', { class: 'cell-sub mono' }, item.slug + ' / ' + tf('{n} 个文件', { n: item.fileCount }))))
        })
        const projectCards = matchedProjects.map(item =>
          h('div', { class: 'check disabled', 'aria-disabled': 'true' },
            h('input', { type: 'checkbox', disabled: true, checked: false, 'aria-label': item.name }),
            h('div', {},
              h('div', { class: 'check-title title-line' }, item.name, badge(t('项目知识库'), 'accent plain'), badge(t('不可绑定'), 'plain')),
              h('div', { class: 'check-desc' }, t('项目知识库仅通过成员池授权，不支持绑定到场景包')),
              h('div', { class: 'cell-sub mono' }, item.slug + ' / ' + tf('{n} 个文件', { n: item.fileCount })))))
        listHost.replaceChildren(h('div', { class: 'checks' }, [...deptCards, ...projectCards]))
      }
      drawList()
      return {
        body: allList.length === 0
          ? empty({ iconName: 'folder', title: t('暂无知识库'), text: t('请先创建知识库，再在此按场景包关联下发'), action: h('a', { class: 'btn', href: '#/knowledge', onclick: () => { close() } }, t('前往知识库')) })
          : [
            list.length === 0 && projectSpaces.length > 0
              ? callout('info', t('当前仅有项目知识库，项目知识库仅通过成员池授权，不支持绑定到场景包；如需按场景包自动分发，请先创建部门知识库'))
              : h('p', { class: 'muted' }, t('勾选的知识库将按引用随此场景包自动同步给命中成员（仅支持部门知识库，项目知识库已灰显且不可绑定）')),
            h('div', { class: 'preset-picker-bar' }, searchBox(t('搜索知识库（名称、标识、简介）'), (value) => { query = value; drawList() })),
            listHost,
          ],
        actions: allList.length === 0
          ? []
          : [
              button(t('取消'), { onclick: () => { close() } }),
              button(t('确定'), { kind: 'primary', disabled: list.length === 0 && chosen.size === 0, onclick: () => { close(true) } }),
            ],
      }
    },
  })
  if (!picked) return
  const refs = serializeKnowledgeSelectionMap(chosen)
  if (refs.length > 0) spec.knowledgeLibrary = refs
  else delete spec.knowledgeLibrary
  redraw()
}

export async function pickSkillFromLibrary(
  spec: ProfileSpec,
  libraryRef: { items: LibrarySkillSummary[] },
  redraw: () => void,
): Promise<void> {
  const list = await api<LibrarySkillSummary[]>('GET', '/admin/api/skills')
  libraryRef.items = list
  const inline = new Set<string>((spec.skills ?? []).map(item => item.name))
  const chosen = new Set<string>(spec.skillLibrary ?? [])
  const initial = new Set<string>(chosen)
  const distLabels: Record<string, string> = { profile: t('按场景包下发'), everyone: t('全员下发'), optional: t('员工自选') }
  let query = ''
  const picked = await openDialog<boolean>({
    title: t('从 Skill 库选择'),
    wide: true,
    isDirty: () => !sameMembers(chosen, initial),
    build: (close) => {
      const listHost = h('div', { class: 'preset-picker-list' })
      const drawList = () => {
        const q = query.trim().toLowerCase()
        const matched = list.filter(item => q === ''
          || item.id.toLowerCase().includes(q)
          || item.title.toLowerCase().includes(q)
          || (item.description ?? '').toLowerCase().includes(q))
        if (matched.length === 0) {
          listHost.replaceChildren(h('p', { class: 'muted' }, t('没有匹配的 Skill')))
          return
        }
        listHost.replaceChildren(h('div', { class: 'checks' }, matched.map(item => h('label', { class: 'check' + (chosen.has(item.id) || inline.has(item.id) ? ' on' : '') },
          h('input', { type: 'checkbox', checked: chosen.has(item.id) || inline.has(item.id), disabled: inline.has(item.id), onchange: (event: Event) => {
            const target = event.target as HTMLInputElement
            if (target.checked) chosen.add(item.id); else chosen.delete(item.id)
            target.closest('.check')?.classList.toggle('on', target.checked)
          } }),
          h('div', {},
            h('div', { class: 'check-title title-line' }, item.title, badge(distLabels[item.distribution] ?? item.distribution, 'plain')),
            item.description && h('div', { class: 'check-desc' }, item.description),
            h('div', { class: 'cell-sub mono' }, item.id + ' / ' + tf('{n} 个文件', { n: item.files.length })))))))
      }
      drawList()
      return {
        body: list.length === 0
          ? empty({ iconName: 'book', title: t('Skill 库为空'), text: t('请先在 Skill 库中新建或导入 Skill，再在此按场景包下发'), action: h('a', { class: 'btn', href: '#/skills', onclick: () => { close() } }, t('前往 Skill 库')) })
          : [
            h('p', { class: 'muted' }, t('勾选的 Skill 将按引用随此场景包下发，在 Skill 库更新后自动同步')),
            h('div', { class: 'preset-picker-bar' }, searchBox(t('搜索 Skill 库（名称、ID、简介）'), (value) => { query = value; drawList() })),
            listHost,
          ],
        actions: list.length === 0 ? [] : [button(t('取消'), { onclick: () => { close() } }), button(t('确定'), { kind: 'primary', onclick: () => { close(true) } })],
      }
    },
  })
  if (!picked) return
  if (chosen.size > 0) spec.skillLibrary = [...chosen]
  else delete spec.skillLibrary
  redraw()
}

export async function pickMcpFromLibrary(
  spec: ProfileSpec,
  mcpLibraryRef: { items: LibraryMcpSummary[] },
  redraw: () => void,
): Promise<void> {
  const list = await api<LibraryMcpSummary[]>('GET', '/admin/api/mcps')
  mcpLibraryRef.items = list
  const inline = new Set<string>((spec.mcp ?? []).map(item => item.name))
  const chosen = new Set<string>(spec.mcpLibrary ?? [])
  const initial = new Set<string>(chosen)
  const distLabels: Record<string, string> = { profile: t('按场景包下发'), everyone: t('全员下发'), optional: t('员工自选') }
  const picked = await openDialog<boolean>({
    title: t('从 MCP 库选择'),
    wide: true,
    isDirty: () => !sameMembers(chosen, initial),
    build: (close) => ({
      body: list.length === 0
        ? empty({ iconName: 'plug', title: t('MCP 库为空'), text: t('请先在 MCP 库中添加服务，或直接粘贴 mcpServers JSON'), action: h('a', { class: 'btn', href: '#/mcps', onclick: () => { close() } }, t('前往 MCP 库')) })
        : [
          h('p', { class: 'muted' }, t('勾选的 MCP 服务将随此场景包自动同步到对应成员的客户端')),
          h('div', { class: 'checks' }, list.map(item => h('label', { class: 'check' + (chosen.has(item.id) || inline.has(item.id) ? ' on' : '') },
            h('input', { type: 'checkbox', checked: chosen.has(item.id) || inline.has(item.id), disabled: inline.has(item.id), onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              if (target.checked) chosen.add(item.id); else chosen.delete(item.id)
              target.closest('.check')?.classList.toggle('on', target.checked)
            } }),
            h('div', {},
              h('div', { class: 'check-title title-line' },
                item.title,
                badge(distLabels[item.distribution] ?? item.distribution, 'plain'),
                item.config.enabled === false && badge(t('已停用'), 'warn')),
              h('div', { class: 'check-desc mono' }, item.id + ' / ' + item.config.transport))))),
        ],
      actions: list.length === 0 ? [] : [button(t('取消'), { onclick: () => { close() } }), button(t('确定'), { kind: 'primary', onclick: () => { close(true) } })],
    }),
  })
  if (!picked) return
  if (chosen.size > 0) spec.mcpLibrary = [...chosen]
  else delete spec.mcpLibrary
  redraw()
}

export function pasteMcpToProfile(spec: ProfileSpec, redraw: () => void): Promise<boolean | undefined> {
  const input = h('textarea', { class: 'paste-area', rows: 6, placeholder: '{\n  "mcpServers": {\n    "context7": { "url": "https://mcp.context7.com/mcp" }\n  }\n}' })
  const error = h('div', { class: 'error' })
  return openDialog<boolean>({
    title: t('粘贴 MCP JSON 到场景包'),
    wide: true,
    isDirty: () => input.value.trim() !== '',
    build: (close) => {
      const apply = button(t('添加到场景包'), { kind: 'primary', onclick: () => {
        const result = parseMcpJsonDetailed(input.value)
        if (!result.ok) {
          error.textContent = mcpJsonErrorText(result)
          return
        }
        const byName = new Map<string, ManagedMcpServer>((spec.mcp ?? []).map(item => [item.name, item]))
        for (const entry of result.entries) byName.set(entry.name, entry.config)
        spec.mcp = [...byName.values()]
        close(true)
        redraw()
        toast(result.unsupported.length > 0
          ? tf('已添加 {n} 个 MCP 服务，并跳过不支持的传输方式，保存场景包后生效', { n: result.entries.length })
          : tf('已添加 {n} 个 MCP 服务，保存场景包后生效', { n: result.entries.length }))
      } })
      return { body: [field(t('MCP 配置 JSON'), input, t('兼容标准 mcpServers 格式'), error)], actions: [button(t('取消'), { onclick: () => { close() } }), apply] }
    },
  })
}

export function installSpec(plugin: Pick<ApprovedMarketPlugin, 'name' | 'version'>): string {
  const source = plugin.version.source
  if (source.type === 'npm' || source.type === 'hosted') return plugin.name + '@' + plugin.version.version
  const repository = source.url.replace(/\/+$/, '').replace(/\.git$/i, '')
  return 'git+' + repository + '.git#' + source.commit + (source.path ? '&path:/' + source.path : '')
}

export function mergeMarketPluginSelection(
  existingRequired: readonly RequiredPlugin[] | undefined,
  approved: readonly ApprovedMarketPlugin[],
  chosen: Set<string>,
  selectedPolicy: PluginInstallPolicy = 'exact',
): RequiredPlugin[] {
  const fromMarket = new Set<string>(approved.map(plugin => plugin.name))
  const existingByName = new Map<string, RequiredPlugin>((existingRequired ?? []).map(plugin => [plugin.name, plugin]))
  // Required plugins that are not in the market stay as they are.
  const kept = (existingRequired ?? []).filter(plugin => !fromMarket.has(plugin.name) || chosen.has(plugin.name))
  const byName = new Map<string, RequiredPlugin>(kept.map(plugin => [plugin.name, plugin]))
  for (const plugin of approved) {
    if (!chosen.has(plugin.name)) continue
    const existing = existingByName.get(plugin.name)
    const nextPolicy = existing !== undefined
      ? existing.policy
      : (selectedPolicy === 'exact' ? undefined : selectedPolicy)
    byName.set(plugin.name, {
      name: plugin.name,
      spec: installSpec(plugin),
      ...(nextPolicy !== undefined ? { policy: nextPolicy } : {}),
    })
  }
  return [...byName.values()]
}

export async function pickFromMarket(
  spec: ProfileSpec,
  redraw: () => void,
  defaultPolicy: PluginInstallPolicy = 'exact',
): Promise<void> {
  const market = await api<MarketData>('GET', '/admin/api/market')
  const approved: ApprovedMarketPlugin[] = (market.plugins ?? []).filter(
    (plugin): plugin is ApprovedMarketPlugin => plugin.status === 'approved' && Boolean(plugin.version),
  )
  const existingByName = new Map<string, RequiredPlugin>((spec.plugins?.required ?? []).map(plugin => [plugin.name, plugin]))
  const chosen = new Set<string>(existingByName.keys())
  const initial = new Set<string>(chosen)
  let selectedPolicy: PluginInstallPolicy = defaultPolicy
  const picked = await openDialog<boolean>({
    title: t('从插件市场选择插件'),
    wide: true,
    isDirty: () => !sameMembers(chosen, initial),
    build: (close) => ({
      body: approved.length === 0
        ? empty({ iconName: 'store', title: t('插件市场暂无上架插件'), text: t('请先在插件市场审核并上架插件'), action: h('a', { class: 'btn', href: '#/market', onclick: () => { close() } }, t('前往插件市场')) })
        : [
          h('p', { class: 'muted' }, t('新勾选的插件将按下方所选分发策略下发给对应成员；已有条目保留原策略，可在表格中单独调整')),
          field(t('新添加插件的默认策略'), pluginPolicySelect(selectedPolicy, (next) => { selectedPolicy = next }, true, t('新添加插件的默认策略'))),
          h('div', { class: 'checks' }, approved.map(plugin => h('label', { class: 'check' + (chosen.has(plugin.name) ? ' on' : '') },
            h('input', { type: 'checkbox', checked: chosen.has(plugin.name), onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              if (target.checked) chosen.add(plugin.name); else chosen.delete(plugin.name)
              target.closest('.check')?.classList.toggle('on', target.checked)
            } }),
            h('div', {}, h('div', { class: 'check-title' }, loc(plugin.title) || plugin.name), h('div', { class: 'check-desc mono' }, plugin.name + ' ' + plugin.version.version))))),
        ],
      actions: approved.length === 0 ? [] : [button(t('取消'), { onclick: () => { close() } }), button(t('确定应用'), { kind: 'primary', onclick: () => { close(true) } })],
    }),
  })
  if (!picked) return
  spec.plugins ??= {}
  spec.plugins.required = mergeMarketPluginSelection(spec.plugins.required, approved, chosen, selectedPolicy)
  if (spec.plugins.required.length === 0) delete spec.plugins.required
  if (Object.keys(spec.plugins).length === 0) delete spec.plugins
  redraw()
}
