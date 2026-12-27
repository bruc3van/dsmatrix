// Skill library: the organisation's skills, installed for everyone or chosen by each person in the client.
import { lang, t, tf } from './i18n.ts'
import { api, errorMessage, isAbortError, isApiError } from './api.ts'
import type { ApiRequestOptions } from './api.ts'
import { bytes as formatBytes, full } from './format.ts'
import { presetDescription, presetSourceLabel, presetTitle } from './page-scene-packs.ts'
import type { PresetSkillItem } from './page-scene-packs.ts'
import { SCENE_CATEGORIES } from './scene-packs.ts'
import {
  MAX_SKILL_FILE_BYTES, SKILL_ID_RE, analyzeSkillFiles, chunkSkillBatch, createStoredZip, diffSkillFiles, discoverSkillFolders, isIgnoredSkillPath, isScriptPath, isValidSkillRelativePath, parseSkillFrontmatter,
} from './skill-import.ts'
import { openAssetProfilesDialog } from './asset-profiles.ts'
import {
  badge, busy, button, callout, cardGrid, confirmAction, empty, extensionNavTabs, field, h, icon, openDialog, pageHead, panel, pill, readOnlyBanner, resourceCard, safeHttpUrl, searchBox, segmentedControl, select, setFieldError, timeCell, toast,
} from './ui.ts'
import type { Child, ResourceCardMetaItem } from './ui.ts'
import type { ConsoleContext, ConsoleUserRecord, ProfileRecord } from './types.ts'

export type SkillDistribution = 'profile' | 'everyone' | 'optional'

export interface SkillDistributionInfo {
  label: string
  help: string
}

export interface SkillCrumb {
  label: string
  href?: string
}

export interface SkillsPageContext extends Omit<ConsoleContext, 'query' | 'signal' | 'refresh' | 'counts'> {
  signal?: AbortSignal
  query?: URLSearchParams
  counts?: Record<string, number>
  refresh: () => Promise<void> | void
  render: (crumbs: readonly SkillCrumb[], content: Child) => void
}

type OfficeSkillStatus = 'missing' | 'installed' | 'customized'

interface OfficeSkillItem {
  id: string
  title: string
  description?: string | null
  status: OfficeSkillStatus
  fileCount: number
  distribution: SkillDistribution
  currentDistribution?: string
}

interface OfficeSkillsCatalog {
  catalogVersion: string
  source: {
    repository: string
    commit: string
    license: string
  }
  skills: OfficeSkillItem[]
}

interface OfficeSkillsSeedResponse {
  created: string[]
}

interface SkillListItem {
  id: string
  title: string
  description?: string | null
  distribution: SkillDistribution
  files: string[] | Record<string, string>
  subscribers?: number
  version: number
  updatedAt: number
}

interface SkillDetailItem {
  id: string
  title: string
  description?: string | null
  distribution: SkillDistribution
  files: Record<string, string>
  subscriberIds: string[]
  version: number
  updatedAt: number
}

interface PresetCatalogSkill extends PresetSkillItem {
  category?: string | null
  status: string
  fileCount: number
}

interface PresetCatalogResponse {
  skills?: PresetCatalogSkill[]
}

interface PresetSkillDetailResponse {
  files?: Record<string, string>
  fileNames?: string[]
}

interface SeedPresetSkillsResponse {
  created?: string[]
}

interface SkillSubmissionItem {
  id: string
  skillId: string
  title: string
  description?: string | null
  note?: string | null
  status: string
  userId: string
  userName?: string | null
  fileCount?: number
  scriptCount?: number
  files?: Record<string, string> | null
  createdAt: number
  reviewerName?: string | null
  reviewedAt?: number | null
  reviewNote?: string | null
}

interface BatchSkillsResponse {
  created?: string[]
  updated?: string[]
  skipped?: string[]
}

interface SkillDraft {
  id: string
  title: string
  description: string
  distribution: SkillDistribution
  files: Record<string, string>
}

type SkillFolderScan = Awaited<ReturnType<typeof discoverSkillFolders>>

const DISTRIBUTION_KEYS: readonly SkillDistribution[] = ['profile', 'everyone', 'optional']

function isSkillDistribution(value: string): value is SkillDistribution {
  return value === 'profile' || value === 'everyone' || value === 'optional'
}

function distributionLabel(value: string): string {
  return isSkillDistribution(value) ? DISTRIBUTION[value].label : value
}

function isFilesRecord(files: unknown): files is Record<string, string> {
  return files !== null && typeof files === 'object' && !Array.isArray(files)
}

function singleLangDesc(text: unknown): string {
  const raw = String(text ?? '').trim()
  if (!raw) return ''
  const idx = raw.search(/(?<=[。！？])\s*[A-Za-z]/)
  if (idx < 0) return raw
  const tail = raw.slice(idx).trim()
  if (/[\u4e00-\u9fff]/.test(tail)) return raw
  return lang === 'en' ? tail : raw.slice(0, idx).trim()
}

export const DISTRIBUTION: Record<SkillDistribution, SkillDistributionInfo> = {
  profile: { label: t('按场景包下发'), help: t('保存在 Skill 库中，仅下发给引用它的场景包，修改后自动同步') },
  everyone: { label: t('全员下发'), help: t('自动安装到每位员工的电脑，员工不可移除') },
  optional: { label: t('员工自选'), help: t('员工可在客户端「企业工作台 → 公司 Skill」中按需安装') },
}

const SKILL_ID = SKILL_ID_RE

function starter(id: string, title: string): string {
  return lang === 'en'
    ? '---\nname: ' + id + '\ndescription: One sentence on when to use this skill\n---\n\n# ' + title + '\n\n'
    : '---\nname: ' + id + '\ndescription: 一句话说明什么时候用它\n---\n\n# ' + title + '\n\n'
}

