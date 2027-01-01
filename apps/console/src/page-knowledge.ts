// Enterprise knowledge base management console: spaces, documents, safe preview, permissions, settings, and submissions.
import { t, tf } from './i18n.ts'
import { api } from './api.ts'
import { bytes, full, meter } from './format.ts'
import {
  badge, button, callout, empty, h, icon, pageHead, panel, searchBox, select,
  table, tabs, timeCell, type Child,
} from './ui.ts'
import type { ProfileRecord } from './types.ts'
import { renderDocumentsTab } from './knowledge/detail-documents.ts'
import { renderPermissionsOrSettingsTab } from './knowledge/detail-tabs.ts'
import {
  buildDirectoryTree,
  directoryBreadcrumbs,
  fileTypeIconName,
  suggestSpaceSlug,
} from './knowledge/helpers.ts'
import {
  openCreateSpaceDialog,
  openPreviewDrawer,
  openQuotaDialog,
  openReviewDialog,
  openSubmissionDetailDialog,
} from './knowledge/preview-and-dialogs.ts'
import type {
  BreadcrumbItem,
  DirectoryBreadcrumb,
  DirectoryTree,
  DirectoryTreeNode,
  KbDocumentDetail,
  KbDocumentSummary,
  KbDocumentVersion,
  KbOrgPickerResponse,
  KbPermissionLevel,
  KbPermissionRule,
  KbQuotaInfo,
  KbSpaceDetail,
  KbSpaceSummary,
  KbSpaceType,
  KbStorageVolume,
  KbSubmissionRecord,
  KbSubmissionsResponse,
  KbSyncPolicy,
  KbTargetType,
  KnowledgeMe,
  KnowledgeRouteContext,
} from './knowledge/types.ts'

export {
  buildDirectoryTree,
  directoryBreadcrumbs,
  fileTypeIconName,
  suggestSpaceSlug,
  type BreadcrumbItem,
  type DirectoryBreadcrumb,
  type DirectoryTree,
  type DirectoryTreeNode,
  type KbDocumentDetail,
  type KbDocumentSummary,
  type KbDocumentVersion,
  type KbPermissionLevel,
  type KbPermissionRule,
  type KbQuotaInfo,
  type KbSpaceDetail,
  type KbSpaceSummary,
  type KbSpaceType,
  type KbStorageVolume,
  type KbSubmissionRecord,
  type KbSyncPolicy,
  type KbTargetType,
  type KnowledgeMe,
  type KnowledgeRouteContext,
}

