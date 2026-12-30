import { api, errorMessage, queueDiagnosticMeta, runStatusMeta, scheduleKindLabel } from './api.ts'
import { t, tf } from './i18n.ts'
import { assignTargetProfilesDialog } from './page-profiles.ts'
import {
  badge, busy, button, callout, confirmAction, empty, executionResourcesNavTabs, field, h, openDialog, pageHead, panel, readOnlyBanner, select, setFieldError, skeletonList, table, timeCell, timestamp, toast,
} from './ui.ts'
import type {
  ConsoleContext,
  ConsoleUserRecord,
  DepartmentRecord,
  ServiceAccountRecord,
  ServiceAccountSummaryResponse,
} from './types.ts'

const ATTR_KEY_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/

function formatAttributesLines(attrs: Record<string, string> | undefined): string {
  if (!attrs) return ''
  return Object.entries(attrs).map(([k, v]) => `${k}=${v}`).join('\n')
}

function parseAttributesLines(raw: string): { ok: true; value: Record<string, string> } | { ok: false; message: string } {
  const out: Record<string, string> = {}
  const lines = raw.split(/\r?\n/u)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') continue
    const eq = line.indexOf('=')
    if (eq <= 0) {
      return { ok: false, message: t('每行须为 key=value 格式，例如 cost_center=FIN-01') }
    }
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (!ATTR_KEY_RE.test(key)) {
      return { ok: false, message: tf('属性名「{key}」格式无效，须以字母开头且仅含字母、数字及 . _ -', { key }) }
    }
    if (val.length > 256) {
      return { ok: false, message: tf('属性「{key}」的值不能超过 256 个字符', { key }) }
    }
    out[key] = val
  }
  return { ok: true, value: out }
}

function kbPermBadge(permission: 'read' | 'maintain' | 'manage'): HTMLSpanElement {
  if (permission === 'manage') return badge(t('空间管理员'), 'accent')
  if (permission === 'maintain') return badge(t('维护权限'), 'ok')
  return badge(t('访问权限'), 'plain')
}

