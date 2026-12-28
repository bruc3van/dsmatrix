import { api } from './api.ts'
import { t, tf } from './i18n.ts'
import {
  badge, busy, button, confirmAction, copyButton, empty, field, h, openDialog, pageHead, panel, readOnlyBanner, select, setFieldError, table, timeCell, toast,
} from './ui.ts'
import type { ConsoleContext, DepartmentRecord, RunnerRecord, RunnerTokenRecord } from './types.ts'

interface RunnersResponse {
  publicUrl?: string
  runners: RunnerRecord[]
  tokens: RunnerTokenRecord[]
}

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canSys = ctx.canManageSystem()
  const canRevoke = ctx.canManageSystem() || ctx.canManageSecurity()

  const [data, departments] = await Promise.all([
    api<RunnersResponse>('GET', '/admin/api/runners', undefined, reqOpts),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch(() => [] as DepartmentRecord[]),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const serverPublicUrl = (data.publicUrl ?? ctx.me.publicUrl ?? location.origin).replace(/\/+$/, '')
  const deptOptions: Array<[string, string]> = [['', t('全组织共享')], ...departments.map((d): [string, string] => [d.id, d.name])]

  const openCreateToken = (): void => {
    let deptId = ''
    const nameErr = h('div', { class: 'error', role: 'alert' })
    const maxUsesErr = h('div', { class: 'error', role: 'alert' })
    const nameInput = h('input', {
      type: 'text',
      placeholder: t('例如：研发 Linux 节点令牌'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(nameInput, nameErr, '') },
    })
    const labelsInput = h('input', { type: 'text', placeholder: t('例如：linux, office') })
    const maxUsesInput = h('input', { type: 'number', min: '1', max: '1000', placeholder: t('留空不限次数'), oninput: () => { setFieldError(maxUsesInput, maxUsesErr, '') } })

    void openDialog({
      title: t('签发节点注册令牌'),
      compact: true,
      isDirty: () => nameInput.value !== '' || labelsInput.value !== '' || maxUsesInput.value !== '' || deptId !== '',
      build: (close) => ({
        body: [
          field(t('令牌名称'), nameInput, null, nameErr),
          field(t('作用域'), select(deptOptions, deptId, (val) => { deptId = val }, t('作用域')), t('绑定部门后，使用此令牌注册的节点仅领取该部门及子部门任务')),
          field(t('节点标签'), labelsInput, t('逗号分隔，如 linux, office；留空则允许节点自报标签')),
          field(t('最大注册次数'), maxUsesInput, t('留空不限次数，填写时须为 1–1000 的整数'), maxUsesErr),
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('创建令牌'), {
            kind: 'primary',
            onclick: (ev) => {
              const nameVal = nameInput.value.trim()
              if (setFieldError(nameInput, nameErr, nameVal === '' ? t('请输入令牌名称') : '')) { nameInput.focus(); return }
              const rawMaxUses = maxUsesInput.value.trim()
              let maxUses: number | null = null
              if (rawMaxUses !== '') {
                const parsed = Number(rawMaxUses)
                if (!/^\d+$/.test(rawMaxUses) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1000) {
                  setFieldError(maxUsesInput, maxUsesErr, t('最大注册次数须为 1–1000 的正整数'))
                  maxUsesInput.focus()
                  return
                }
                maxUses = parsed
              }
              setFieldError(maxUsesInput, maxUsesErr, '')
              const labels = labelsInput.value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                const res = await api<{ token: string; record: RunnerTokenRecord }>('POST', '/admin/api/runners/tokens', {
                  name: nameVal,
                  departmentId: deptId || null,
                  labels,
                  maxUses,
                })
                close(true)
                const cmd = `dsmatrix-runner register --server ${serverPublicUrl} --token ${res.token} --name runner-01`
                const dockerCmd = `docker run -d --name dsmatrix-runner -e DSMATRIX_RUNNER_MASTER_KEY=<64-hex-key> -v dsmatrix-runner-data:/data/runner ghcr.io/bruc3van/dsmatrix-runner:latest register --server ${serverPublicUrl} --token ${res.token} --name runner-01`
                void openDialog({
                  title: t('注册令牌已签发'),
                  build: (closeShow) => ({
                    body: [
                      h('p', {}, t('明文令牌仅展示一次，请立即妥善保存并在目标机器执行注册命令。')),
                      h('div', { class: 'portal-inline-status' },
                        h('code', { class: 'mono' }, res.token),
                        copyButton(res.token)),
                      h('div', { class: 'portal-inline-status' },
                        h('code', { class: 'mono' }, cmd),
                        copyButton(cmd)),
                      field(
                        t('Docker 容器部署示例'),
                        h('div', { class: 'portal-inline-status' },
                          h('code', { class: 'mono' }, dockerCmd),
                          copyButton(dockerCmd)),
                      ),
                    ],
                    actions: [button(t('完成'), { kind: 'primary', autofocus: true, onclick: () => closeShow() })],
                  }),
                })
                await ctx.refresh()
              })
            },
          }),
        ],
      }),
    })
  }

  const changeRunnerStatus = async (runner: RunnerRecord, status: 'active' | 'disabled' | 'revoked'): Promise<void> => {
    if (status === 'revoked') {
      const ok = await confirmAction({
        title: t('吊销执行节点'),
        text: tf('吊销后节点「{name}」将无法继续领取任务，且不可恢复。是否继续？', { name: runner.name }),
        confirmLabel: t('确认吊销'),
        danger: true,
      })
      if (!ok) return
    }
    await api('PATCH', `/admin/api/runners/${encodeURIComponent(runner.id)}`, { status })
    toast(status === 'revoked' ? t('节点已吊销') : status === 'active' ? t('节点已启用') : t('节点已停用'))
    await ctx.refresh()
  }

  const revokeToken = async (tok: RunnerTokenRecord): Promise<void> => {
    const ok = await confirmAction({
      title: t('撤销注册令牌'),
      text: tf('撤销后令牌「{name}」将无法再用于新节点注册。', { name: tok.name }),
      confirmLabel: t('确认撤销'),
      danger: true,
    })
    if (!ok) return
    await api('DELETE', `/admin/api/runners/tokens/${encodeURIComponent(tok.id)}`)
    toast(t('注册令牌已撤销'))
    await ctx.refresh()
  }

  const runnerStatusBadge = (status: RunnerRecord['status']): HTMLSpanElement => {
    if (status === 'active') return badge(t('活跃'), 'ok')
    if (status === 'disabled') return badge(t('已停用'), 'warn')
    return badge(t('已吊销'), 'bad')
  }

  const runnersTable = table<RunnerRecord>(
    [
      {
        label: t('节点名称'),
        cell: (row) => h('div', {},
          h('div', { class: 'cell-title' }, row.name),
          h('div', { class: 'cell-sub mono' }, row.id)),
      },
      { label: t('作用域'), cell: (row) => row.departmentName ?? t('全组织共享') },
      {
        label: t('节点标签'),
        cell: (row) => row.labels.length > 0
          ? h('div', { class: 'title-line' }, row.labels.map((lb) => badge(lb, 'plain')))
          : '—',
      },
      { label: t('并发'), cell: (row) => h('span', { class: 'num' }, String(row.max_concurrency)) },
      { label: t('节点版本'), cell: (row) => h('span', { class: 'mono' }, row.version ?? '—') },
      { label: t('最近心跳'), className: 'num', cell: (row) => row.last_seen_at ? timeCell(row.last_seen_at) : t('从未上线') },
      { label: t('状态'), cell: (row) => runnerStatusBadge(row.status) },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => {
          if (row.status === 'revoked') return '—'
          const btns = []
          if (canSys) {
            btns.push(button(row.status === 'active' ? t('停用') : t('恢复启用'), {
              kind: 'small',
              onclick: (ev) => {
                void busy(ev.currentTarget as HTMLButtonElement, () => changeRunnerStatus(row, row.status === 'active' ? 'disabled' : 'active'))
              },
            }))
          }
          if (canRevoke) {
            btns.push(button(t('吊销'), {
              kind: 'small danger-outline',
              onclick: (ev) => {
                void busy(ev.currentTarget as HTMLButtonElement, () => changeRunnerStatus(row, 'revoked'))
              },
            }))
          }
          return btns.length > 0 ? h('div', { class: 'row-actions' }, btns) : '—'
        },
      },
    ],
    data.runners,
    {
      emptyState: empty({
        iconName: 'terminal',
        title: t('暂无已注册执行节点'),
        text: t('先签发注册令牌，再在隔离主机或容器内运行 dsmatrix-runner register'),
      }),
    },
  )

  const tokensTable = table<RunnerTokenRecord>(
    [
      { label: t('令牌名称'), cell: (row) => row.name },
      { label: t('作用域'), cell: (row) => row.departmentName ?? t('全组织共享') },
      {
        label: t('节点标签'),
        cell: (row) => row.labels.length > 0
          ? h('div', { class: 'title-line' }, row.labels.map((lb) => badge(lb, 'plain')))
          : '—',
      },
      {
        label: t('使用情况'),
        cell: (row) => h('span', { class: 'num' }, row.max_uses !== null ? `${row.used_count} / ${row.max_uses}` : String(row.used_count)),
      },
      {
        label: t('状态'),
        cell: (row) => row.revoked_at !== null
          ? badge(t('已撤销'), 'bad')
          : row.expires_at !== null && row.expires_at <= Date.now()
            ? badge(t('已过期'), 'warn')
            : badge(t('有效'), 'ok'),
      },
      { label: t('创建时间'), className: 'num', cell: (row) => timeCell(row.created_at) },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => canSys && row.revoked_at === null
          ? button(t('撤销'), {
            kind: 'small danger-outline',
            onclick: (ev) => { void busy(ev.currentTarget as HTMLButtonElement, () => revokeToken(row)) },
          })
          : '—',
      },
    ],
    data.tokens,
    {
      emptyState: empty({
        iconName: 'key',
        title: t('暂无注册令牌'),
        text: t('签发注册令牌后可用于接入新的后台执行节点'),
        action: canSys ? button(t('签发注册令牌'), { iconName: 'plus', onclick: openCreateToken }) : null,
      }),
    },
  )

  const roleBanner = !canRevoke
    ? readOnlyBanner(t('当前角色仅可只读查看执行节点与注册令牌'))
    : !canSys
      ? readOnlyBanner(t('安全保密管理员可查看节点并在紧急情况下吊销节点；签发令牌与启停节点需由系统管理员操作'))
      : null

  ctx.render([{ label: t('执行节点') }], [
    pageHead({
      title: t('执行节点'),
      actions: canSys
        ? [button(t('签发注册令牌'), { kind: 'primary', iconName: 'plus', onclick: openCreateToken })]
        : [],
    }),
    roleBanner,
    panel({ title: t('已注册节点'), body: runnersTable, flush: true }),
    panel({ title: t('注册令牌'), body: tokensTable, flush: true }),
  ].filter(Boolean))
}
