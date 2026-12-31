// Scene-pack templates: one-click starter profiles for common mainland-China departments, roles, and IM platforms.
import { lang, t, tf } from './i18n.ts'
import { api } from './api.ts'
import { companyModelRoute, toolLabel } from './page-profiles.ts'
import type { CompanyModelRouteResult } from './page-profiles.ts'
import { isShellRestrictedSpec } from './profiles/policy-model.ts'
import { CAPABILITY_DOMAINS } from './profiles/resolver.ts'
import { orgTreePicker, targetKey } from './org-tree.ts'
import {
  SCENE_CATEGORIES, SCENE_PACKS, SCENE_POLICIES, buildPackSpec, defaultTargets, pickDefaultModel, shouldAutoSelectPack,
} from './scene-packs.ts'
import type { ScenePackTemplate } from './scene-packs.ts'
import { badge, busy, button, callout, empty, h, icon, openDialog, orgDisplayName, pageHead, panel, pill, safeHttpUrl, searchBox, toast } from './ui.ts'
import type { Child } from './ui.ts'
import type {
  CatalogModelRecord,
  ConsoleContext,
  ConsoleUserRecord,
  DepartmentRecord,
  ModelCatalogData,
  ProfileRecord,
  TargetRef,
} from './types.ts'

export interface PresetSkillItem {
  id: string
  title: string
  titleEn?: string | null
  description?: string | null
  descriptionEn?: string | null
  source?: string | null
  license?: string | null
  status?: string
  fileCount?: number
  upstream?: {
    url?: string | null
  } | null
  [key: string]: unknown
}

export interface ScenePackCrumb {
  label: string
  href?: string
}

export interface ScenePacksPageContext extends Omit<ConsoleContext, 'signal' | 'query'> {
  signal?: AbortSignal
  query?: URLSearchParams | string
  render: (crumbs: readonly ScenePackCrumb[], content: Child) => void
}

interface ScenePackProfileRecord extends ProfileRecord {
  archived?: boolean
}

interface OfficeSkillSummary {
  id: string
  status: string
}

interface OfficeSkillsResponse {
  skills?: OfficeSkillSummary[]
}

interface PresetCatalogResponse {
  skills?: PresetSkillItem[]
}

interface PresetSkillDetailResponse {
  files?: Record<string, string>
  fileNames?: string[]
}

interface IdentityResponse {
  directory?: {
    source?: string | null
  } | null
  configured?: {
    directory?: {
      kind?: string | null
    } | null
  } | null
}

interface SeedPresetSkillsResponse {
  created?: string[]
}

interface PreviewDrawerOptions {
  presetById?: ReadonlyMap<string, PresetSkillItem>
  modelRoute?: CompanyModelRouteResult
  catalogModels?: readonly CatalogModelRecord[]
  useModels?: boolean
}

interface CategoryToggleEntry {
  button: HTMLButtonElement
  selectable: ScenePackTemplate[]
}

interface InitOptions {
  seedOffice: boolean
  models: boolean
}

function policyBadge(pack: ScenePackTemplate): HTMLSpanElement {
  const policy = SCENE_POLICIES[pack.policy]
  const restricted = pack.policy === 'text-office' || pack.policy === 'readonly-qa'
  return badge(t(policy.label), restricted ? 'warn plain' : 'plain')
}

export function presetTitle(item: Pick<PresetSkillItem, 'title' | 'titleEn'> | null | undefined): string {
  if (!item) return ''
  return lang === 'en' ? (item.titleEn || item.title) : item.title
}

export function presetDescription(item: Pick<PresetSkillItem, 'description' | 'descriptionEn'> | null | undefined): string {
  if (!item) return ''
  return lang === 'en' ? (item.descriptionEn || item.description || '') : (item.description || '')
}

export function presetSourceLabel(item: Pick<PresetSkillItem, 'source' | 'license'> | null | undefined): string {
  if (!item) return ''
  const license = item.license ?? ''
  if (item.source === 'lark-official') return tf('飞书官方 · {license}', { license })
  if (item.source === 'dingtalk-official') return tf('钉钉官方 · {license}', { license })
  if (item.source === 'wecom-official') return tf('企业微信官方 · {license}', { license })
  return tf('skills.sh · {license}', { license })
}