export async function renderList(ctx: SkillsPageContext): Promise<void> {
  const reqOpts: ApiRequestOptions | undefined = ctx.signal ? { signal: ctx.signal } : undefined
  const tab = ctx.query?.get('tab') === 'submissions' ? 'submissions' : 'library'
  const [skills, profiles, office, presetCatalog, submissions] = await Promise.all([
    api<SkillListItem[]>('GET', '/admin/api/skills', undefined, reqOpts),
    api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts),
    api<OfficeSkillsCatalog>('GET', '/admin/api/office-skills', undefined, reqOpts),
    api<PresetCatalogResponse>('GET', '/admin/api/preset-skills', undefined, reqOpts).catch((): PresetCatalogResponse => ({ skills: [] })),
    api<SkillSubmissionItem[]>('GET', tab === 'submissions' ? '/admin/api/skill-submissions' : '/admin/api/skill-submissions?status=pending', undefined, reqOpts).catch((): SkillSubmissionItem[] => []),
  ])
  const writable = ctx.canWrite()
  const pendingSubmissions = submissions.filter(item => item.status === 'pending')
  const usedIn = new Map<string, ProfileRecord[]>()
  for (const profile of profiles) {
    const ids = new Set<string>([
      ...(profile.spec.skillLibrary ?? []),
      ...(profile.spec.skills ?? []).map(skill => skill.name),
    ])
    for (const skillId of ids) {
      const list = usedIn.get(skillId)
      if (list) list.push(profile)
      else usedIn.set(skillId, [profile])
    }
  }

  const missingOffice = office.skills.filter(item => item.status === 'missing')
  const customizedOffice = office.skills.filter(item => item.status === 'customized')
  const officeStatus: Record<OfficeSkillStatus, [string, string]> = {
    missing: [t('未启用'), 'plain'],
    installed: [t('已启用'), 'ok'],
    customized: [t('同名自定义'), 'warn'],
  }
  let officePanel: HTMLElement | null = null
  if (missingOffice.length > 0 || customizedOffice.length > 0) {
    let seed: HTMLButtonElement | null = null
    if (missingOffice.length > 0 && writable) {
      seed = button(tf('启用 {n} 个办公 Skill', { n: missingOffice.length }), {
        kind: 'small',
        iconName: 'plus',
        onclick: () => {
          void busy(seed, async () => {
            const names = missingOffice.map(item => item.title).join('、')
            const confirmed = await confirmAction({
              title: t('启用内置办公安全核心包？'),
              text: tf('将把 {names} 以「全员下发」写入 Skill 库。已有同名 Skill 会保留，不会被覆盖；在线设备将在下次同步后自动安装。', { names }),
              confirmLabel: t('启用'),
              danger: false,
            })
            if (!confirmed) return
            const result = await api<OfficeSkillsSeedResponse>('POST', '/admin/api/office-skills/seed', undefined, { timeoutMs: 120_000 })
            toast(result.created.length > 0
              ? tf('已启用 {n} 个办公 Skill，在线设备将自动同步', { n: result.created.length })
              : t('没有可启用的缺失办公 Skill'))
            void ctx.refresh()
          })
        },
      })
    }
    const snapshotUrl = safeHttpUrl(office.source.repository + '/tree/' + office.source.commit)
    officePanel = panel({
      title: t('内置办公安全核心包'),
      description: tf('Anthropic 官方 Word、Excel、PowerPoint、PDF Skill（快照 {commit}），启用时只创建缺失项，不覆盖同名 Skill', { commit: office.source.commit.slice(0, 8) }),
      actions: seed === null ? [] : [seed],
      body: [
        customizedOffice.length > 0 && callout('warn', tf('以下同名 Skill 已存在且与内置快照或默认分发设置不同，seed 不会覆盖：{names}', { names: customizedOffice.map(item => item.id).join('、') })),
        h('div', { class: 'state-grid' }, office.skills.map(item => h('div', { class: 'state-card' },
          h('div', { class: 'state-card-head' }, item.title, badge(officeStatus[item.status][0], officeStatus[item.status][1])),
          h('p', { class: 'muted' }, singleLangDesc(item.description)),
          h('p', { class: 'muted' }, h('span', { class: 'mono' }, item.id), ' · ', tf('{n} 个文件', { n: full(item.fileCount) }),
            item.currentDistribution !== undefined && item.currentDistribution !== item.distribution && ' · ' + tf('当前：{distribution}', { distribution: distributionLabel(item.currentDistribution) })),
        ))),
        h('p', { class: 'muted' },
          snapshotUrl && h('a', { href: snapshotUrl, target: '_blank', rel: 'noreferrer' }, t('查看上游快照')),
          snapshotUrl && ' · ',
          tf('许可证：{license}', { license: office.source.license }), ' · ', h('span', { class: 'mono' }, office.catalogVersion)),
      ],
    })
  } else if (office.skills.length > 0) {
    officePanel = callout('ok', tf('内置办公安全核心包（{n} 个办公 Skill）已全部启用', { n: office.skills.length }))
  }

  const existingSkillIds = new Set(skills.map(skill => skill.id))
  const startBatchImport = (): void => { pickBatchFolder(ctx, existingSkillIds) }

  const hasPresetLibrary = (presetCatalog.skills?.length ?? 0) > 0
  let searchQuery = ''
  let distFilter = 'all'
  const libraryListHost = h('div')
  const countHost = h('span', { class: 'result' })

  const drawLibraryList = (): void => {
    const q = searchQuery.trim().toLowerCase()
    const filtered = skills.filter(skill => {
      if (distFilter !== 'all' && skill.distribution !== distFilter) return false
      if (q === '') return true
      return skill.title.toLowerCase().includes(q)
        || skill.id.toLowerCase().includes(q)
        || (skill.description ?? '').toLowerCase().includes(q)
    })
    countHost.textContent = tf('{n} 个', { n: filtered.length })
    const grid = cardGrid(filtered, skill => {
      const refs = usedIn.get(skill.id) ?? []
      const fileCount = Array.isArray(skill.files) ? skill.files.length : Object.keys(skill.files).length
      return resourceCard({
        leading: h('span', { class: 'plugin-icon letter' }, icon('book')),
        title: skill.title,
        titleExtras: [badge(DISTRIBUTION[skill.distribution].label, 'plain')],
        subtitle: h('span', { class: 'mono' }, skill.id),
        description: singleLangDesc(skill.description),
        meta: [
          { label: t('安装范围'), value: skill.distribution === 'everyone' ? t('全员') : skill.distribution === 'profile' ? t('按场景包') : tf('{n} 人', { n: full(skill.subscribers) }) },
          { label: t('文件'), value: tf('{n} 个', { n: full(fileCount) }) },
          { label: t('场景包'), value: refs.length === 0
            ? '—'
            : refs.map((profile, index) => [index > 0 && '、', h('a', { href: '#/profiles/' + profile.id }, profile.name)]) },
          { label: t('更新时间'), value: [h('span', { class: 'num' }, 'v' + String(skill.version)), lang === 'en' ? ', ' : '，', timeCell(skill.updatedAt)] },
        ],
        actions: writable ? [
          button(refs.length > 0 ? tf('关联场景包 ({n})', { n: refs.length }) : t('关联场景包'), {
            kind: 'small ghost',
            iconName: 'layers',
            onclick: () => { void openAssetProfilesDialog(ctx, { kind: 'skill', asset: skill, profiles }) },
          }),
        ] : [],
        onclick: () => { location.hash = '#/skills/' + encodeURIComponent(skill.id) },
      })
    }, {
      emptyState: q !== '' || distFilter !== 'all'
        ? empty({ iconName: 'search', title: t('没有匹配的 Skill'), text: t('尝试调整搜索关键词或分发方式筛选') })
        : empty({
          iconName: 'book',
          title: t('暂无 Skill'),
          text: t('将团队规范与工作流写成 SKILL.md，或从开源预置库一键导入，按全员、场景包或员工自选方式分发'),
          action: writable && h('div', { class: 'title-line' },
            hasPresetLibrary && button(t('从预置库导入'), { kind: 'primary', iconName: 'layers', onclick: () => { void presetCatalogDialog(ctx, presetCatalog) } }),
            button(t('批量导入文件夹'), { iconName: 'folder', onclick: startBatchImport }),
            button(t('新建 Skill'), { kind: hasPresetLibrary ? '' : 'primary', iconName: 'plus', onclick: () => { location.hash = '#/skills/new' } })),
        }),
    })
    if (grid instanceof Node) libraryListHost.replaceChildren(grid)
  }

  const tabBar = h('div', { class: 'filters' },
    segmentedControl([
      { id: 'library', label: tf('已发布 ({n})', { n: skills.length }), href: '#/skills' },
      { id: 'submissions', label: t('员工投稿审核'), count: pendingSubmissions.length, href: '#/skills?tab=submissions' },
    ], tab, { small: true, ariaLabel: t('Skill 视图') }),
    tab === 'library' && skills.length > 0 && searchBox(t('搜索 Skill 名称、ID 或简介'), (v) => { searchQuery = v; drawLibraryList() }),
    tab === 'library' && skills.length > 0 && select([
      ['all', t('全部分发方式')],
      ['everyone', t('全员下发')],
      ['profile', t('按场景包下发')],
      ['optional', t('员工自选')],
    ], distFilter, (v) => { distFilter = v; drawLibraryList() }, t('分发方式筛选')),
    tab === 'library' && skills.length > 0 && h('span', { class: 'spacer' }),
    tab === 'library' && skills.length > 0 && countHost)

  const submissionStatus: Record<string, [string, string]> = {
    pending: [t('待审核'), 'warn'],
    approved: [t('已上架'), 'ok'],
    rejected: [t('已驳回'), 'bad'],
  }

  const existingSkillsById = new Map(skills.map(skill => [skill.id, skill]))
  let openingSubmissionId: string | null = null
  const submissionsPanel = tab !== 'submissions' ? null : panel({
    title: t('员工 Skill 投稿'),
    description: t('员工可在客户端「企业工作台 → 能力中心 → Skill」或对话（/company-skill）中提交脚本型 Skill，审核通过后发布到公司 Skill 库'),
    body: submissions.length === 0
      ? empty({
          iconName: 'book',
          title: t('暂无员工投稿'),
          text: t('员工提交 Skill 分享申请后将显示在此处，供管理员审查文件清单与脚本源码并审核上架或驳回'),
        })
      : cardGrid(submissions, (item) => {
          const fallbackNames = isFilesRecord(item.files) ? Object.keys(item.files) : []
          const fileCount = typeof item.fileCount === 'number' ? item.fileCount : fallbackNames.length
          const scriptCount = typeof item.scriptCount === 'number'
            ? item.scriptCount
            : fallbackNames.filter(name => isScriptPath(name)).length
          const fileSummary = scriptCount > 0
            ? tf('{n} 个文件（含 {scripts} 个脚本）', { n: fileCount, scripts: scriptCount })
            : tf('{n} 个文件', { n: fileCount })
          const statusMeta = submissionStatus[item.status]
          const titleExtras: Child[] = [
            badge(statusMeta?.[0] ?? item.status, statusMeta?.[1] ?? 'plain'),
          ]
          if (scriptCount > 0) titleExtras.push(badge(tf('{n} 脚本', { n: scriptCount }), 'warn'))
          const meta: ResourceCardMetaItem[] = [
            { label: t('投稿人'), value: item.userName || item.userId },
            { label: t('文件'), value: fileSummary },
            { label: t('提交时间'), value: timeCell(item.createdAt) },
          ]
          if (item.reviewNote) meta.push({ label: t('审核备注'), value: item.reviewNote })
          return resourceCard({
            leading: h('span', { class: 'plugin-icon letter' }, icon('book')),
            title: item.title,
            titleExtras,
            subtitle: h('span', { class: 'mono' }, item.skillId),
            description: item.description || item.note || '',
            meta,
            onclick: () => {
              if (openingSubmissionId !== null) return
              openingSubmissionId = item.id
              void (async () => {
                try {
                  const target = isFilesRecord(item.files)
                    ? item
                    : await api<SkillSubmissionItem>('GET', '/admin/api/skill-submissions/' + encodeURIComponent(item.id), undefined, reqOpts).catch((err: unknown) => {
                      if (isAbortError(err) || ctx.signal?.aborted) return null
                      toast(errorMessage(err) || t('加载投稿详情失败'), 'bad')
                      return null
                    })
                  if (!target || ctx.signal?.aborted) return
                  await reviewSubmissionDialog(ctx, target, writable, existingSkillsById.get(item.skillId))
                } finally {
                  if (openingSubmissionId === item.id) openingSubmissionId = null
                }
              })()
            },
          })
        }),
  })

  drawLibraryList()

  const headActions: Child[] = []
  if (writable && tab === 'library' && skills.length > 0) {
    headActions.push(button(t('批量导入文件夹'), { iconName: 'folder', onclick: startBatchImport }))
    if (hasPresetLibrary) {
      headActions.push(button(t('从预置库导入'), { iconName: 'layers', onclick: () => { void presetCatalogDialog(ctx, presetCatalog) } }))
    }
    headActions.push(button(t('新建 Skill'), { kind: 'primary', iconName: 'plus', onclick: () => { location.hash = '#/skills/new' } }))
  }

  ctx.render([{ label: t('能力中心') }], [
    pageHead({
      title: t('能力中心'),
      actions: headActions,
    }),
    extensionNavTabs('skills', ctx.counts),
    !writable && readOnlyBanner(t('Skill 库由系统管理员维护，当前为只读视图')),
    tabBar,
    tab === 'submissions' ? submissionsPanel : officePanel,
    tab === 'library' && panel({ bare: true, body: libraryListHost }),
  ].filter(Boolean))
}