export async function renderList(ctx: KnowledgeRouteContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const isSecadminOnly = ctx.me.role === 'secadmin'
  const view = !isSecadminOnly && ctx.query.get('view') === 'submissions' ? 'submissions' : 'spaces'
  const statusFilter = ctx.query.get('status') ?? 'pending'
  const [quota, spaces, subRes] = await Promise.all([
    api<KbQuotaInfo>('GET', '/admin/api/kb/quota', undefined, reqOpts),
    api<KbSpaceSummary[]>('GET', '/admin/api/kb/spaces?includeArchived=1', undefined, reqOpts),
    view === 'submissions'
      ? api<KbSubmissionsResponse>('GET', '/admin/api/kb/submissions' + (statusFilter !== 'all' ? '?status=' + encodeURIComponent(statusFilter) : ''), undefined, reqOpts)
      : Promise.resolve<KbSubmissionsResponse>({ submissions: [] }),
  ])
  if (ctx.signal?.aborted) return
  const writable = ctx.canManageKbGlobal()
  const canCreateSpace = ctx.canCreateKbSpace()
  const canEditQuota = ctx.canManageSystem()
  const managedSpaceSet = new Set(ctx.me.capabilities?.managedSpaceIds ?? [])
  const volume = quota.storageVolume ?? null
  const pendingCount = view === 'submissions' && statusFilter === 'pending'
    ? (subRes.submissions ?? []).length
    : (ctx.counts?.kbPendingSubmissions ?? 0)

  const listTabs = isSecadminOnly
    ? null
    : tabs([
      { id: 'spaces', label: t('知识库列表'), href: '#/knowledge' },
      { id: 'submissions', label: t('员工共享审核'), href: '#/knowledge?view=submissions', warnCount: pendingCount },
    ], view)

  const quotaStrip = h('section', { class: 'kb-quota-strip', 'aria-label': t('存储配额与去重占用') },
    h('div', { class: 'kb-quota-strip-head' },
      h('span', { class: 'kb-quota-strip-label' }, t('存储配额')),
      h('div', { class: 'kb-quota-bar' }, meter(quota.physicalUsedBytes, quota.quotaBytes))),
    h('div', { class: 'kb-quota-strip-metrics' },
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('物理去重占用')),
        h('span', { class: 'kb-quota-metric-value num' }, `${bytes(quota.physicalUsedBytes)} / ${bytes(quota.quotaBytes)}`)),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('活跃文档逻辑大小')),
        h('span', { class: 'kb-quota-metric-value num' }, bytes(quota.logicalActiveBytes))),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('单文件上限')),
        h('span', { class: 'kb-quota-metric-value num' }, bytes(quota.maxFileBytes))),
      quota.autoSyncMaxFileBytes !== undefined && h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('自动同步单文件上限')),
        h('span', { class: 'kb-quota-metric-value num' }, bytes(quota.autoSyncMaxFileBytes))),
      volume && h('div', { class: 'kb-quota-metric', 'data-tooltip': volume.path },
        h('span', { class: 'kb-quota-metric-label' }, t('挂载卷余量')),
        h('span', { class: 'kb-quota-metric-value num' }, `${bytes(volume.freeBytes)} / ${bytes(volume.totalBytes)}`))),
    canEditQuota && h('div', { class: 'kb-quota-strip-action' },
      button(t('调整配额'), { kind: 'small ghost', onclick: () => openQuotaDialog(quota, () => { void ctx.refresh() }) })))

  let mainPanel: HTMLElement
  if (view === 'spaces') {
    let spaceSearch = ''
    let spaceTypeFilter = 'all'
    const tableHost = h('div')
    const countLabel = h('span', { class: 'result' })
    const typeFilterOptions: ReadonlyArray<readonly [string, string]> = [
      ['all', t('全部')],
      ['department', t('部门知识库')],
      ['project', t('项目知识库')],
    ]
    const typeFilterBtns = typeFilterOptions.map(([value, label]) => h('button', {
      type: 'button',
      class: value === 'all' ? 'active' : null,
      'aria-pressed': value === 'all' ? 'true' : 'false',
      'data-space-type-filter': value,
      onclick: () => {
        if (spaceTypeFilter === value) return
        spaceTypeFilter = value
        for (const btn of typeFilterBtns) {
          const active = btn.getAttribute('data-space-type-filter') === spaceTypeFilter
          btn.classList.toggle('active', active)
          btn.setAttribute('aria-pressed', active ? 'true' : 'false')
        }
        renderSpaces()
      },
    }, label))
    const renderSpaces = () => {
      const q = spaceSearch.trim().toLowerCase()
      const filtered = spaces.filter((s) => {
        const type = s.spaceType === 'project' ? 'project' : 'department'
        if (spaceTypeFilter !== 'all' && type !== spaceTypeFilter) return false
        if (q === '') return true
        return s.name.toLowerCase().includes(q)
          || s.slug.toLowerCase().includes(q)
          || (s.description ?? '').toLowerCase().includes(q)
      })
      countLabel.textContent = tf('{n} 个知识库', { n: filtered.length })
      tableHost.replaceChildren(table([
        { label: t('知识库名称'), cell: (space) => {
          const subText = space.description ? `${space.slug} · ${space.description}` : space.slug
          return h('div', { class: 'kb-space-cell' },
            h('span', { class: 'kb-space-icon' }, icon('folder')),
            h('div', { class: 'kb-space-meta' },
              h('a', { class: 'cell-title', href: '#/knowledge/' + encodeURIComponent(space.id) }, space.name),
              h('div', { class: 'cell-sub kb-space-sub', 'data-tooltip': subText },
                h('span', { class: 'mono' }, space.slug),
                space.description ? [' · ', space.description] : null)))
        } },
        { label: t('知识库类型'), cell: (space) => badge(space.spaceType === 'project' ? t('项目知识库') : t('部门知识库'), space.spaceType === 'project' ? 'accent plain' : 'plain') },
        { label: t('同步策略'), cell: (space) => badge(space.syncPolicy === 'auto' ? t('自动同步') : t('员工自选'), space.syncPolicy === 'auto' ? 'accent plain' : 'plain') },
        { label: t('文件数'), className: 'right num', cell: (space) => full(space.fileCount) },
        { label: t('逻辑容量'), className: 'right num', cell: (space) => space.quotaBytes ? `${bytes(space.logicalBytes)} / ${bytes(space.quotaBytes)}` : bytes(space.logicalBytes) },
        { label: t('触达人数'), className: 'right num', cell: (space) => tf('{n} 人', { n: full(space.reachCount) }) },
        { label: t('状态'), cell: (space) => space.archivedAt !== null ? badge(t('已归档'), 'plain') : badge(t('启用中'), 'ok plain') },
        { label: t('更新时间'), cell: (space) => timeCell(space.updatedAt) },
        { label: '', className: 'right', cell: (space) => h('div', { class: 'row-actions' },
          h('a', { class: 'btn small ghost', href: '#/knowledge/' + encodeURIComponent(space.id) }, t('管理')),
          h('span', { class: 'row-chevron' }, icon('chevron'))) },
      ], filtered, {
        onRow: (space) => { location.hash = '#/knowledge/' + encodeURIComponent(space.id) },
        emptyState: spaces.length === 0
          ? empty({
            iconName: 'folder',
            title: t('还没有知识库'),
            text: t('创建知识库后，可上传企业文档并按部门、成员或场景包受控分发'),
            action: canCreateSpace && button(t('新建知识库'), { kind: 'primary', iconName: 'plus', onclick: () => openCreateSpaceDialog((created) => { location.hash = '#/knowledge/' + encodeURIComponent(created.id) }, spaces.map(s => s.slug)) }),
          })
          : empty({
            iconName: 'search',
            title: t('没有匹配的知识库'),
            text: t('调整筛选条件或搜索关键词后再试'),
          }),
      }) as Node)
    }
    renderSpaces()
    mainPanel = panel({
      title: t('知识库列表'),
      flush: true,
      body: [
        spaces.length > 0 && h('div', { class: 'toolbar' },
          h('div', { class: 'segmented small', role: 'group', 'aria-label': t('知识库类型筛选') }, ...typeFilterBtns),
          spaces.length > 3 && searchBox(t('搜索知识库（名称、标识、简介）'), (val) => { spaceSearch = val; renderSpaces() }),
          h('span', { class: 'spacer' }),
          countLabel),
        tableHost,
      ],
    })
  } else {
    const statusSel = select([
      ['pending', t('待审核')],
      ['approved', t('已通过')],
      ['rejected', t('已驳回')],
      ['all', t('全部状态')],
    ], statusFilter, (val) => { location.hash = '#/knowledge?view=submissions&status=' + encodeURIComponent(val) }, t('状态筛选'), 'small')
    const statusLabel: Record<string, readonly [string, string]> = {
      pending: [t('待审核'), 'warn plain'],
      approved: [t('已通过'), 'ok plain'],
      rejected: [t('已驳回'), 'bad plain'],
    }
    mainPanel = panel({
      title: t('员工共享审核'),
      actions: [statusSel],
      flush: true,
      body: table([
        { label: t('标题 / 路径'), cell: (sub) => h('div', {},
          h('div', { class: 'cell-title' }, sub.title),
          h('div', { class: 'cell-sub mono' }, sub.relPath)) },
        { label: t('目标知识库'), cell: (sub) => sub.spaceName ?? sub.spaceId },
        { label: t('提交人'), cell: (sub) => sub.userName ?? sub.userId },
        { label: t('大小'), cell: (sub) => bytes(sub.sizeBytes) },
        { label: t('状态'), cell: (sub) => {
          const [text, tone] = statusLabel[sub.status] ?? [sub.status, 'plain']
          return badge(text, tone)
        } },
        { label: t('提交时间'), cell: (sub) => timeCell(Date.parse(sub.createdAt)) },
        { label: '', className: 'right', cell: (sub) => h('div', { class: 'kb-row-actions' },
          button(t('预览'), { kind: 'small ghost', onclick: () => openPreviewDrawer({
            title: sub.title,
            relPath: sub.relPath,
            sizeBytes: sub.sizeBytes,
            mimeType: sub.mimeType,
            previewUrl: '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/preview',
            downloadUrl: '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/download',
          }) }),
          (sub.note || sub.reviewNote || sub.reviewedAt) && button(t('审核信息'), { kind: 'small ghost', onclick: () => openSubmissionDetailDialog(sub) }),
          (writable || (ctx.me.role !== 'auditor' && managedSpaceSet.has(sub.spaceId))) && sub.status === 'pending' && button(t('审核'), { kind: 'small primary', onclick: () => openReviewDialog(sub, () => { void ctx.refresh() }) })) },
      ], subRes.submissions ?? [], {
        emptyState: empty({ iconName: 'checkCircle', title: t('暂无匹配投稿'), text: t('员工从客户端右键共享的产出物会进入此列表等待审核') }),
      }),
    })
  }

  ctx.render([{ label: t('知识库') }], [
    pageHead({
      title: t('知识库'),
      actions: [
        canCreateSpace && (view === 'submissions' || spaces.length > 0) && button(t('新建知识库'), { kind: 'primary', iconName: 'plus', onclick: () => openCreateSpaceDialog((created) => { location.hash = '#/knowledge/' + encodeURIComponent(created.id) }, spaces.map(s => s.slug)) }),
      ].filter(Boolean),
    }),
    listTabs,
    quotaStrip,
    volume?.warning && callout('warn', tf('知识库存储挂载卷剩余空间偏低（剩余 {free} / 总计 {total}，路径 {path}），请及时扩容或清理过期文件', { free: bytes(volume.freeBytes), total: bytes(volume.totalBytes), path: volume.path })),
    mainPanel,
  ].filter(Boolean))
}

