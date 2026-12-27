import { api, approvalKindLabel, approvalStatusMeta, errorMessage, handleUnauthorized, isAbortError, mapApiError } from './api.ts'
import { t } from './i18n.ts'
import {
  badge, busy, button, checkboxCard, empty, field, h, openDialog, pageHead, panel, pill, readOnlyBanner, select, setFieldError, table, timestamp, toast,
} from './ui.ts'
import type { ConsoleApprovalRecord, ConsoleContext } from './types.ts'

const VALID_STATUSES = new Set(['all', 'pending', 'approved', 'denied', 'answered', 'expired', 'cancelled'])
const VALID_KINDS = new Set(['', 'tool_approval', 'user_question', 'desktop_takeover'])

interface ParsedQuestion {
  id: string
  question: string
  detail?: string
  options: string[]
  multiSelect: boolean
}

function parseQuestions(payload: Record<string, unknown>): ParsedQuestion[] {
  const raw = payload['questions']
  if (!Array.isArray(raw)) return []
  const out: ParsedQuestion[] = []
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx]
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec['id'] === 'string' && rec['id'].trim() !== '' ? rec['id'].trim() : `q-${String(idx + 1)}`
    const question = typeof rec['question'] === 'string' ? rec['question'].trim() : ''
    if (question === '') continue
    const detail = typeof rec['detail'] === 'string' && rec['detail'].trim() !== '' ? rec['detail'].trim() : undefined
    const rawOpts = Array.isArray(rec['options']) ? rec['options'] : []
    const options: string[] = []
    for (const opt of rawOpts) {
      if (typeof opt === 'string' && opt.trim() !== '') options.push(opt.trim())
      else if (opt !== null && typeof opt === 'object' && typeof (opt as { label?: unknown }).label === 'string') {
        const label = (opt as { label: string }).label.trim()
        if (label !== '') options.push(label)
      }
    }
    out.push({
      id,
      question,
      ...(detail !== undefined ? { detail } : {}),
      options,
      multiSelect: rec['multiSelect'] === true,
    })
  }
  return out
}