function isMissingDept(row: { department_id?: string | null; departmentId?: string | null; departmentName?: string | null; departmentMissing?: boolean }): boolean {
  const deptId = row.department_id !== undefined ? row.department_id : (row.departmentId ?? null)
  return row.departmentMissing === true
    || (deptId !== null && deptId !== '' && (row.departmentName ?? null) === null)
}

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canEdit = ctx.canManageSystem()

  const [accounts, humans, departments] = await Promise.all([
    api<ServiceAccountRecord[]>('GET', '/admin/api/service-accounts', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch(() => [] as ConsoleUserRecord[]),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch(() => [] as DepartmentRecord[]),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const activeHumans = humans.filter((u) => u.status === 'active' && u.role !== 'secadmin' && u.role !== 'auditor')
  const activeHumanIds = new Set(activeHumans.map((u) => u.id))
  const baseHumanOptions: Array<[string, string]> = activeHumans.map((u) => [u.id, u.email ? `${u.name} (${u.email})` : u.name])
  const deptOptions: Array<[string, string]> = [['', t('不限定部门')], ...departments.map((d): [string, string] => [d.id, d.name])]

  const buildOwnerOptions = (currentOwnerId: string | null, currentOwnerName: string | null): Array<[string, string]> => {
    const opts: Array<[string, string]> = [...baseHumanOptions]
    if (currentOwnerId && !activeHumanIds.has(currentOwnerId)) {
      opts.unshift([currentOwnerId, tf('{name}（已停用，请重新选择）', { name: currentOwnerName ?? currentOwnerId })])
    }
    return opts
  }

  const openDetailDrawer = (account: ServiceAccountRecord): void => {
    const bodyHost = h('div', { class: 'svc-drawer-body' }, skeletonList(4))
    const renderSummary = (summary: ServiceAccountSummaryResponse, closeDrawer: (v?: unknown) => void): void => {
      const diag = queueDiagnosticMeta(summary.dispatch)
      const attrEntries = Object.entries(summary.account.attributes ?? {})
      const capBlock = (label: string, items: readonly string[]) => h('div', { class: 'svc-cap-row' },
        h('div', { class: 'svc-cap-label' }, label),
        items.length > 0
          ? h('div', { class: 'title-line' }, items.map((item) => badge(item, 'plain')))
          : h('span', { class: 'cell-sub' }, t('无')))

      bodyHost.replaceChildren(
        h('dl', { class: 'props' },
          h('dt', {}, t('账号 ID')), h('dd', { class: 'mono' }, summary.account.id),
          h('dt', {}, t('状态')), h('dd', {}, summary.account.status === 'active' ? badge(t('启用中'), 'ok') : badge(t('已停用'), 'plain')),
          h('dt', {}, t('所属部门')),
          h('dd', {}, isMissingDept(summary.account)
            ? h('div', { class: 'title-line' },
              badge(t('部门绑定已失效'), 'bad'),
              h('span', { class: 'cell-sub mono' }, summary.account.department_id ?? ''))
            : (summary.account.departmentName ?? t('全组织'))),
          h('dt', {}, t('责任人')), h('dd', {}, summary.account.owner_user_id
            ? h('a', { href: `#/members/${encodeURIComponent(summary.account.owner_user_id)}`, onclick: () => closeDrawer() }, summary.account.ownerName ?? summary.account.owner_user_id)
            : '—'),
          ...(attrEntries.length > 0
            ? [
                h('dt', {}, t('扩展属性')),
                h('dd', {}, h('div', { class: 'title-line' }, attrEntries.map(([k, v]) => badge(`${k}=${v}`, 'plain')))),
              ]
            : [])),
        panel({
          title: t('可用执行节点'),
          actions: [h('a', { class: 'btn small ghost', href: '#/runners', onclick: () => closeDrawer() }, t('管理节点'))],
          body: [
            callout(diag.tone === 'ok' ? 'info' : diag.tone, diag.detail),
            summary.runners.length > 0
              ? h('div', { class: 'svc-runner-list' }, summary.runners.map((r) => h('div', { class: 'svc-runner-item' },
                h('div', { class: 'title-line' },
                  h('span', { class: 'cell-title' }, r.name),
                  r.status === 'disabled'
                    ? badge(t('已停用'), 'warn')
                    : r.online
                      ? badge(t('在线'), 'ok')
                      : badge(t('离线'), 'warn'),
                  badge(r.departmentName ?? t('全组织共享'), 'plain')),
                h('div', { class: 'cell-sub' }, r.labels.length > 0 ? r.labels.join(', ') : t('无标签')))))
              : null,
          ].filter(Boolean),
        }),
        panel({
          title: t('生效场景包与能力快照'),
          actions: canEdit
            ? [button(t('调整场景包'), {
              kind: 'small',
              onclick: () => {
                closeDrawer()
                void assignTargetProfilesDialog(ctx, {
                  targetType: 'user',
                  targetId: account.id,
                  targetName: account.name,
                })
              },
            })]
            : [],
          body: [
            summary.effectiveProfiles.length > 0
              ? h('div', { class: 'svc-profile-list' }, summary.effectiveProfiles.map((p) => h('div', { class: 'title-line' },
                h('a', { href: `#/profiles/${encodeURIComponent(p.id)}`, onclick: () => closeDrawer() }, p.name),
                badge(
                  p.sourceType === 'tenant'
                    ? t('全员')
                    : p.sourceType === 'user'
                      ? t('直接分配')
                      : tf('部门：{name}', { name: p.sourceName ?? '' }),
                  'plain',
                ))))
              : callout('warn', canEdit
                ? t('尚未匹配任何场景包，该服务账号暂无可用模型或能力；请点击「调整场景包」为其绑定场景包。')
                : t('尚未匹配任何场景包，该服务账号暂无可用模型或能力；请联系系统管理员为其绑定场景包。')),
            capBlock(t('可用模型'), summary.capabilities.models),
            capBlock(t('可用代理 MCP'), summary.capabilities.mcps),
            capBlock(t('可用 Skill'), summary.capabilities.skills),
          ],
        }),
        panel({
          title: t('授权知识空间'),
          actions: [h('a', { class: 'btn small ghost', href: '#/knowledge', onclick: () => closeDrawer() }, t('前往知识库'))],
          body: summary.kbSpaces.length > 0
            ? h('div', { class: 'svc-kb-list' }, summary.kbSpaces.map((sp) => h('div', { class: 'svc-kb-item' },
              h('a', { href: `#/knowledge/${encodeURIComponent(sp.id)}/permissions`, onclick: () => closeDrawer() }, sp.name),
              kbPermBadge(sp.permission))))
            : h('p', { class: 'cell-sub' }, t('当前无可访问的知识空间；如需将定时任务产出归档至知识库，请在对应知识空间的「维护权限」中勾选该服务账号。')),
        }),
        panel({
          title: t('关联定时任务'),
          actions: canEdit && summary.account.status === 'active'
            ? [h('a', { class: 'btn small', href: `#/schedules?newFor=${encodeURIComponent(account.id)}`, onclick: () => closeDrawer() }, t('新建定时任务'))]
            : [],
          body: summary.jobs.length > 0
            ? h('div', { class: 'svc-job-list' }, summary.jobs.map((job) => {
              const statusMeta = job.lastRunStatus ? runStatusMeta(job.lastRunStatus) : null
              return h('div', { class: 'svc-job-item' },
                h('div', { class: 'title-line' },
                  h('a', { href: `#/schedules?owner=${encodeURIComponent(account.id)}`, onclick: () => closeDrawer() }, job.name),
                  badge(job.enabled ? t('已启用') : t('已暂停'), job.enabled ? 'ok' : 'plain'),
                  statusMeta ? badge(statusMeta.label, statusMeta.tone) : null),
                h('div', { class: 'cell-sub mono' }, `${scheduleKindLabel(job.scheduleKind)} · ${job.scheduleExpr}${job.nextRunAt ? ' · ' + timestamp(job.nextRunAt, job.timeZone) : ''}`))
            }))
            : h('p', { class: 'cell-sub' }, t('该服务账号尚未绑定任何定时任务。')),
        }),
      )
    }

    void openDialog({
      title: tf('服务账号详情：{name}', { name: account.name }),
      drawer: true,
      build: (closeDrawer) => {
        void api<ServiceAccountSummaryResponse>('GET', `/admin/api/service-accounts/${encodeURIComponent(account.id)}/summary`, undefined, reqOpts)
          .then((summary) => {
            if (!ctx.signal?.aborted) renderSummary(summary, closeDrawer)
          }, (err: unknown) => {
            if (!ctx.signal?.aborted) bodyHost.replaceChildren(callout('bad', errorMessage(err)))
          })
        return {
          body: [bodyHost],
          actions: [
            ...(canEdit
              ? [
                  button(t('编辑'), { onclick: () => { closeDrawer(); openEditor(account) } }),
                  button(t('移交责任人'), { onclick: () => { closeDrawer(); openTransfer(account) } }),
                ]
              : []),
            ...(ctx.canViewAudit()
              ? [h('a', { class: 'btn ghost', href: `#/audit?q=${encodeURIComponent(account.id)}&days=`, onclick: () => closeDrawer() }, t('查看审计日志'))]
              : []),
            button(t('关闭'), { kind: 'primary', autofocus: true, onclick: () => closeDrawer() }),
          ],
        }
      },
    })
  }

  const openEditor = (existing?: ServiceAccountRecord): void => {
    const isCreate = existing === undefined
    const initialName = existing?.name ?? ''
    const initialOwnerId = existing?.owner_user_id ?? (activeHumans[0]?.id ?? '')
    const initialDeptId = existing?.department_id ?? ''
    const missingDept = existing !== undefined && isMissingDept(existing)
    const initialAttrsText = formatAttributesLines(existing?.attributes)
    let ownerId = initialOwnerId
    let deptId = initialDeptId
    const ownerOptions = buildOwnerOptions(existing?.owner_user_id ?? null, existing?.ownerName ?? null)
    const editorDeptOptions: Array<[string, string]> = missingDept && existing?.department_id
      ? [[existing.department_id, tf('{id}（部门已删除，请重新选择）', { id: existing.department_id })], ...deptOptions]
      : deptOptions
    const noActiveHumans = activeHumans.length === 0

    const nameErr = h('div', { class: 'error', role: 'alert' })
    const ownerErr = h('div', { class: 'error', role: 'alert' })
    const deptErr = h('div', { class: 'error', role: 'alert' })
    const attrsErr = h('div', { class: 'error', role: 'alert' })
    const nameInput = h('input', {
      type: 'text',
      value: initialName,
      placeholder: t('例如：财务报表机器人'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(nameInput, nameErr, '') },
    })
    const attrsInput = h('textarea', {
      rows: '3',
      value: initialAttrsText,
      placeholder: t('每行一条 key=value，例如 cost_center=FIN-01'),
      oninput: () => { setFieldError(attrsInput, attrsErr, '') },
    })
    const ownerSelect = select(ownerOptions, ownerId, (val) => {
      ownerId = val
      setFieldError(ownerSelect, ownerErr, '')
    }, t('责任人'))
    const deptSelect = select(editorDeptOptions, deptId, (val) => {
      deptId = val
      setFieldError(deptSelect, deptErr, '')
    }, t('所属部门'))

    const advancedAttrs = h('details', { class: 'schedule-advanced', ...(initialAttrsText !== '' ? { open: '' } : {}) },
      h('summary', { class: 'schedule-advanced-summary' }, t('高级选项：扩展属性（可选）')),
      h('div', { class: 'schedule-advanced-body' },
        field(t('扩展属性'), attrsInput, t('可供代理 MCP 身份头模板通过 {{ user.attr.<key> }} 引用'), attrsErr)))

    void openDialog({
      title: isCreate ? t('新建服务账号') : t('编辑服务账号'),
      compact: true,
      isDirty: () => nameInput.value !== initialName
        || ownerId !== initialOwnerId
        || deptId !== initialDeptId
        || attrsInput.value !== initialAttrsText,
      build: (close) => ({
        body: [
          noActiveHumans ? callout('warn', t('暂无在职成员，请先在「成员与身份」创建或启用成员')) : null,
          missingDept ? callout('warn', tf('该服务账号原所属部门（{id}）已被删除，请重新选择有效部门或调整为不限定部门。', { id: existing?.department_id ?? '' })) : null,
          field(t('账号名称'), nameInput, t('服务账号仅用于自动化任务执行，无法登录客户端或控制台'), nameErr),
          field(
            t('责任人'),
            ownerSelect,
            t('责任人离职或停用后，该服务账号及关联定时任务将自动暂停'),
            ownerErr,
          ),
          field(t('所属部门'), deptSelect, null, deptErr),
          advancedAttrs,
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            disabled: noActiveHumans,
            onclick: (ev) => {
              const nameVal = nameInput.value.trim()
              if (setFieldError(nameInput, nameErr, nameVal === '' ? t('请输入服务账号名称') : '')) { nameInput.focus(); return }
              if (setFieldError(ownerSelect, ownerErr, (!ownerId || !activeHumanIds.has(ownerId)) ? t('请选择在职成员作为责任人') : '')) { ownerSelect.focus(); return }
              if (setFieldError(deptSelect, deptErr, (missingDept && deptId === existing?.department_id) ? t('原部门已删除，请重新选择有效部门或不限定部门') : '')) { deptSelect.focus(); return }
              const parsedAttrs = parseAttributesLines(attrsInput.value)
              if (!parsedAttrs.ok) {
                advancedAttrs.open = true
                setFieldError(attrsInput, attrsErr, parsedAttrs.message)
                attrsInput.focus()
                return
              }
              setFieldError(attrsInput, attrsErr, '')
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                if (isCreate) {
                  await api('POST', '/admin/api/service-accounts', {
                    name: nameVal,
                    ownerUserId: ownerId,
                    departmentId: deptId || null,
                    attributes: parsedAttrs.value,
                  })
                  toast(t('服务账号已创建，建议为其分配场景包以启用模型与工具'))
                } else {
                  await api('PATCH', `/admin/api/service-accounts/${encodeURIComponent(existing.id)}`, {
                    name: nameVal,
                    ownerUserId: ownerId,
                    departmentId: deptId || null,
                    attributes: parsedAttrs.value,
                  })
                  toast(t('服务账号已更新'))
                }
                close(true)
                await ctx.refresh()
              })
            },
          }),
        ],
      }),
    })
  }

  const openTransfer = (account: ServiceAccountRecord): void => {
    const initialOwnerId = account.owner_user_id ?? (activeHumans[0]?.id ?? '')
    let nextOwnerId = initialOwnerId
    const noActiveHumans = activeHumans.length === 0
    const ownerOptions = buildOwnerOptions(account.owner_user_id, account.ownerName ?? null)
    const ownerErr = h('div', { class: 'error', role: 'alert' })
    const transferSelect = select(ownerOptions, nextOwnerId, (val) => {
      nextOwnerId = val
      setFieldError(transferSelect, ownerErr, '')
    }, t('新责任人'))
    transferSelect.setAttribute('data-modal-autofocus', '')

    void openDialog({
      title: t('移交服务账号责任人'),
      compact: true,
      isDirty: () => nextOwnerId !== initialOwnerId,
      build: (close) => ({
        body: [
          noActiveHumans ? callout('warn', t('暂无在职成员，请先在「成员与身份」创建或启用成员')) : null,
          h('p', {}, tf('将「{name}」移交给新的在职成员作为责任人。', { name: account.name })),
          field(t('新责任人'), transferSelect, null, ownerErr),
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('确认移交'), {
            kind: 'primary',
            disabled: noActiveHumans,
            onclick: (ev) => {
              if (setFieldError(transferSelect, ownerErr, (!nextOwnerId || !activeHumanIds.has(nextOwnerId)) ? t('请选择在职成员作为责任人') : '')) { transferSelect.focus(); return }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                await api('POST', `/admin/api/service-accounts/${encodeURIComponent(account.id)}/transfer`, { ownerUserId: nextOwnerId })
                toast(t('责任人已移交'))
                close(true)
                await ctx.refresh()
              })
            },
          }),
        ],
      }),
    })
  }

  const toggleStatus = async (account: ServiceAccountRecord, btn: HTMLButtonElement): Promise<void> => {
    const nextStatus = account.status === 'active' ? 'disabled' : 'active'
    if (nextStatus === 'disabled') {
      const ok = await confirmAction({
        title: t('停用服务账号'),
        text: tf('停用「{name}」后将自动暂停该账号名下的定时任务并终止正在执行的任务。是否继续？', { name: account.name }),
        confirmLabel: t('确认停用'),
        danger: true,
      })
      if (!ok) return
    }
    await busy(btn, async () => {
      try {
        await api('PATCH', `/admin/api/service-accounts/${encodeURIComponent(account.id)}`, { status: nextStatus })
        toast(nextStatus === 'active' ? t('服务账号已启用') : t('服务账号已停用'))
        await ctx.refresh()
      } catch (error) {
        toast(errorMessage(error), 'bad')
      }
    })
  }

  const tableNode = table<ServiceAccountRecord>(
    [
      {
        label: t('名称'),
        cell: (row) => h('div', {},
          h('div', { class: 'cell-title' }, row.name),
          h('div', { class: 'cell-sub mono' }, row.id)),
      },
      {
        label: t('所属部门'),
        cell: (row) => isMissingDept(row)
          ? h('div', {},
            badge(t('部门绑定已失效'), 'bad'),
            h('div', { class: 'cell-sub mono' }, row.department_id ?? ''))
          : (row.departmentName ?? t('全组织')),
      },
      { label: t('责任人'), cell: (row) => row.ownerName ?? row.owner_user_id ?? '—' },
      {
        label: t('关联任务'),
        cell: (row) => h('a', {
          class: 'num',
          href: `#/schedules?owner=${encodeURIComponent(row.id)}`,
          onclick: (ev: MouseEvent) => { ev.stopPropagation() },
        }, String(row.jobCount ?? 0)),
      },
      {
        label: t('状态'),
        cell: (row) => row.status === 'active' ? badge(t('启用中'), 'ok') : badge(t('已停用'), 'plain'),
      },
      { label: t('创建时间'), className: 'num', cell: (row) => timeCell(row.created_at) },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => h('div', { class: 'row-actions', onclick: (ev: MouseEvent) => { ev.stopPropagation() } },
          button(t('详情'), { kind: 'small ghost', onclick: () => openDetailDrawer(row) }),
          ...(canEdit
            ? [
                button(t('场景包'), {
                  kind: 'small',
                  onclick: () => {
                    void assignTargetProfilesDialog(ctx, {
                      targetType: 'user',
                      targetId: row.id,
                      targetName: row.name,
                    })
                  },
                }),
                button(row.status === 'active' ? t('停用') : t('恢复启用'), {
                  kind: 'small',
                  onclick: (ev) => { void toggleStatus(row, ev.currentTarget as HTMLButtonElement) },
                }),
              ]
            : [])),
      },
    ],
    accounts,
    {
      onRow: (row) => openDetailDrawer(row),
      emptyState: empty({
        iconName: 'bot',
        title: t('暂无服务账号'),
        text: t('服务账号用于执行无人值守的定时任务，不占用成员席位'),
        action: canEdit ? button(t('新建服务账号'), { iconName: 'plus', onclick: () => openEditor() }) : null,
      }),
    },
  )

  const missingDeptAccountsCount = accounts.filter((acc) => acc.status === 'active' && isMissingDept(acc)).length

  ctx.render([{ label: t('执行资源') }], [
    pageHead({
      title: t('执行资源'),
      actions: canEdit
        ? [button(t('新建服务账号'), { kind: 'primary', iconName: 'plus', onclick: () => openEditor() })]
        : [],
    }),
    executionResourcesNavTabs('service-accounts'),
    missingDeptAccountsCount > 0
      ? callout('warn', canEdit
        ? tf('检测到 {n} 个启用中的服务账号原所属部门已删除，可能影响部门场景包与私有节点调度；请打开详情并编辑重新归属部门。', { n: missingDeptAccountsCount })
        : tf('检测到 {n} 个启用中的服务账号原所属部门已删除，可能影响部门场景包与私有节点调度；请联系系统管理员重新归属部门。', { n: missingDeptAccountsCount }))
      : null,
    !canEdit ? readOnlyBanner(t('当前角色仅可只读查看服务账号；新建、编辑或移交需由系统管理员操作')) : null,
    panel({ title: t('服务账号列表'), body: tableNode, flush: true }),
  ].filter(Boolean))
}