export async function renderDetail(ctx: KnowledgeRouteContext, spaceId: string, rawTab = 'documents'): Promise<void> {
  const isSecadminOnly = ctx.me.role === 'secadmin'
  const tab = rawTab === 'permissions' || rawTab === 'settings'
    ? rawTab
    : (isSecadminOnly ? 'permissions' : 'documents')
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [space, docs, allSpaces, orgPicker, allProfiles, quota] = await Promise.all([
    api<KbSpaceDetail>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId), undefined, reqOpts),
    tab === 'documents' && !isSecadminOnly
      ? api<KbDocumentSummary[]>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId) + '/documents', undefined, reqOpts)
      : Promise.resolve<KbDocumentSummary[]>([]),
    tab === 'documents' && !isSecadminOnly
      ? api<KbSpaceSummary[]>('GET', '/admin/api/kb/spaces?includeArchived=1', undefined, reqOpts).catch((): KbSpaceSummary[] => [])
      : Promise.resolve<KbSpaceSummary[]>([]),
    tab === 'permissions'
      ? api<KbOrgPickerResponse>('GET', '/admin/api/kb/org-picker', undefined, reqOpts).catch((): KbOrgPickerResponse => ({ departments: [], users: [], allowTenant: false, crossDeptAllowed: false }))
      : Promise.resolve<KbOrgPickerResponse>({ departments: [], users: [], allowTenant: true, crossDeptAllowed: true }),
    tab === 'permissions' && !ctx.isKbManagerOnly()
      ? api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts).catch((): ProfileRecord[] => [])
      : Promise.resolve<ProfileRecord[]>([]),
    (tab === 'documents' && !isSecadminOnly) || tab === 'settings'
      ? api<KbQuotaInfo>('GET', '/admin/api/kb/quota', undefined, reqOpts).catch((): KbQuotaInfo | null => null)
      : Promise.resolve<KbQuotaInfo | null>(null),
  ])
  const departments = orgPicker.departments ?? []
  const users = orgPicker.users ?? []
  const pickerServiceAccounts = orgPicker.serviceAccounts ?? []
  const isAuditor = ctx.me.role === 'auditor'
  const canEditContent = !isAuditor && (ctx.canManageKbGlobal() || space.canManage === true) && space.archivedAt === null
  const canEditPerms = !isAuditor && (ctx.canManageSecurity() || space.canManage === true || space.canManagePermissions === true) && space.archivedAt === null
  const canDelegateManagers = !isAuditor && (ctx.canManageSecurity() || space.canDelegateManagers === true) && space.archivedAt === null
  const canArchiveRestore = !isAuditor && (ctx.canManageKbGlobal() || space.canManage === true)
  const writable = canEditContent
  const scope = '#/knowledge/' + encodeURIComponent(space.id)

  const navTabs = tabs([
    ...(!isSecadminOnly ? [{ id: 'documents', label: t('文档管理'), href: scope + '/documents', count: space.fileCount }] : []),
    { id: 'permissions', label: t('访问与维护权限'), href: scope + '/permissions' },
    { id: 'settings', label: t('知识库设置'), href: scope + '/settings' },
  ], tab)

  const body: Child = tab === 'documents'
    ? renderDocumentsTab({ ctx, space, docs, allSpaces, writable, ...(quota !== null ? { maxFileBytes: quota.maxFileBytes } : {}) })
    : renderPermissionsOrSettingsTab({
        ctx,
        space,
        tab,
        departments,
        users,
        pickerServiceAccounts,
        allProfiles,
        orgPicker,
        canEditPerms,
        canDelegateManagers,
        canArchiveRestore,
        canEditContent,
        ...(quota !== null ? { quota } : {}),
      })

  ctx.render([{ label: t('知识库'), href: '#/knowledge' }, { label: space.name }], [
    pageHead({
      title: space.name,
      badges: [
        badge(space.spaceType === 'project' ? t('项目知识库') : t('部门知识库'), space.spaceType === 'project' ? 'accent plain' : 'plain'),
        badge(space.slug, 'plain'),
        badge(space.syncPolicy === 'auto' ? t('自动同步') : t('员工自选'), space.syncPolicy === 'auto' ? 'accent plain' : 'plain'),
        space.archivedAt !== null && badge(t('已归档'), 'warn plain'),
      ].filter(Boolean),
    }),
    navTabs,
    body,
  ])
}