function scanSelectedSkillFolder(fileList: readonly File[], existingIds: ReadonlySet<string>): Promise<SkillFolderScan> {
  const entries = [...fileList].map(file => ({
    relativePath: file.webkitRelativePath || file.name,
    size: file.size,
    readText: () => file.text(),
  }))
  return discoverSkillFolders(entries, existingIds)
}

function selectDirectoryFiles(onPicked: (files: File[]) => Promise<void> | void): void {
  const input = h('input', {
    type: 'file',
    multiple: true,
    webkitdirectory: true,
    oncancel: () => { input.remove() },
    onchange: () => {
      const files = [...(input.files ?? [])]
      input.remove()
      if (files.length > 0) {
        Promise.resolve(onPicked(files)).catch((error: unknown) => {
          toast(errorMessage(error), 'bad')
        })
      }
    },
  })
  input.className = 'visually-hidden'
  document.body.append(input)
  input.click()
}

function pickBatchFolder(ctx: SkillsPageContext, existingIds: Set<string>): void {
  selectDirectoryFiles(async (files) => {
    const scan = await scanSelectedSkillFolder(files, existingIds)
    if (scan.skills.length === 0) {
      const hint = scan.nonSkillDirs.length > 0
        ? tf('未在所选文件夹中识别到包含 SKILL.md 的 Skill（未包含 SKILL.md 的目录：{dirs}）', {
          dirs: scan.nonSkillDirs.slice(0, 4).join('、') + (scan.nonSkillDirs.length > 4 ? '…' : ''),
        })
        : t('未在所选文件夹中识别到包含 SKILL.md 的 Skill')
      toast(hint, 'warn')
      return
    }
    await batchImportSkillsDialog(ctx, scan, existingIds)
  })
}

function batchSkillErrorText(errorCode: string): string {
  if (errorCode === 'missing_skill_md') return t('缺少有效的 SKILL.md（可能超过 512 KB 或为二进制文件）')
  if (errorCode === 'invalid_id') return t('目录名与 SKILL.md frontmatter name 均无法生成合法的 Skill ID（须为小写字母、数字和 . _ -）')
  if (errorCode === 'skill_too_large') return t('Skill 内文本总长度超过协议上限（2,000,000 字符）')
  if (errorCode === 'duplicate_id') return t('当前所选目录中存在相同 Skill ID，请保留其中一份后重试')
  return t('Skill 目录校验未通过')
}

function skippedFileReasonLabel(reason: string): string {
  if (reason === 'invalid_path') return t('路径仅支持 ASCII 字母、数字和 . _ - /')
  if (reason === 'file_too_large') return t('超过 512 KB')
  if (reason === 'binary_file') return t('二进制文件')
  if (reason === 'read_failed') return t('读取失败')
  return t('已跳过')
}

