import { api, errorMessage } from './api.ts'
import { t, tf } from './i18n.ts'
import { assignTargetProfilesDialog } from './page-profiles.ts'
import {
  badge, busy, button, callout, confirmAction, empty, field, h, openDialog, pageHead, panel, readOnlyBanner, select, setFieldError, table, timeCell, toast,
} from './ui.ts'
import type { ConsoleContext, ConsoleUserRecord, DepartmentRecord, ServiceAccountRecord } from './types.ts'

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

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canEdit = ctx.canManageSystem()

  const [accounts, humans, departments] = await Promise.all([
    api<ServiceAccountRecord[]>('GET', '/admin/api/service-accounts', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch(() => [] as ConsoleUserRecord[]),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch(() => [] as DepartmentRecord[]),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const activeHumans = humans.filter((u) => u.status === 'active')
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

  const openEditor = (existing?: ServiceAccountRecord): void => {
    const isCreate = existing === undefined
    const initialName = existing?.name ?? ''
    const initialOwnerId = existing?.owner_user_id ?? (activeHumans[0]?.id ?? '')
    const initialDeptId = existing?.department_id ?? ''
    const initialAttrsText = formatAttributesLines(existing?.attributes)
    let ownerId = initialOwnerId
    let deptId = initialDeptId
    const ownerOptions = buildOwnerOptions(existing?.owner_user_id ?? null, existing?.ownerName ?? null)
    const noActiveHumans = activeHumans.length === 0

    const nameErr = h('div', { class: 'error', role: 'alert' })
    const ownerErr = h('div', { class: 'error', role: 'alert' })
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
    }, t('自然人责任人'))

    void openDialog({
      title: isCreate ? t('新建服务账号') : t('编辑服务账号'),
      compact: true,
      isDirty: () => nameInput.value !== initialName
        || ownerId !== initialOwnerId
        || deptId !== initialDeptId
        || attrsInput.value !== initialAttrsText,
      build: (close) => ({
        body: [
          noActiveHumans ? callout('warn', t('暂无在职自然人成员，请先在成员管理创建或启用成员')) : null,
          field(t('账号名称'), nameInput, t('服务账号仅用于自动化任务执行，无法登录客户端或控制台'), nameErr),
          field(
            t('自然人责任人'),
            ownerSelect,
            t('责任人离职或停用后，该服务账号及关联定时任务将自动暂停'),
            ownerErr,
          ),
          field(t('所属部门'), select(deptOptions, deptId, (val) => { deptId = val }, t('所属部门'))),
          field(t('扩展属性（可选）'), attrsInput, t('可供代理 MCP 身份头模板通过 {{ user.attr.<key> }} 引用'), attrsErr),
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            disabled: noActiveHumans,
            onclick: (ev) => {
              const nameVal = nameInput.value.trim()
              if (setFieldError(nameInput, nameErr, nameVal === '' ? t('请输入服务账号名称') : '')) { nameInput.focus(); return }
              if (setFieldError(ownerSelect, ownerErr, (!ownerId || !activeHumanIds.has(ownerId)) ? t('请选择在职自然人责任人') : '')) { ownerSelect.focus(); return }
              const parsedAttrs = parseAttributesLines(attrsInput.value)
              if (!parsedAttrs.ok) {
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
                  toast(t('服务账号已创建'))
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
          noActiveHumans ? callout('warn', t('暂无在职自然人成员，请先在成员管理创建或启用成员')) : null,
          h('p', {}, tf('将「{name}」移交给新的在职自然人责任人。', { name: account.name })),
          field(t('新责任人'), transferSelect, null, ownerErr),
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('确认移交'), {
            kind: 'primary',
            disabled: noActiveHumans,
            onclick: (ev) => {
              if (setFieldError(transferSelect, ownerErr, (!nextOwnerId || !activeHumanIds.has(nextOwnerId)) ? t('请选择在职自然人责任人') : '')) { transferSelect.focus(); return }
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
        text: tf('停用「{name}」后将自动暂停该账号名下的定时任务并终止在途运行。是否继续？', { name: account.name }),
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
      { label: t('所属部门'), cell: (row) => row.departmentName ?? t('全组织') },
      { label: t('责任人'), cell: (row) => row.ownerName ?? row.owner_user_id ?? '—' },
      { label: t('关联任务'), cell: (row) => h('span', { class: 'num' }, String(row.jobCount ?? 0)) },
      {
        label: t('状态'),
        cell: (row) => row.status === 'active' ? badge(t('启用中'), 'ok') : badge(t('已停用'), 'plain'),
      },
      { label: t('创建时间'), className: 'num', cell: (row) => timeCell(row.created_at) },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => canEdit
          ? h('div', { class: 'row-actions' },
            button(row.status === 'active' ? t('停用') : t('启用'), {
              kind: 'small',
              onclick: (ev) => { void toggleStatus(row, ev.currentTarget as HTMLButtonElement) },
            }),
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
            button(t('编辑'), { kind: 'small', onclick: () => openEditor(row) }),
            button(t('移交'), { kind: 'small', onclick: () => openTransfer(row) }))
          : '—',
      },
    ],
    accounts,
    {
      emptyState: empty({
        iconName: 'bot',
        title: t('暂无服务账号'),
        text: t('服务账号用于承载无人值守的定时任务执行身份，不占用自然人成员席位'),
        action: canEdit ? button(t('新建服务账号'), { iconName: 'plus', onclick: () => openEditor() }) : null,
      }),
    },
  )

  ctx.render([{ label: t('服务账号') }], [
    pageHead({
      title: t('服务账号'),
      actions: canEdit
        ? [button(t('新建服务账号'), { kind: 'primary', iconName: 'plus', onclick: () => openEditor() })]
        : [],
    }),
    !canEdit ? readOnlyBanner(t('当前角色仅可只读查看服务账号；新建、编辑或移交需由系统管理员操作')) : null,
    panel({ title: t('服务账号列表'), body: tableNode, flush: true }),
  ].filter(Boolean))
}