export function presetStatusBadge(item: Pick<PresetSkillItem, 'status'> | null | undefined): HTMLSpanElement | null {
  if (!item) return null
  if (item.status === 'installed') return badge(t('复用 Skill 库'), 'ok')
  if (item.status === 'customized') return badge(t('复用库中自定义版本'), 'warn')
  return badge(t('将自动入库'), 'plain')
}

/** Read-only preview of everything a template would create, with lazy SKILL.md inspection. */
function previewDrawer(
  pack: ScenePackTemplate,
  { presetById = new Map<string, PresetSkillItem>(), modelRoute, catalogModels = [], useModels = false }: PreviewDrawerOptions = {},
): Promise<unknown> {
  const policy = SCENE_POLICIES[pack.policy]
  const capLabelById = new Map(CAPABILITY_DOMAINS.map(cap => [cap.id, cap.label]))
  const deniedCaps = policy.denyCapabilities.map(id => capLabelById.get(id) ?? id)
  const deniedTools = [...new Set(policy.deny.map(toolLabel))]
  const denied = [...new Set([...deniedCaps, ...deniedTools])]
  const routeIds = modelRoute ? new Set(modelRoute.route.models.map(model => model.id)) : null
  const defaultModel = useModels && modelRoute && routeIds
    ? pickDefaultModel(pack, catalogModels.filter(model => routeIds.has(model.id)))
    : undefined

  const skillBoxes = pack.skillIds.map((id) => {
    const meta = presetById.get(id)
    const upstreamUrl = safeHttpUrl(meta?.upstream?.url)
    const pre = h('pre', { class: 'code notice-text' }, t('展开后加载 SKILL.md 内容…'))
    const filesMeta = h('div', { class: 'muted' }, meta ? tf('共 {n} 个文件', { n: meta.fileCount ?? 0 }) : '')
    const details = h('details', { class: 'details-box' },
      h('summary', {},
        meta ? presetTitle(meta) : id,
        ' ',
        h('span', { class: 'mono' }, id),
        meta && ' ',
        meta && badge(presetSourceLabel(meta), 'plain'),
        meta && ' ',
        meta && presetStatusBadge(meta)),
      meta && presetDescription(meta) && h('p', { class: 'muted' }, presetDescription(meta)),
      h('div', { class: 'title-line' },
        filesMeta,
        upstreamUrl && h('a', { href: upstreamUrl, target: '_blank', rel: 'noreferrer' }, t('查看来源 ↗'))),
      pre)
    let loaded = false
    details.addEventListener('toggle', () => {
      if (!details.open || loaded) return
      loaded = true
      pre.textContent = t('正在加载…')
      void api<PresetSkillDetailResponse>('GET', '/admin/api/preset-skills/' + encodeURIComponent(id) + '?preview=1')
        .then((detail) => {
          pre.textContent = detail.files?.['SKILL.md'] ?? ''
          const names = detail.fileNames ?? Object.keys(detail.files ?? {})
          filesMeta.textContent = tf('共 {n} 个文件：{files}', { n: names.length, files: names.slice(0, 6).join('、') + (names.length > 6 ? '…' : '') })
        })
        .catch(() => {
          loaded = false
          pre.textContent = t('加载 Skill 预览失败，请收起后重试')
        })
    })
    return details
  })

  return openDialog({
    title: t(pack.name),
    drawer: true,
    build: (close) => ({
      body: [
        h('p', { class: 'muted' }, t(pack.description)),
        pack.cliNote && callout('info', t(pack.cliNote)),
        useModels && modelRoute && [
          h('div', { class: 'section-title' }, t('默认模型')),
          h('p', { class: 'muted' }, defaultModel
            ? tf('默认模型：{model}（共包含 {n} 个可用模型）', { model: defaultModel.name ?? defaultModel.id, n: modelRoute.route.models.length })
            : tf('共包含 {n} 个可用模型', { n: modelRoute.route.models.length })),
        ],
        h('div', { class: 'section-title' }, t('工具权限')),
        h('div', { class: 'title-line' }, policyBadge(pack), h('span', { class: 'muted' }, t(policy.desc))),
        denied.length > 0 && h('div', { class: 'scene-chips' }, denied.map(label => h('span', { class: 'chip' }, tf('禁用{space}{label}', { space: /^[A-Za-z]/.test(label) ? ' ' : '', label })))),
        h('div', { class: 'section-title' }, t('默认分配')),
        h('p', { class: 'muted' }, pack.target === 'tenant'
          ? t('分配给全员')
          : tf('按部门名称自动匹配：{keywords}', { keywords: pack.keywords.join('、') })),
        h('div', { class: 'section-title' }, tf('关联 Skill（{n}）', { n: pack.skillIds.length })),
        ...skillBoxes,
        h('p', { class: 'faint' }, t('创建时将自动把缺失的预置 Skill 写入「Skill 库」（按场景包下发）并建立引用，不会覆盖库中已有同名 Skill；创建后可在场景包与 Skill 库中随时调整或同步更新。')),
      ],
      actions: [button(t('关闭'), { onclick: () => { close() } })],
    }),
  })
}