async function batchImportSkillsDialog(ctx: SkillsPageContext, initialScan: SkillFolderScan, existingIds: Set<string>): Promise<boolean | undefined> {
  let scan = initialScan
  let distribution: SkillDistribution = 'profile'
  let needsRefresh = false
  const selected = new Set<string>()
  const resetDefaultSelection = (): void => {
    selected.clear()
    for (const item of scan.skills) {
      if (item.status === 'new') selected.add(item.key)
    }
  }
  resetDefaultSelection()

  const result = await openDialog<boolean>({
    title: t('批量导入 Skill 文件夹'),
    wide: true,
    isDirty: () => selected.size > 0,
    build: (close) => {
      const summaryHost = h('div', { class: 'skill-batch-summary' })
      const noticeHost = h('div')
      const toolbarHost = h('div', { class: 'skill-batch-toolbar' })
      const listHost = h('div', { class: 'import-list' })
      const distHost = h('div')

      const uploadBtn: HTMLButtonElement = button('', {
        kind: 'primary',
        iconName: 'upload',
        onclick: () => {
          const picked = scan.skills.filter(item => selected.has(item.key) && (item.status === 'new' || item.status === 'conflict'))
          if (picked.length === 0) return
          void (async () => {
            try {
              await busy(uploadBtn, async () => {
                const payloadItems = picked.map(item => ({
                  id: item.id,
                  title: item.title || item.id,
                  ...(item.description !== '' ? { description: item.description } : {}),
                  overwrite: item.status === 'conflict',
                  files: item.files,
                }))
                const chunks = chunkSkillBatch(payloadItems)
                const created: string[] = []
                const updated: string[] = []
                const skipped: string[] = []
                try {
                  for (const chunk of chunks) {
                    const res = await api<BatchSkillsResponse>('POST', '/admin/api/skills/batch', {
                      distribution,
                      onConflict: 'skip',
                      skills: chunk,
                    }, { timeoutMs: 120_000 })
                    const chunkCreated = res.created ?? []
                    const chunkUpdated = res.updated ?? []
                    created.push(...chunkCreated)
                    updated.push(...chunkUpdated)
                    skipped.push(...(res.skipped ?? []))
                    for (const id of chunkCreated) existingIds.add(id)
                    for (const id of chunkUpdated) existingIds.add(id)
                  }
                } catch (error) {
                  const doneIds = new Set([...created, ...updated])
                  if (doneIds.size > 0) {
                    needsRefresh = true
                    for (const item of scan.skills) {
                      if ((item.status === 'new' || item.status === 'conflict') && doneIds.has(item.id)) {
                        item.status = 'conflict'
                        selected.delete(item.key)
                      }
                    }
                    drawAll()
                    throw new Error(tf('已上传 {done} 个 Skill，后续分片失败：{error}', {
                      done: doneIds.size,
                      error: errorMessage(error),
                    }))
                  }
                  throw error
                }
                const doneCount = created.length + updated.length
                if (doneCount === 0) {
                  toast(t('所选 Skill 均已存在且未覆盖'), 'warn')
                } else if (skipped.length > 0) {
                  toast(tf('已批量上传 {total} 个 Skill（新增 {created}，更新 {updated}），{skipped} 个已跳过', {
                    total: doneCount, created: created.length, updated: updated.length, skipped: skipped.length,
                  }))
                } else if (updated.length > 0 && created.length > 0) {
                  toast(tf('已批量上传 {total} 个 Skill（新增 {created}，更新 {updated}）', {
                    total: doneCount, created: created.length, updated: updated.length,
                  }))
                } else if (updated.length > 0) {
                  toast(tf('已更新 {n} 个已有 Skill', { n: updated.length }))
                } else {
                  toast(tf('已批量上传 {n} 个 Skill 到公司 Skill 库', { n: created.length }))
                }
                needsRefresh = true
                close(true)
              })
            } finally {
              updateUploadBtn()
            }
          })()
        },
      })

      const updateUploadBtn = (): void => {
        const count = scan.skills.filter(item => selected.has(item.key) && (item.status === 'new' || item.status === 'conflict')).length
        uploadBtn.disabled = count === 0
        uploadBtn.replaceChildren(icon('upload'), count === 0 ? t('请选择要上传的 Skill') : tf('上传 {n} 个 Skill', { n: count }))
      }

      const drawSummaryAndNotices = (): void => {
        const newCount = scan.skills.filter(item => item.status === 'new').length
        const conflictCount = scan.skills.filter(item => item.status === 'conflict').length
        const invalidCount = scan.skills.filter(item => item.status === 'invalid' || item.status === 'duplicate').length
        const ignoredPart = scan.ignoredCount > 0
          ? tf('已自动排除 {n} 个无关文件（{dirs}）', {
            n: scan.ignoredCount,
            dirs: scan.ignoredDirs.slice(0, 4).join('、') + (scan.ignoredDirs.length > 4 ? '…' : ''),
          })
          : null

        const summaryNodes: HTMLElement[] = [
          h('div', { class: 'title-line' },
            h('span', { class: 'mono' }, scan.rootName || t('已选文件夹')),
            badge(tf('共识别 {n} 个', { n: scan.skills.length }), 'plain'),
            newCount > 0 && badge(tf('新增 {n}', { n: newCount }), 'ok'),
            conflictCount > 0 && badge(tf('同名 {n}', { n: conflictCount }), 'warn'),
            invalidCount > 0 && badge(tf('异常 {n}', { n: invalidCount }), 'bad')),
        ]
        if (ignoredPart) summaryNodes.push(h('div', { class: 'muted' }, ignoredPart))
        if (scan.nonSkillDirs.length > 0) {
          summaryNodes.push(h('div', { class: 'muted' }, tf('以下子目录不含 SKILL.md，已略过：{dirs}', {
            dirs: scan.nonSkillDirs.slice(0, 5).join('、') + (scan.nonSkillDirs.length > 5 ? '…' : ''),
          })))
        }
        summaryHost.replaceChildren(...summaryNodes)

        const notices: HTMLElement[] = []
        if (conflictCount > 0) {
          notices.push(callout('warn', tf('{n} 个 Skill ID 在库中已存在，默认未勾选；勾选后将覆盖现有文件内容并按所选方式下发', { n: conflictCount })))
        }
        if (invalidCount > 0) {
          notices.push(callout('bad', tf('{n} 个目录未通过校验或存在重名，无法勾选上传；展开条目可查看具体原因', { n: invalidCount })))
        }
        noticeHost.replaceChildren(...notices)

        const toolbarNodes: HTMLElement[] = []
        if (newCount > 0) {
          toolbarNodes.push(button(t('全选新增'), {
            kind: 'small',
            onclick: () => {
              for (const item of scan.skills) {
                if (item.status === 'new') selected.add(item.key)
              }
              drawList()
              updateUploadBtn()
            },
          }))
        }
        if (conflictCount > 0) {
          toolbarNodes.push(button(t('勾选全部同名覆盖'), {
            kind: 'small',
            onclick: () => {
              for (const item of scan.skills) {
                if (item.status === 'conflict') selected.add(item.key)
              }
              drawList()
              updateUploadBtn()
            },
          }))
        }
        toolbarNodes.push(
          button(t('清空选择'), {
            kind: 'small ghost',
            onclick: () => {
              selected.clear()
              drawList()
              updateUploadBtn()
            },
          }),
          h('span', { class: 'spacer' }),
          button(t('重新选择文件夹'), {
            kind: 'small',
            iconName: 'folder',
            onclick: () => {
              selectDirectoryFiles(async (files) => {
                const nextScan = await scanSelectedSkillFolder(files, existingIds)
                if (nextScan.skills.length === 0) {
                  toast(t('未在所选文件夹中识别到包含 SKILL.md 的 Skill'), 'warn')
                  return
                }
                scan = nextScan
                resetDefaultSelection()
                drawAll()
              })
            },
          }),
        )
        toolbarHost.replaceChildren(...toolbarNodes)
      }

      const drawList = (): void => {
        listHost.replaceChildren(...scan.skills.map((item) => {
          const selectable = item.status === 'new' || item.status === 'conflict'
          const checked = selectable && selected.has(item.key)
          const statusBadge = item.status === 'new'
            ? badge(t('新增'), 'ok')
            : item.status === 'conflict'
              ? badge(t('已存在 · 覆盖'), 'warn')
              : item.status === 'duplicate'
                ? badge(t('批次重名'), 'bad')
                : badge(t('无法导入'), 'bad')
          const fileMeta = item.scriptCount > 0
            ? tf('{n} 个文件（含 {scripts} 个脚本）', { n: item.filePaths.length, scripts: item.scriptCount })
            : tf('{n} 个文件', { n: item.filePaths.length })

          return h('div', { class: 'import-item skill-batch-item' + (checked ? ' on' : '') + (!selectable ? ' disabled' : '') },
            h('label', { class: 'skill-batch-item-head' },
              h('input', {
                type: 'checkbox',
                checked,
                disabled: !selectable,
                onchange: (event: Event) => {
                  const checkbox = event.target as HTMLInputElement
                  if (checkbox.checked) selected.add(item.key)
                  else selected.delete(item.key)
                  checkbox.closest('.skill-batch-item')?.classList.toggle('on', checkbox.checked)
                  updateUploadBtn()
                },
              }),
              h('div', { class: 'import-item-main' },
                h('div', { class: 'title-line' },
                  h('span', { class: 'cell-title' }, item.title || item.folderName),
                  item.id ? h('span', { class: 'mono muted' }, item.id) : h('span', { class: 'mono muted' }, item.sourcePath),
                  statusBadge),
                item.error
                  ? h('div', { class: 'cell-sub skill-batch-error' }, batchSkillErrorText(item.error))
                  : item.description && h('div', { class: 'cell-sub' }, item.description),
                item.sourcePath !== item.id && h('div', { class: 'cell-sub mono muted' }, tf('目录：{path}', { path: item.sourcePath }))),
              h('div', { class: 'import-item-meta' },
                h('div', {}, fileMeta),
                h('div', { class: 'faint' }, formatBytes(item.totalBytes)))),
            h('details', { class: 'skill-batch-files' },
              h('summary', {},
                item.skippedFiles.length > 0
                  ? tf('查看文件清单（{n} 个待上传，{skipped} 个已跳过）', { n: item.filePaths.length, skipped: item.skippedFiles.length })
                  : tf('查看文件清单（{n} 个文件）', { n: item.filePaths.length })),
              h('ul', { class: 'skill-batch-file-list' },
                item.filePaths.map(filePath => h('li', { class: 'mono' }, filePath)),
                item.skippedFiles.map(skipped => h('li', { class: 'mono muted' }, `${skipped.path} (${skippedFileReasonLabel(skipped.reason)})`)))))
        }))
      }

      const drawDist = (): void => {
        distHost.replaceChildren(h('div', { class: 'checks three' }, DISTRIBUTION_KEYS.map((value) => {
          const info = DISTRIBUTION[value]
          return h('label', { class: 'check' + (distribution === value ? ' on' : '') },
            h('input', { type: 'radio', name: 'batch-skill-dist', checked: distribution === value, onchange: () => { distribution = value; drawDist() } }),
            h('div', {}, h('div', { class: 'check-title' }, info.label), h('div', { class: 'check-desc' }, info.help)))
        })))
      }

      const drawAll = (): void => {
        drawSummaryAndNotices()
        drawList()
        drawDist()
        updateUploadBtn()
      }

      drawAll()
      return {
        body: [
          summaryHost,
          noticeHost,
          toolbarHost,
          listHost,
          field(t('导入后的下发方式'), distHost),
        ],
        actions: [button(t('取消'), { onclick: () => close() }), uploadBtn],
      }
    },
  })
  if (result || needsRefresh) void ctx.refresh()
  return result
}