function decisionTitle(action: 'approve' | 'deny' | 'answer' | 'resume' | 'cancel'): string {
  switch (action) {
    case 'approve': return t('批准审批请求')
    case 'resume': return t('确认完成接管并恢复执行')
    case 'answer': return t('提交交互回复')
    case 'cancel': return t('终止人工接管任务')
    case 'deny': return t('拒绝审批请求')
  }
}

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const isAuditor = ctx.me.role === 'auditor'
  const isSecadmin = ctx.me.role === 'secadmin'

  const rawStatus = ctx.query.get('status') ?? 'pending'
  const activeStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'pending'
  const rawKind = ctx.query.get('kind') ?? ''
  const activeKind = VALID_KINDS.has(rawKind) ? rawKind : ''

  const params = new URLSearchParams()
  if (activeStatus !== 'all') params.set('status', activeStatus)
  if (activeKind !== '') params.set('kind', activeKind)
  params.set('limit', '100')

  const resp = await api<{ approvals: ConsoleApprovalRecord[] }>('GET', `/admin/api/approvals?${params.toString()}`, undefined, reqOpts)
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return
  const approvals = Array.isArray(resp.approvals) ? resp.approvals : []

  const updateFilter = (nextStatus: string, nextKind: string): void => {
    const q = new URLSearchParams()
    if (nextStatus !== 'pending') q.set('status', nextStatus)
    if (nextKind !== '') q.set('kind', nextKind)
    const qs = q.toString()
    ctx.replaceHash(qs ? `#/approvals?${qs}` : '#/approvals')
    void ctx.refresh()
  }

  const openScreenshotModal = async (row: ConsoleApprovalRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      const path = `/admin/api/approvals/${encodeURIComponent(row.id)}/screenshot`
      let response: Response
      try {
        response = await fetch(path, { credentials: 'same-origin', ...(ctx.signal ? { signal: ctx.signal } : {}) })
      } catch (err) {
        if (isAbortError(err)) return
        toast(errorMessage(err), 'bad')
        return
      }
      if (!response.ok) {
        const data: unknown = await response.json().catch(() => null)
        const payload = data !== null && typeof data === 'object' ? data as { error?: unknown } : null
        const code = typeof payload?.error === 'string' ? payload.error : undefined
        if (response.status === 401) {
          handleUnauthorized(path, code)
          return
        }
        toast(mapApiError(data, response.status).message, 'bad')
        return
      }
      const blob = await response.blob()
      if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return
      const objectUrl = URL.createObjectURL(blob)
      try {
        await openDialog({
          title: t('现场截图预览'),
          build: (close) => ({
            body: [
              h('p', { class: 'cell-sub' }, row.reason),
              h('img', { class: 'approval-shot', src: objectUrl, alt: t('现场截图预览') }),
            ],
            actions: [button(t('关闭'), { onclick: () => close() })],
          }),
        })
      } finally {
        URL.revokeObjectURL(objectUrl)
      }
    })
  }

  const submitDecision = async (
    row: ConsoleApprovalRecord,
    action: 'approve' | 'deny' | 'answer' | 'resume' | 'cancel',
    btn: HTMLButtonElement,
  ): Promise<void> => {
    const questions = action === 'answer' && row.kind === 'user_question' ? parseQuestions(row.payload ?? {}) : []
    const selectedMap = new Map<string, Set<string>>()
    const customInputs = new Map<string, HTMLInputElement>()
    const questionError = h('div', { class: 'error', role: 'alert' })
    const questionNodes: HTMLElement[] = []

    for (const q of questions) {
      const chosen = new Set<string>()
      selectedMap.set(q.id, chosen)
      const customInput = h('input', {
        type: 'text',
        placeholder: t('补充说明或自定义输入（可选）'),
        oninput: () => { setFieldError(customInput, questionError, '') },
      })
      customInputs.set(q.id, customInput)
      const optionNodes = q.options.length > 0
        ? h('div', { class: 'checks' },
          q.options.map((opt) => checkboxCard({
            type: q.multiSelect ? 'checkbox' : 'radio',
            name: `approval-q-${q.id}`,
            value: opt,
            title: opt,
            onchange: (checked) => {
              if (!q.multiSelect) chosen.clear()
              if (checked) chosen.add(opt)
              else chosen.delete(opt)
              setFieldError(null, questionError, '')
            },
          })))
        : null
      questionNodes.push(
        h('div', { class: 'field' },
          h('div', { class: 'label' }, q.question),
          q.detail ? h('div', { class: 'help' }, q.detail) : null,
          optionNodes,
          customInput),
      )
    }

    const noteInput = h('input', {
      type: 'text',
      placeholder: t('填写处理说明或回复内容（可选）'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(noteInput, questionError, '') },
    })

    const hasDraftInput = (): boolean => {
      if (noteInput.value.trim() !== '') return true
      for (const s of selectedMap.values()) {
        if (s.size > 0) return true
      }
      for (const input of customInputs.values()) {
        if (input.value.trim() !== '') return true
      }
      return false
    }

    const submitted = await openDialog<{
      note?: string
      answers?: Array<{ id: string; selected: string[]; custom?: string }>
    }>({
      title: decisionTitle(action),
      ...(action === 'deny' || action === 'cancel' ? { tone: 'warning' } : {}),
      isDirty: hasDraftInput,
      build: (close) => ({
        body: [
          h('p', {}, row.reason),
          ...questionNodes,
          field(t('处理备注'), noteInput, null, questionError),
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('确认提交'), {
            kind: action === 'deny' || action === 'cancel' ? 'danger' : 'primary',
            onclick: () => {
              const note = noteInput.value.trim()
              let answers: Array<{ id: string; selected: string[]; custom?: string }> | undefined
              if (questions.length > 0) {
                answers = questions.map((q) => {
                  const selected = [...(selectedMap.get(q.id) ?? [])]
                  const custom = customInputs.get(q.id)?.value.trim() ?? ''
                  return { id: q.id, selected, ...(custom !== '' ? { custom } : {}) }
                })
                const missing = answers.some((a) => a.selected.length === 0 && (a.custom === undefined || a.custom === ''))
                if (missing && note === '') {
                  setFieldError(noteInput, questionError, t('请为每个问题选择选项或填写回复内容'))
                  return
                }
              }
              close({
                ...(note !== '' ? { note } : {}),
                ...(answers !== undefined ? { answers } : {}),
              })
            },
          }),
        ],
      }),
    })
    if (!submitted) return
    await busy(btn, async () => {
      try {
        await api('POST', `/admin/api/approvals/${encodeURIComponent(row.id)}/decision`, {
          action,
          ...(submitted.note !== undefined ? { note: submitted.note } : {}),
          ...(submitted.answers !== undefined ? { answers: submitted.answers } : {}),
        })
        toast(t('已提交审批决定'))
        await ctx.refresh()
      } catch (err) {
        toast(errorMessage(err), 'bad')
      }
    })
  }

  const statusItems: Array<[string, string]> = [
    ['pending', t('待处理')],
    ['approved', t('已批准')],
    ['answered', t('已回复')],
    ['denied', t('已拒绝')],
    ['expired', t('已过期')],
    ['cancelled', t('已取消')],
    ['all', t('全部')],
  ]
  const filterBar = h('div', { class: 'filter-pills', role: 'group', 'aria-label': t('审批状态筛选') },
    statusItems.map(([id, label]) => pill(label, {
      active: activeStatus === id,
      onclick: () => { if (activeStatus !== id) updateFilter(id, activeKind) },
    })))

  const kindOptions: Array<[string, string]> = [
    ['', t('全部类型')],
    ['tool_approval', t('工具审批')],
    ['user_question', t('交互询问')],
    ['desktop_takeover', t('人工接管')],
  ]
  const toolbar = h('div', { class: 'toolbar' },
    filterBar,
    select(kindOptions, activeKind, (val) => updateFilter(activeStatus, val), t('筛选类型')))

  const approvalsTable = table<ConsoleApprovalRecord>(
    [
      {
        label: t('类型 / 发起人'),
        cell: (row) => h('div', {},
          h('div', { class: 'title-line' },
            badge(approvalKindLabel(row.kind), row.kind === 'desktop_takeover' ? 'warn' : 'plain'),
            row.toolName ? h('span', { class: 'mono' }, row.toolName) : null),
          h('div', { class: 'cell-sub' }, row.userName ?? row.userId)),
      },
      {
        label: t('原因与脱敏参数'),
        cell: (row) => {
          const payload = row.payload ?? {}
          const payloadKeys = Object.keys(payload)
          const questions = row.kind === 'user_question' ? parseQuestions(payload) : []
          let summaryNode: HTMLElement | null = null
          if (questions.length > 0) {
            summaryNode = h('div', { class: 'approval-summary' },
              questions.map((q) => h('div', { class: 'approval-summary-item' },
                h('div', { class: 'cell-sub' }, q.question),
                q.options.length > 0
                  ? h('div', { class: 'title-line' }, q.options.map((opt) => badge(opt, 'plain')))
                  : null)))
          } else if (payloadKeys.length > 0) {
            summaryNode = h('dl', { class: 'approval-kv' },
              payloadKeys.slice(0, 6).flatMap((k) => {
                const rawVal = payload[k]
                const text = typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal)
                return [
                  h('dt', { class: 'mono' }, k),
                  h('dd', { class: 'mono' }, text.length > 120 ? text.slice(0, 117) + '…' : text),
                ]
              }))
          }
          return h('div', {},
            h('div', { class: 'cell-title' },
              row.reason,
              row.status === 'pending' && row.approverUserId === null ? ' ' : null,
              row.status === 'pending' && row.approverUserId === null ? badge(t('公共待审池'), 'warn') : null),
            summaryNode,
            payloadKeys.length > 0
              ? h('details', { class: 'approval-raw' },
                h('summary', {}, t('原始脱敏参数')),
                h('pre', { class: 'code approval-payload' }, JSON.stringify(payload, null, 2)))
              : null,
            row.canViewScreenshot === true
              ? button(t('查看截图'), {
                kind: 'small ghost',
                onclick: (ev) => { void openScreenshotModal(row, ev.currentTarget as HTMLButtonElement) },
              })
              : null)
        },
      },
      {
        label: t('状态'),
        cell: (row) => {
          const meta = approvalStatusMeta(row.status)
          return badge(meta.label, meta.tone)
        },
      },
      {
        label: t('关联运行'),
        cell: (row) => row.runId
          ? h('a', { class: 'mono', href: `#/runs/${encodeURIComponent(row.runId)}` }, row.runId)
          : '—',
      },
      {
        label: t('发起 / 过期'),
        cell: (row) => h('div', {},
          h('div', {}, timestamp(row.createdAt)),
          h('div', { class: 'cell-sub' }, timestamp(row.expiresAt))),
      },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => {
          if (row.status !== 'pending' || row.canDecide !== true) return '—'
          const allowedSet = new Set(row.allowedActions ?? [])
          const controls: Array<HTMLElement> = []
          if (row.kind === 'desktop_takeover') {
            if (row.canOpenVnc === true && row.vncAvailable === true && row.deviceId !== null) {
              controls.push(h('a', {
                class: 'btn small',
                href: `/v1/computer-nodes/${encodeURIComponent(row.deviceId)}/vnc?approvalId=${encodeURIComponent(row.id)}`,
                target: '_blank',
                rel: 'noopener noreferrer',
              }, t('限时 noVNC 接管')))
            }
            if (allowedSet.has('resume')) {
              controls.push(button(t('恢复执行'), {
                kind: 'small',
                onclick: (ev) => { void submitDecision(row, 'resume', ev.currentTarget as HTMLButtonElement) },
              }))
            }
            if (allowedSet.has('cancel')) {
              controls.push(button(t('终止'), {
                kind: 'small danger-outline',
                onclick: (ev) => { void submitDecision(row, 'cancel', ev.currentTarget as HTMLButtonElement) },
              }))
            }
          } else if (row.kind === 'user_question') {
            if (allowedSet.has('answer')) {
              controls.push(button(t('回复'), {
                kind: 'small',
                onclick: (ev) => { void submitDecision(row, 'answer', ev.currentTarget as HTMLButtonElement) },
              }))
            }
            if (allowedSet.has('deny')) {
              controls.push(button(t('拒绝'), {
                kind: 'small danger-outline',
                onclick: (ev) => { void submitDecision(row, 'deny', ev.currentTarget as HTMLButtonElement) },
              }))
            }
            if (allowedSet.has('cancel') && !allowedSet.has('deny')) {
              controls.push(button(t('终止'), {
                kind: 'small danger-outline',
                onclick: (ev) => { void submitDecision(row, 'cancel', ev.currentTarget as HTMLButtonElement) },
              }))
            }
          } else {
            if (allowedSet.has('approve')) {
              controls.push(button(t('批准'), {
                kind: 'small',
                onclick: (ev) => { void submitDecision(row, 'approve', ev.currentTarget as HTMLButtonElement) },
              }))
            }
            if (allowedSet.has('deny')) {
              controls.push(button(t('拒绝'), {
                kind: 'small danger-outline',
                onclick: (ev) => { void submitDecision(row, 'deny', ev.currentTarget as HTMLButtonElement) },
              }))
            }
            if (allowedSet.has('cancel') && !allowedSet.has('deny')) {
              controls.push(button(t('终止'), {
                kind: 'small danger-outline',
                onclick: (ev) => { void submitDecision(row, 'cancel', ev.currentTarget as HTMLButtonElement) },
              }))
            }
          }
          return controls.length > 0 ? h('div', { class: 'row-actions' }, controls) : '—'
        },
      },
    ],
    approvals,
    {
      emptyState: empty({
        iconName: 'shield',
        title: t('暂无审批与接管记录'),
        text: t('当自主电脑节点或托管工作区触发高风险工具审批、交互询问或验证码人工接管时，将显示在此处'),
      }),
    },
  )

  const roleBanner = isAuditor
    ? readOnlyBanner(t('审计员仅可只读查看审批与人工接管记录，不能执行审批决定或打开 noVNC 接管会话'))
    : isSecadmin
      ? readOnlyBanner(t('安全保密管理员可查看审批记录与脱敏参数；成员业务截屏、人工接管与 noVNC 会话按三员隔离不开放'))
      : null

  ctx.render([{ label: t('审批与接管') }], [
    pageHead({
      title: t('审批与接管'),
      actions: [button(t('刷新'), { iconName: 'refresh', onclick: () => { void ctx.refresh() } })],
    }),
    roleBanner,
    panel({
      title: t('审批列表'),
      description: t('仅展示企业服务账号自动化审批、本人作为审批人的请求，以及成员离职后转入的公共待审池；在职员工的个人任务审批由本人在工作台处理。'),
      body: [toolbar, approvalsTable],
      flush: true,
    }),
  ].filter(Boolean))
}