function adjustTargetsDialog(
  ctx: ScenePacksPageContext,
  pack: ScenePackTemplate,
  departments: readonly DepartmentRecord[],
  users: readonly ConsoleUserRecord[],
  current: readonly TargetRef[],
): Promise<TargetRef[] | undefined> {
  let selected: TargetRef[] = [...current]
  return openDialog<TargetRef[]>({
    title: tf('分配「{name}」', { name: t(pack.name) }),
    wide: true,
    build: (close) => {
      const picker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: users.filter(user => user.status === 'active'),
        mode: 'multi',
        allowTenant: true,
        allowDepartment: true,
        allowUser: true,
        showSelectedPane: true,
        showInheritance: true,
        selected,
        onChange: (items) => { selected = items },
      })
      return {
        body: [h('p', { class: 'muted' }, t('选择创建后立即生效的对象；不选则创建后暂不分配')), picker.element],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          button(t('确定'), { kind: 'primary', onclick: () => { close(selected.map(({ type, id }) => ({ type, id: type === 'tenant' ? '' : id }))) } }),
        ],
      }
    },
  })
}

export async function render(ctx: ScenePacksPageContext): Promise<void> {
  const isDirect = ctx.me.gateway === 'direct'
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [profiles, departments, users, office, presetCatalog, identity, catalog] = await Promise.all([
    api<ScenePackProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch((): DepartmentRecord[] => []),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch((): ConsoleUserRecord[] => []),
    api<OfficeSkillsResponse | null>('GET', '/admin/api/office-skills', undefined, reqOpts).catch(() => null),
    api<PresetCatalogResponse>('GET', '/admin/api/preset-skills', undefined, reqOpts).catch((): PresetCatalogResponse => ({ skills: [] })),
    api<IdentityResponse | null>('GET', '/admin/api/identity', undefined, reqOpts).catch(() => null),
    isDirect
      ? api<ModelCatalogData>('GET', '/admin/api/catalog', undefined, reqOpts).catch((): ModelCatalogData => ({ upstreams: [], models: [] }))
      : Promise.resolve<ModelCatalogData>({ upstreams: [], models: [] }),
  ])
  const writable = ctx.canWrite()
  const deptById = new Map(departments.map(dep => [dep.id, dep]))
  const userById = new Map(users.map(user => [user.id, user]))
  const presetById = new Map((presetCatalog.skills ?? []).map(item => [item.id, item]))
  const existingNames = new Set(profiles.map(profile => profile.name))
  const exists = (pack: ScenePackTemplate): boolean => existingNames.has(pack.name) || existingNames.has(t(pack.name))
  const hasExistingRestricted = profiles.some(profile => !profile.archived && isShellRestrictedSpec(profile.spec))
  const modelRoute = companyModelRoute(ctx, catalog, profiles)
  const missingOffice = (office?.skills ?? []).filter(item => item.status === 'missing')
  const directorySource = identity?.directory?.source ?? identity?.configured?.directory?.kind ?? null

  const targets = new Map<string, TargetRef[]>(SCENE_PACKS.map(pack => [pack.id, defaultTargets(pack, departments)]))
  const selected = new Set<string>(
    SCENE_PACKS
      .filter(pack => shouldAutoSelectPack(pack, { exists: exists(pack), targets: targets.get(pack.id) ?? [] }))
      .map(pack => pack.id),
  )
  const options: InitOptions = { seedOffice: missingOffice.length > 0, models: modelRoute !== undefined }

  const targetText = (item: TargetRef): string => {
    if (item.type === 'tenant') return t('全员')
    if (item.type === 'department') return deptById.get(item.id)?.name ?? t('已删除的部门')
    return userById.get(item.id)?.name ?? t('已删除的成员')
  }

  const summary = h('span')
  const imConflictHost = h('div')
  const createLabel = h('span', {}, t('创建场景包'))
  const createButton = button(createLabel, { kind: 'primary', iconName: 'plus', onclick: () => { void create() } })
  const updateSummary = (): void => {
    const chosen = SCENE_PACKS.filter(pack => selected.has(pack.id))
    const objects = new Set(chosen.flatMap(pack => (targets.get(pack.id) ?? []).map(targetKey)))
    summary.textContent = chosen.length === 0
      ? t('未选择场景模板')
      : tf('已选 {n} 个场景模板，将分配给 {m} 个对象', { n: chosen.length, m: objects.size })
    createLabel.textContent = chosen.length === 0 ? t('创建场景包') : tf('创建 {n} 个场景包', { n: chosen.length })
    createButton.disabled = !writable || chosen.length === 0
    const hasIm = chosen.some(pack => Boolean(pack.imSource))
    const hasRestricted = hasExistingRestricted || chosen.some(pack => pack.policy === 'text-office' || pack.policy === 'readonly-qa')
    const conflictText = t('已勾选办公 IM 联动包，且当前选择或已有场景包中包含禁用终端命令的策略（如「纯文字办公 / 只读问答」）：多场景包权限取并集，命中受控部门的成员将无法执行 IM CLI 终端命令。如需为这些部门开放 IM 联动，请在创建后调整其部门权限模式。')
    imConflictHost.replaceChildren(hasIm && hasRestricted ? callout('warn', conflictText) : '')
  }

  const redrawCard = new Map<string, () => void>()
  const categoryToggle = new Map<string, CategoryToggleEntry>()
  const updateCategoryToggle = (categoryId: string): void => {
    const entry = categoryToggle.get(categoryId)
    if (!entry) return
    const everyOn = entry.selectable.every(pack => selected.has(pack.id))
    entry.button.textContent = everyOn ? t('取消全选') : t('全选')
  }

  const card = (pack: ScenePackTemplate): HTMLDivElement => {
    const host = h('div')
    const draw = (): void => {
      const done = exists(pack)
      const on = selected.has(pack.id) && !done
      const list = targets.get(pack.id) ?? []
      const imMatch = Boolean(pack.imSource) && directorySource === pack.imSource
      host.replaceChildren(h('div', { class: 'check scene-card' + (on ? ' on' : '') + (done ? ' disabled' : '') },
        h('label', { class: 'scene-card-main' },
          h('input', {
            type: 'checkbox',
            checked: on,
            disabled: done || !writable,
            onchange: (event: Event) => {
              if (!(event.target instanceof HTMLInputElement)) return
              if (event.target.checked) selected.add(pack.id); else selected.delete(pack.id)
              draw()
              updateCategoryToggle(pack.category)
              updateSummary()
            },
          }),
          h('div', {},
            h('div', { class: 'check-title title-line' },
              t(pack.name),
              done ? badge(t('已创建'), 'ok') : policyBadge(pack),
              !done && imMatch && badge(t('已接入通讯录'), 'ok'),
              badge(tf('{n} 个 Skill', { n: pack.skillIds.length }), 'plain')),
            h('div', { class: 'check-desc' }, t(pack.description)))),
        h('div', { class: 'scene-card-foot' },
          h('div', { class: 'scene-card-targets', 'data-tooltip': list.map(targetText).join('、') }, icon(pack.target === 'tenant' ? 'overview' : 'tree'),
            done
              ? h('span', { class: 'faint' }, t('同名场景包已存在'))
              : list.length === 0
                ? h('span', { class: 'faint' }, t('暂不分配'))
                : h('span', {}, list.map(targetText).join('、'))),
          h('div', { class: 'row-actions' },
            writable && !done && button(t('分配'), {
              kind: 'small ghost',
              onclick: () => {
                void adjustTargetsDialog(ctx, pack, departments, users, list).then((next) => {
                  if (next === undefined) return
                  targets.set(pack.id, next)
                  draw()
                  updateSummary()
                })
              },
            }),
            button(t('预览'), { kind: 'small ghost', onclick: () => { void previewDrawer(pack, { presetById, modelRoute, catalogModels: catalog.models, useModels: options.models }) } })))))
    }
    redrawCard.set(pack.id, draw)
    draw()
    return host
  }

  const optionCheck = (key: keyof InitOptions, title: string, desc: string): HTMLLabelElement => h('label', { class: 'check' + (options[key] ? ' on' : '') },
    h('input', {
      type: 'checkbox',
      checked: options[key],
      disabled: !writable,
      onchange: (event: Event) => {
        if (!(event.target instanceof HTMLInputElement)) return
        options[key] = event.target.checked
        event.target.closest('.check')?.classList.toggle('on', event.target.checked)
      },
    }),
    h('div', {}, h('div', { class: 'check-title' }, title), h('div', { class: 'check-desc' }, desc)))

  const optionItems: Child[] = [
    missingOffice.length > 0 && optionCheck('seedOffice', t('同时启用内置办公 Skill'),
      tf('将 Word、Excel、PowerPoint、PDF 等 {n} 个内置办公 Skill 以「全员下发」写入 Skill 库，已有同名 Skill 不会被覆盖', { n: missingOffice.length })),
    modelRoute !== undefined && optionCheck('models', t('为场景包配置公司模型'),
      tf('包含模型库中已启用的 {n} 个模型，并按岗位特点选择默认模型', { n: modelRoute.route.models.length })),
  ].filter(Boolean)
  const optionNotes: Child[] = [
    departments.length === 0 && callout('info', h('span', {}, t('尚未导入组织架构，部门场景包将暂不分配。可先'), ' ', h('a', { href: '#/members' }, t('添加成员或接入企业通讯录')), t('，或在卡片上手动选择分配对象'))),
    isDirect && modelRoute === undefined && callout('info', h('span', {}, t('模型库暂无已启用的模型，创建后员工需自行配置模型。可先'), ' ', h('a', { href: '#/models' }, t('前往模型库')), t('添加模型，再回到此处创建'))),
    !writable && callout('warn', t('当前账号为只读权限，仅可浏览场景模板')),
  ].filter(Boolean)

  async function create(): Promise<void> {
    const chosen = SCENE_PACKS.filter(pack => selected.has(pack.id) && !exists(pack))
    if (chosen.length === 0) return
    await busy(createButton, async () => {
      const created: ProfileRecord[] = []
      const failed: string[] = []
      let assigned = 0
      let seededCount = 0
      try {
        const neededSkillIds = [...new Set(chosen.flatMap(pack => pack.skillIds))]
        if (neededSkillIds.length > 0) {
          createLabel.textContent = t('正在导入预置 Skill…')
          const seeded = await api<SeedPresetSkillsResponse>('POST', '/admin/api/preset-skills/seed', { ids: neededSkillIds }, { timeoutMs: 120_000 })
          seededCount = seeded.created?.length ?? 0
        }
        if (options.seedOffice && missingOffice.length > 0) await api('POST', '/admin/api/office-skills/seed', undefined, { timeoutMs: 120_000 })
        for (const [index, pack] of chosen.entries()) {
          createLabel.textContent = tf('正在创建 {i} / {n}', { i: index + 1, n: chosen.length })
          try {
            const spec = buildPackSpec(pack, options.models ? { modelRoute, catalogModels: catalog.models } : {})
            const profile = await api<ProfileRecord>('POST', '/admin/api/profiles', { name: t(pack.name), description: t(pack.description), spec })
            created.push(profile)
            const list = targets.get(pack.id) ?? []
            if (list.length > 0) {
              await api('PUT', '/admin/api/bindings', { profileId: profile.id, targets: list.map(({ type, id }) => ({ type, id: type === 'tenant' ? '' : id })), baseIds: [] })
              assigned += 1
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : ''
            failed.push(t(pack.name) + (msg ? '（' + msg + '）' : ''))
          }
        }
        if (failed.length > 0) toast(tf('以下场景包未能创建或分配：{names}', { names: failed.join('、') }), 'bad')
        if (created.length > 0) {
          toast(assigned > 0
            ? tf('已创建 {n} 个场景包（{m} 个已分配，入库 {s} 个预置 Skill），在线设备将自动同步', { n: created.length, m: assigned, s: seededCount })
            : tf('已创建 {n} 个场景包（入库 {s} 个预置 Skill），分配后将自动同步至客户端', { n: created.length, s: seededCount }))
          location.hash = '#/profiles'
        }
      } finally {
        if (created.length === 0 && (seededCount > 0 || failed.length > 0)) void ctx.refresh()
        updateSummary()
      }
    })
  }

  let templateQuery = ''
  const activeCategories = new Set<string>()
  const filterPillsHost = h('div', { class: 'title-line' })
  const categoryPanelsHost = h('div')
  const templateSearch = searchBox(t('搜索场景模板名称或职责'), (v) => { templateQuery = v; drawCategories() })

  const drawFilterPills = (): void => {
    filterPillsHost.replaceChildren(...SCENE_CATEGORIES.map(cat => pill(t(cat.label), {
      active: activeCategories.has(cat.id),
      onclick: () => {
        if (activeCategories.has(cat.id)) activeCategories.delete(cat.id)
        else activeCategories.add(cat.id)
        drawFilterPills()
        drawCategories()
      },
    })))
  }

  const drawCategories = (): void => {
    const q = templateQuery.trim().toLowerCase()
    const visiblePanels: HTMLElement[] = []
    for (const category of SCENE_CATEGORIES) {
      if (activeCategories.size > 0 && !activeCategories.has(category.id)) continue
      const packs = SCENE_PACKS.filter(pack => {
        if (pack.category !== category.id) return false
        if (q === '') return true
        return t(pack.name).toLowerCase().includes(q) || t(pack.description).toLowerCase().includes(q)
      })
      if (packs.length === 0) continue
      const allSelectable = packs.filter(pack => !exists(pack))
      let toggleBtn: HTMLButtonElement | null = null
      if (writable && allSelectable.length > 1) {
        toggleBtn = button('', {
          kind: 'small ghost',
          onclick: () => {
            const everyOn = allSelectable.every(pack => selected.has(pack.id))
            for (const pack of allSelectable) {
              if (everyOn) selected.delete(pack.id)
              else selected.add(pack.id)
              redrawCard.get(pack.id)?.()
            }
            updateCategoryToggle(category.id)
            updateSummary()
          },
        })
        categoryToggle.set(category.id, { button: toggleBtn, selectable: allSelectable })
        updateCategoryToggle(category.id)
      }
      visiblePanels.push(panel({
        title: t(category.label),
        description: t(category.desc),
        actions: toggleBtn ? [toggleBtn] : [],
        body: h('div', { class: 'scene-grid' }, packs.map(card)),
      }))
    }
    if (visiblePanels.length === 0) {
      categoryPanelsHost.replaceChildren(panel({
        bare: true,
        body: empty({
          iconName: 'search',
          title: t('没有匹配的场景模板'),
          text: t('尝试调整搜索关键词或清空分类筛选'),
          action: button(t('清空筛选'), {
            kind: 'small',
            onclick: () => {
              templateQuery = ''
              activeCategories.clear()
              const input = templateSearch.querySelector<HTMLInputElement>('input')
              if (input) input.value = ''
              drawFilterPills()
              drawCategories()
            },
          }),
        }),
      }))
      return
    }
    categoryPanelsHost.replaceChildren(...visiblePanels)
  }
  drawFilterPills()
  drawCategories()

  ctx.render([{ label: t('场景包'), href: '#/profiles' }, { label: t('场景模板') }], [
    pageHead({ title: t('场景模板') }),
    callout('info', t('按中国内地企业常见的部门、岗位及办公 IM（飞书/钉钉/企业微信）预置。每个模板从精选开源 Skill 预置库（官方开源与 skills.sh 规范仓库）关联对应技能并写入 Skill 库，创建后可在场景包与 Skill 库中随时互通调整。')),
    ...optionNotes,
    imConflictHost,
    optionItems.length > 0 && panel({ title: t('初始化选项'), body: h('div', { class: 'checks two' }, optionItems) }),
    h('div', { class: 'filters' },
      templateSearch,
      filterPillsHost),
    categoryPanelsHost,
    h('div', { class: 'savebar-spacer' }),
    h('div', { class: 'savebar', role: 'region', 'aria-label': t('创建场景包') },
      summary, h('span', { class: 'spacer' }),
      h('a', { class: 'btn', href: '#/profiles' }, t('取消')),
      createButton),
  ])
  updateSummary()
}