function riskSignalLabel(signal: string): string {
  if (signal === 'network') return t('网络请求')
  if (signal === 'subprocess') return t('子进程/命令执行')
  if (signal === 'env_access') return t('环境变量读取')
  if (signal === 'fs_write') return t('文件写入/删除')
  return signal
}

function downloadSubmissionZip(skillId: string, filesMap: Record<string, string>): void {
  const bytes = createStoredZip(filesMap)
  const blob = new Blob([new Uint8Array(bytes)], { type: 'application/zip' })
  const url = URL.createObjectURL(blob)
  const link = h('a', { href: url, download: `${skillId}-submission.zip` })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
}

function reviewSubmissionDialog(
  ctx: SkillsPageContext,
  item: SkillSubmissionItem,
  writable: boolean,
  existingSkill?: SkillListItem | SkillDetailItem,
): Promise<boolean | undefined> {
  let distribution: SkillDistribution = 'optional'
  const noteInput = h('input', { type: 'text', placeholder: t('可选：填写给投稿员工的审核说明'), value: item.reviewNote ?? '' })
  const distSelect = select([
    ['optional', DISTRIBUTION.optional.label],
    ['everyone', DISTRIBUTION.everyone.label],
    ['profile', DISTRIBUTION.profile.label],
  ], distribution, (value) => {
    if (isSkillDistribution(value)) distribution = value
  }, t('下发方式'))
  const filesMap: Record<string, string> = isFilesRecord(item.files) ? item.files : {}
  const analysis = analyzeSkillFiles(filesMap)
  const existingFilesRecord = isFilesRecord(existingSkill?.files) ? existingSkill.files : null
  let selectedPath = analysis.filePaths[0] ?? 'SKILL.md'

  return openDialog<boolean>({
    title: item.title,
    wide: true,
    build: (close) => {
      const codePre = h('pre', { class: 'code notice-text submission-code' }, filesMap[selectedPath] ?? '')
      const fileHeader = h('div', { class: 'subsection-head' },
        h('span', { class: 'mono' }, selectedPath),
        isScriptPath(selectedPath) ? badge(t('脚本文件'), 'warn') : null)
      const fileList = h('div', { class: 'file-list', role: 'tablist' })
      const drawFileTabs = (): void => {
        fileList.replaceChildren(...analysis.filePaths.map((path) => {
          const isScript = isScriptPath(path)
          return h('button', {
            type: 'button',
            role: 'tab',
            class: 'file-tab' + (path === selectedPath ? ' active' : '') + (isScript ? ' submission-script-tab' : ''),
            'aria-selected': path === selectedPath ? 'true' : 'false',
            onclick: () => {
              selectedPath = path
              codePre.textContent = filesMap[path] ?? ''
              const headerNodes: HTMLElement[] = [h('span', { class: 'mono' }, path)]
              if (isScript) headerNodes.push(badge(t('脚本文件'), 'warn'))
              fileHeader.replaceChildren(...headerNodes)
              drawFileTabs()
            },
          }, isScript ? `${path} *` : path)
        }))
      }
      drawFileTabs()

      const formatRiskSummaryText = (): string => {
        const listSep = lang === 'en' ? ', ' : '、'
        const langs = analysis.languages.join(' / ')
        const signals = analysis.riskSignals.map(riskSignalLabel).join(listSep)
        if (analysis.languages.length > 0 && analysis.riskSignals.length > 0) {
          return tf('包含 {n} 个脚本文件（{langs}），检测到特征：{signals}。请逐一审查脚本源码，或下载 .zip 进行离线安全审计。', {
            n: analysis.scriptFiles.length,
            langs,
            signals,
          })
        }
        if (analysis.languages.length > 0) {
          return tf('包含 {n} 个脚本文件（{langs}），未检测到高危特征关键词。请逐一审查脚本源码，或下载 .zip 进行离线安全审计。', {
            n: analysis.scriptFiles.length,
            langs,
          })
        }
        if (analysis.riskSignals.length > 0) {
          return tf('包含 {n} 个脚本文件，检测到特征：{signals}。请逐一审查脚本源码，或下载 .zip 进行离线安全审计。', {
            n: analysis.scriptFiles.length,
            signals,
          })
        }
        return tf('包含 {n} 个脚本文件，未检测到高危特征关键词。请逐一审查脚本源码，或下载 .zip 进行离线安全审计。', {
          n: analysis.scriptFiles.length,
        })
      }

      const riskSummary = analysis.scriptFiles.length > 0
        ? callout('warn', formatRiskSummaryText())
        : callout('info', t('该投稿为纯文档 Skill，不包含可执行脚本文件。'))

      const renderDiffCallout = (existingFiles: Record<string, string>): HTMLDivElement => {
        const diff = diffSkillFiles(filesMap, existingFiles)
        return callout('info', tf('同名 Skill「{id}」已存在：新增 {added} 个，修改 {modified} 个，删除 {removed} 个文件。', {
          id: item.skillId,
          added: diff.added.length,
          modified: diff.modified.length,
          removed: diff.removed.length,
        }))
      }
      const diffSummary: HTMLDivElement | null = existingSkill
        ? (existingFilesRecord !== null
            ? renderDiffCallout(existingFilesRecord)
            : (() => {
                const holder = h('div', {}, callout('info', tf('同名 Skill「{id}」已存在，正在计算文件变更差异…', { id: item.skillId })))
                void api<SkillDetailItem>('GET', '/admin/api/skills/' + encodeURIComponent(item.skillId))
                  .then((fullSkill) => {
                    if (!holder.isConnected) return
                    if (isFilesRecord(fullSkill.files)) {
                      holder.replaceChildren(renderDiffCallout(fullSkill.files))
                    } else {
                      holder.replaceChildren(callout('info', tf('同名 Skill「{id}」已存在，审核通过后需确认覆盖。', { id: item.skillId })))
                    }
                  })
                  .catch(() => {
                    if (!holder.isConnected) return
                    holder.replaceChildren(callout('info', tf('同名 Skill「{id}」已存在，审核通过后需确认覆盖。', { id: item.skillId })))
                  })
                return holder
              })())
        : null

      const downloadBtn = button(t('下载 .zip 审计'), {
        iconName: 'download',
        onclick: () => { downloadSubmissionZip(item.skillId, filesMap) },
      })

      const submitApprove = async (overwrite = false): Promise<void> => {
        await api('POST', '/admin/api/skill-submissions/' + encodeURIComponent(item.id) + '/approve', {
          distribution,
          reviewNote: noteInput.value.trim() || undefined,
          ...(overwrite ? { overwrite: true } : {}),
        })
        toast(t('已审核通过并发布到公司 Skill 库'))
        close(true)
        void ctx.refresh()
      }
      const approveBtn: HTMLButtonElement = button(t('审核通过并上架'), {
        kind: 'primary',
        iconName: 'check',
        onclick: () => {
          void busy(approveBtn, async () => {
            try {
              await submitApprove(false)
            } catch (error) {
              if (isApiError(error) && error.code === 'skill_already_exists') {
                const confirmed = await confirmAction({
                  title: t('覆盖已有同名 Skill？'),
                  text: tf('公司 Skill 库中已存在标识为「{id}」的 Skill。继续审核通过将替换其文件内容并按当前所选方式分发，是否覆盖？', { id: item.skillId }),
                  confirmLabel: t('确认覆盖并上架'),
                })
                if (!confirmed) return
                await submitApprove(true)
                return
              }
              throw error
            }
          })
        },
      })
      const rejectBtn: HTMLButtonElement = button(t('驳回投稿'), {
        kind: 'danger-outline',
        onclick: () => {
          void busy(rejectBtn, async () => {
            await api('POST', '/admin/api/skill-submissions/' + encodeURIComponent(item.id) + '/reject', {
              reviewNote: noteInput.value.trim() || undefined,
            })
            toast(t('已驳回该 Skill 投稿'))
            close(true)
            void ctx.refresh()
          })
        },
      })
      return {
        body: [
          h('dl', { class: 'props' },
            h('dt', {}, t('Skill 标识')), h('dd', { class: 'mono' }, item.skillId),
            h('dt', {}, t('投稿人')), h('dd', {}, item.userName || item.userId),
            h('dt', {}, t('提交时间')), h('dd', {}, timeCell(item.createdAt)),
            h('dt', {}, t('文件统计')), h('dd', {}, tf('{n} 个文件 · {size}', { n: analysis.fileCount, size: formatBytes(analysis.totalBytes) })),
            item.description && [h('dt', {}, t('简介')), h('dd', {}, item.description)],
            item.note && [h('dt', {}, t('投稿说明')), h('dd', {}, item.note)],
            item.status !== 'pending' && item.reviewerName && [h('dt', {}, t('审核人')), h('dd', {}, item.reviewerName === 'bootstrap' ? t('初始管理员') : item.reviewerName)],
            item.status !== 'pending' && item.reviewedAt && [h('dt', {}, t('审核时间')), h('dd', {}, timeCell(item.reviewedAt))],
            item.status !== 'pending' && item.reviewNote && [h('dt', {}, t('审核备注')), h('dd', {}, item.reviewNote)]),
          riskSummary,
          diffSummary,
          h('div', { class: 'file-editor submission-file-editor' },
            fileList,
            h('div', { class: 'file-body' }, fileHeader, codePre)),
          writable && item.status === 'pending' && field(t('上架分发方式'), distSelect, t('审核通过后将以此分发方式发布到公司 Skill 库')),
          writable && item.status === 'pending' && field(t('审核备注（可选）'), noteInput),
        ].filter(Boolean),
        actions: writable && item.status === 'pending'
          ? [downloadBtn, h('span', { class: 'spacer' }), button(t('关闭'), { onclick: () => close() }), rejectBtn, approveBtn]
          : [downloadBtn, h('span', { class: 'spacer' }), button(t('关闭'), { onclick: () => close() })],
      }
    },
  })
}

function previewPresetSkillDialog(item: PresetCatalogSkill): Promise<unknown> {
  const title = presetTitle(item)
  const desc = presetDescription(item)
  const upstreamUrl = safeHttpUrl(item.upstream?.url)
  const pre = h('pre', { class: 'code notice-text' }, t('正在加载…'))
  const fileList = h('p', { class: 'muted' }, tf('共 {n} 个文件', { n: full(item.fileCount) }))
  void api<PresetSkillDetailResponse>('GET', '/admin/api/preset-skills/' + encodeURIComponent(item.id) + '?preview=1')
    .then((detail) => {
      pre.textContent = detail.files?.['SKILL.md'] ?? ''
      const names = detail.fileNames ?? Object.keys(detail.files ?? {})
      fileList.textContent = tf('共 {n} 个文件：{files}', { n: names.length, files: names.slice(0, 8).join('、') + (names.length > 8 ? '…' : '') })
    })
    .catch(() => {
      pre.textContent = t('加载 Skill 预览失败')
    })
  return openDialog({
    title,
    drawer: true,
    build: (close) => ({
      body: [
        h('div', { class: 'title-line' },
          h('span', { class: 'mono muted' }, item.id),
          badge(presetSourceLabel(item), 'plain')),
        desc && h('p', { class: 'muted' }, desc),
        h('div', { class: 'title-line' },
          fileList,
          upstreamUrl && h('a', { href: upstreamUrl, target: '_blank', rel: 'noreferrer' }, t('查看来源 ↗'))),
        pre,
      ].filter(Boolean),
      actions: [button(t('关闭'), { onclick: () => close() })],
    }),
  })
}

function presetCatalogDialog(ctx: SkillsPageContext, presetCatalog: PresetCatalogResponse): Promise<boolean | undefined> {
  const allSkills = presetCatalog.skills ?? []
  const selected = new Set<string>()
  let distribution: SkillDistribution = 'profile'
  let query = ''
  let category = 'all'

  return openDialog<boolean>({
    title: t('从预置库导入 Skill'),
    wide: true,
    isDirty: () => selected.size > 0,
    build: (close) => {
      const listHost = h('div', { class: 'preset-picker-list' })
      const catsHost = h('div', { class: 'preset-picker-cats' })
      const distHost = h('div')
      const importBtn: HTMLButtonElement = button(t('导入所选 Skill'), {
        kind: 'primary',
        disabled: true,
        onclick: () => {
          if (selected.size === 0) return
          void (async () => {
            try {
              await busy(importBtn, async () => {
                const result = await api<SeedPresetSkillsResponse>('POST', '/admin/api/preset-skills/seed', { ids: [...selected], distribution }, { timeoutMs: 120_000 })
                const createdCount = result.created?.length ?? 0
                toast(createdCount > 0
                  ? tf('已导入 {n} 个预置 Skill 到 Skill 库', { n: createdCount })
                  : t('所选 Skill 在库中均已存在，未覆盖'))
                close(true)
                void ctx.refresh()
              })
            } finally {
              updateBtn()
            }
          })()
        },
      })

      const updateBtn = (): void => {
        importBtn.disabled = selected.size === 0
        importBtn.textContent = selected.size === 0 ? t('导入所选 Skill') : tf('导入 {n} 个 Skill', { n: selected.size })
      }

      const drawCats = (): void => {
        const items = [{ id: 'all', label: t('全部') }, ...SCENE_CATEGORIES.map(c => ({ id: c.id, label: t(c.label) }))]
        catsHost.replaceChildren(...items.map(c => pill(c.label, {
          active: category === c.id,
          onclick: () => { category = c.id; drawCats(); drawList() },
        })))
      }

      const drawDist = (): void => {
        distHost.replaceChildren(h('div', { class: 'checks three' }, DISTRIBUTION_KEYS.map((value) => {
          const info = DISTRIBUTION[value]
          return h('label', { class: 'check' + (distribution === value ? ' on' : '') },
            h('input', { type: 'radio', name: 'preset-dist', checked: distribution === value, onchange: () => { distribution = value; drawDist() } }),
            h('div', {}, h('div', { class: 'check-title' }, info.label), h('div', { class: 'check-desc' }, info.help)))
        })))
      }

      const drawList = (): void => {
        const q = query.trim().toLowerCase()
        const matched = allSkills.filter((item) => {
          if (category !== 'all' && item.category !== category) return false
          if (q === '') return true
          return item.id.toLowerCase().includes(q)
            || item.title.toLowerCase().includes(q)
            || (item.description ?? '').toLowerCase().includes(q)
            || (item.titleEn ?? '').toLowerCase().includes(q)
            || (item.descriptionEn ?? '').toLowerCase().includes(q)
        })
        if (matched.length === 0) {
          listHost.replaceChildren(h('p', { class: 'muted' }, t('没有匹配的预置 Skill')))
          return
        }
        listHost.replaceChildren(h('div', { class: 'checks' }, matched.map((item) => {
          const exists = item.status !== 'missing'
          const on = selected.has(item.id)
          const title = presetTitle(item)
          const desc = presetDescription(item)
          return h('div', { class: 'check preset-card' + (on ? ' on' : '') + (exists ? ' disabled' : '') },
            h('label', { class: 'preset-card-main' },
              h('input', {
                type: 'checkbox',
                checked: on || exists,
                disabled: exists,
                onchange: (event: Event) => {
                  const checkbox = event.target as HTMLInputElement
                  if (checkbox.checked) selected.add(item.id)
                  else selected.delete(item.id)
                  checkbox.closest('.preset-card')?.classList.toggle('on', checkbox.checked)
                  updateBtn()
                },
              }),
              h('div', { class: 'preset-card-body' },
                h('div', { class: 'preset-card-title' },
                  title,
                  item.status === 'installed' && badge(t('已入库'), 'ok'),
                  item.status === 'customized' && badge(t('同名自定义'), 'warn')),
                h('div', { class: 'preset-card-desc', 'data-tooltip': desc }, desc))),
            h('div', { class: 'preset-card-foot' },
              h('div', { class: 'preset-card-meta' },
                h('span', { class: 'mono preset-card-id', 'data-tooltip': item.id }, item.id),
                badge(presetSourceLabel(item), 'plain'),
                h('span', {}, tf('{n} 个文件', { n: full(item.fileCount) }))),
              button(t('预览'), { kind: 'small ghost', onclick: () => { void previewPresetSkillDialog(item) } })))
        })))
      }

      const searchBar = h('div', { class: 'preset-picker-bar' },
        searchBox(t('搜索预置 Skill（名称、ID、简介）'), (value) => { query = value; drawList() }))
      drawCats()
      drawDist()
      drawList()
      updateBtn()
      return {
        body: [
          h('p', { class: 'muted' }, t('精选官方开源办公 IM 联动（飞书/钉钉/企业微信）及 skills.sh 高星开源岗位 Skill，导入后可按场景包、全员或员工自选分发；已有同名 Skill 不会被覆盖。')),
          searchBar,
          catsHost,
          listHost,
          field(t('导入后的下发方式'), distHost),
        ],
        actions: [button(t('取消'), { onclick: () => close() }), importBtn],
      }
    },
  })
}

export async function renderDetail(ctx: SkillsPageContext, rawId: string): Promise<void> {
  const reqOpts: ApiRequestOptions | undefined = ctx.signal ? { signal: ctx.signal } : undefined
  const id = decodeURIComponent(rawId)
  const creating = id === 'new'
  const [skill, users] = await Promise.all([
    creating ? Promise.resolve(null) : api<SkillDetailItem>('GET', '/admin/api/skills/' + encodeURIComponent(id), undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
  ])
  if (ctx.signal?.aborted) return
  const writable = ctx.canWrite()
  const people = new Map(users.map(user => [user.id, user.name]))
  const draft: SkillDraft = skill
    ? { id: skill.id, title: skill.title, description: skill.description ?? '', distribution: skill.distribution, files: { ...skill.files } }
    : { id: '', title: '', description: '', distribution: 'optional', files: { 'SKILL.md': '' } }
  let current = 'SKILL.md'
  let touchedStarter = !creating
  let idEditedManually = !creating

  const host = h('div')
  const titleError = h('div', { class: 'error', role: 'alert' })
  const idError = h('div', { class: 'error', role: 'alert' })
  let titleInput: HTMLInputElement | null = null
  let idInput: HTMLInputElement | null = null
  const changed = (): void => { ctx.setDirty(true) }
  const save: HTMLButtonElement = button(creating ? t('新建') : t('保存'), {
    kind: 'primary',
    disabled: !writable,
    onclick: () => {
      void busy(save, async () => {
        const target = skill === null ? draft.id.trim() : skill.id
        let firstInvalid: HTMLInputElement | null = null
        if (setFieldError(titleInput, titleError, draft.title.trim() === '' ? t('请填写名称') : '')) firstInvalid ??= titleInput
        if (creating && setFieldError(idInput, idError, !SKILL_ID.test(target) ? t('Skill ID 只能包含小写字母、数字和 . _ -，且以字母或数字开头') : '')) firstInvalid ??= idInput
        if (firstInvalid) { firstInvalid.focus(); return }
        const saved = await api<SkillDetailItem>('PUT', '/admin/api/skills/' + encodeURIComponent(target), {
          title: draft.title.trim(),
          description: draft.description,
          distribution: draft.distribution,
          files: draft.files,
          ...(creating ? { createOnly: true } : {}),
        }).catch((error: unknown) => {
          if (!isApiError(error) || error.code !== 'skill_id_taken') throw error
          setFieldError(idInput, idError, error.message)
          idInput?.focus()
          return null
        })
        if (saved === null) return
        ctx.setDirty(false)
        toast(creating
          ? draft.distribution === 'everyone'
            ? t('已新建 Skill，在线设备将自动同步')
            : draft.distribution === 'profile'
              ? t('已新建 Skill，可在场景包的「插件、Skill 与 MCP」页签中引用下发')
              : t('已新建 Skill，员工可在客户端「设置 → 公司 Skill」中按需安装')
          : tf('已保存，当前版本 v{n}', { n: saved.version }))
        if (creating) location.hash = '#/skills/' + encodeURIComponent(saved.id)
        else void ctx.refresh()
      })
    },
  })
  const remove = (): void => {
    if (skill === null) return
    const targetSkill = skill
    void busy(null, async () => {
      const profiles = await api<ProfileRecord[]>('GET', '/admin/api/profiles')
      const copies = profiles.filter(profile => (profile.spec.skills ?? []).some(item => item.name === targetSkill.id))
      const text = copies.length > 0
        ? tf('删除后，所有引用此 Skill 的场景包将停止下发。以下场景包仍保留历史内嵌副本，如需彻底停用请单独移除：{profiles}', { profiles: copies.map(profile => profile.name).join('、') })
        : t('删除后，员工设备与引用此 Skill 的场景包将在下次同步时移除该 Skill')
      if (!await confirmAction({ title: tf('删除 Skill「{name}」？', { name: targetSkill.title }), text, confirmLabel: t('删除') })) return
      await api('DELETE', '/admin/api/skills/' + encodeURIComponent(targetSkill.id))
      ctx.setDirty(false)
      toast(t('已删除 Skill'))
      location.hash = '#/skills'
    })
  }
  const addFile = async (): Promise<void> => {
    const input = h('input', { autocomplete: 'off', placeholder: 'reference/checklist.md' })
    const error = h('div', { class: 'error', role: 'alert' })
    const path = await openDialog<string>({
      title: t('添加文件'),
      isDirty: () => input.value.trim() !== '',
      build: (close) => {
        const confirmBtn = button(t('添加'), {
          kind: 'primary',
          onclick: () => {
            const value = input.value.trim()
            if (!/^[\w./ -]{1,200}$/.test(value) || value.startsWith('/') || value.split('/').some(part => part === '' || part === '.' || part === '..')) {
              error.textContent = t('请填写 Skill 目录内的相对路径')
              input.focus()
              return
            }
            close(value)
          },
        })
        input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); confirmBtn.click() } })
        return {
          body: [field(t('文件路径'), input, t('SKILL.md 之外的参考文档，模型会在需要时查阅；填写相对路径'), error)],
          actions: [button(t('取消'), { onclick: () => close() }), confirmBtn],
        }
      },
    })
    if (path === undefined) return
    if (Object.hasOwn(draft.files, path)) { current = path; draw(); return }
    draft.files[path] = ''
    current = path
    changed()
    draw()
  }

  const importFiles = async (list: readonly File[], asSkillMd = false): Promise<void> => {
    const files = [...list]
    if (files.length === 0) return
    let added = 0
    let ignored = 0
    let importedSkillMd = false
    const skipped: string[] = []
    for (const file of files) {
      // Folder picks carry "root/sub/file"; the skill root is that first segment's child.
      const relative = asSkillMd ? 'SKILL.md' : file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name
      if (!asSkillMd && isIgnoredSkillPath(relative)) {
        ignored += 1
        continue
      }
      // ASCII-only is the protocol's rule for skill paths (the server refuses
      // anything else), so a Chinese folder name can only be skipped — say so.
      if (!isValidSkillRelativePath(relative)) {
        skipped.push((relative === '' ? file.name : relative) + ' ' + t('（路径只能包含字母、数字和 . _ - /，跳过）'))
        continue
      }
      if (file.size > MAX_SKILL_FILE_BYTES) { skipped.push(relative + ' ' + t('（超过 512 KB，跳过）')); continue }
      const text = await file.text()
      if (text.includes('\0')) { skipped.push(relative + ' ' + t('（二进制文件，跳过）')); continue }
      // Never drop edits silently: a path already in the editor stays as it is.
      // Exceptions: the untouched starter SKILL.md, and a deliberate single-file
      // SKILL.md import — replacing it is the point of both.
      const deliberateReplace = relative === 'SKILL.md' && (asSkillMd || !touchedStarter)
      if (Object.hasOwn(draft.files, relative) && !deliberateReplace) { skipped.push(relative + ' ' + t('（已存在，跳过）')); continue }
      draft.files[relative] = text
      if (relative === 'SKILL.md') importedSkillMd = true
      added += 1
    }
    if (added === 0) {
      toast(skipped.length === 0
        ? t('没有可导入的文件。Skill 文件必须是文本。')
        : tf('没有导入任何文件，跳过 {m} 个：', { m: skipped.length }) + skipped.slice(0, 3).join('、') + (skipped.length > 3 ? '…' : ''), 'bad')
      return
    }
    if (importedSkillMd) {
      touchedStarter = true
      current = 'SKILL.md'
      // Frontmatter carries the skill's identity: offer it for the fields still empty.
      const meta = parseSkillFrontmatter(draft.files['SKILL.md'])
      if (creating && typeof meta['name'] === 'string' && SKILL_ID.test(meta['name']) && (draft.id.trim() === '' || !SKILL_ID.test(draft.id))) draft.id = meta['name']
      if (draft.title.trim() === '') draft.title = meta['heading'] ?? meta['name'] ?? draft.title
      if (draft.description.trim() === '' && typeof meta['description'] === 'string') draft.description = meta['description'].slice(0, 500)
    } else {
      current = Object.keys(draft.files).sort()[0] ?? current
    }
    changed()
    draw()
    const summaryParts = [tf('已导入 {n} 个文件', { n: added })]
    if (ignored > 0) summaryParts.push(tf('已自动排除 {n} 个无关文件', { n: ignored }))
    if (skipped.length > 0) summaryParts.push(tf('跳过 {m} 个：', { m: skipped.length }) + skipped.slice(0, 3).join('、') + (skipped.length > 3 ? '…' : ''))
    toast(summaryParts.join('，'))
  }

  const pickImport = (directory: boolean): void => {
    if (directory) {
      selectDirectoryFiles(files => importFiles(files, false))
      return
    }
    const input = h('input', {
      type: 'file',
      accept: '.md,text/markdown',
      oncancel: () => { input.remove() },
      onchange: () => { input.remove(); void importFiles([...(input.files ?? [])], true) },
    })
    input.className = 'visually-hidden'
    document.body.append(input)
    input.click()
  }

  /**
   * Until someone edits SKILL.md, keep the starter in step with the ID and title.
   * The visible editor is updated in place: redrawing the form here would detach
   * the input being typed in and drop its focus on every keystroke.
   */
  const syncStarter = (): void => {
    if (touchedStarter) return
    draft.files['SKILL.md'] = SKILL_ID.test(draft.id) ? starter(draft.id, draft.title || draft.id) : ''
    if (current !== 'SKILL.md') return
    const editor = host.querySelector<HTMLTextAreaElement>('textarea.skill')
    if (editor !== null && editor.value !== draft.files['SKILL.md']) editor.value = draft.files['SKILL.md']
  }

  const draw = (): void => {
    titleInput = h('input', {
      value: draft.title,
      disabled: !writable,
      placeholder: t('例如：周报格式'),
      oninput: (event: Event) => {
        draft.title = (event.target as HTMLInputElement).value
        setFieldError(titleInput, titleError, '')
        if (creating && !idEditedManually) {
          const suggested = draft.title.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 64)
          if (SKILL_ID.test(suggested)) {
            draft.id = suggested
            if (idInput) idInput.value = suggested
            setFieldError(idInput, idError, '')
          }
        }
        syncStarter()
        changed()
      },
    })
    idInput = h('input', {
      class: 'mono',
      value: draft.id,
      disabled: !creating || !writable,
      placeholder: 'weekly-report',
      oninput: (event: Event) => {
        idEditedManually = true
        draft.id = (event.target as HTMLInputElement).value
        setFieldError(idInput, idError, '')
        syncStarter()
        changed()
      },
    })
    const sections: HTMLElement[] = [
      panel({
        title: t('基本信息'),
        body: [
          h('div', { class: 'field-row' },
            field(t('名称'), titleInput, null, titleError),
            field('Skill ID', idInput, creating ? t('员工电脑上的目录名称，创建后不可修改') : null, idError)),
          field(t('一句话介绍'), h('input', {
            value: draft.description,
            disabled: !writable,
            placeholder: t('员工在客户端中看到的简介'),
            oninput: (event: Event) => { draft.description = (event.target as HTMLInputElement).value; changed() },
          })),
          field(t('下发方式'), h('div', { class: 'checks two' }, DISTRIBUTION_KEYS.map((value) => {
            const item = DISTRIBUTION[value]
            return h('label', { class: 'check' + (draft.distribution === value ? ' on' : '') },
              h('input', { type: 'radio', name: 'distribution', value, checked: draft.distribution === value, disabled: !writable, onchange: () => { draft.distribution = value; changed(); draw() } }),
              h('div', {}, h('div', { class: 'check-title' }, item.label), h('div', { class: 'check-desc' }, item.help)))
          }))),
        ],
      }),
      panel({
        title: t('文件'),
        description: t('必须包含 SKILL.md，可按需附带参考文档供模型查阅'),
        actions: writable ? [
          button(t('导入文件夹'), { kind: 'small', iconName: 'upload', onclick: () => pickImport(true) }),
          button(t('导入 SKILL.md'), { kind: 'small', iconName: 'upload', onclick: () => pickImport(false) }),
          button(t('添加文件'), { kind: 'small', iconName: 'plus', onclick: () => { void addFile() } }),
        ] : [],
        body: h('div', { class: 'file-editor' },
          h('div', { class: 'file-list', role: 'tablist' }, Object.keys(draft.files).sort((a, b) => (a === 'SKILL.md' ? -1 : b === 'SKILL.md' ? 1 : a.localeCompare(b))).map(path => h('button', {
            type: 'button', role: 'tab', class: 'file-tab' + (path === current ? ' active' : ''), 'aria-selected': path === current ? 'true' : 'false',
            onclick: () => { current = path; draw() },
          }, path))),
          h('div', { class: 'file-body' },
            h('div', { class: 'subsection-head' }, h('span', { class: 'mono' }, current),
              writable && current !== 'SKILL.md' && button(t('删除文件'), { kind: 'small ghost', onclick: () => { draft.files = Object.fromEntries(Object.entries(draft.files).filter(([path]) => path !== current)); current = 'SKILL.md'; changed(); draw() } })),
            h('textarea', {
              class: 'skill tall',
              disabled: !writable,
              spellcheck: 'false',
              'aria-label': current,
              value: draft.files[current] ?? '',
              placeholder: creating && current === 'SKILL.md' ? t('填写 Skill ID 后将自动生成起始模板') : '',
              oninput: (event: Event) => {
                draft.files[current] = (event.target as HTMLTextAreaElement).value
                if (current === 'SKILL.md') touchedStarter = true
                changed()
              },
            }))),
      }),
    ]
    if (skill !== null && skill.distribution === 'optional') {
      sections.push(panel({
        title: tf('已安装的员工（{n}）', { n: skill.subscriberIds.length }),
        body: skill.subscriberIds.length === 0
          ? h('p', { class: 'muted' }, t('暂无人安装。员工可在客户端「设置 → 公司 Skill」中按需安装'))
          : h('div', { class: 'state-chips' }, skill.subscriberIds.map(userId => h('a', { class: 'chip', href: '#/members/' + encodeURIComponent(userId) }, people.get(userId) ?? userId))),
      }))
    }
    sections.push(h('div', { class: 'form-actions' },
      writable && skill !== null && button(t('删除 Skill'), { kind: 'danger ghost', onclick: remove }),
      h('span', { class: 'spacer' }),
      skill !== null && h('span', { class: 'faint' }, tf('v{n} 更新于 ', { n: skill.version }), timeCell(skill.updatedAt)),
      save))
    host.replaceChildren(...sections)
  }
  draw()

  const pageTitle = skill === null ? t('新建 Skill') : skill.title
  ctx.render([{ label: t('Skill 库'), href: '#/skills' }, { label: pageTitle }], [
    pageHead({
      title: pageTitle,
      badges: skill !== null ? [badge(DISTRIBUTION[skill.distribution].label, 'plain')] : [],
    }),
    host,
  ])
}
