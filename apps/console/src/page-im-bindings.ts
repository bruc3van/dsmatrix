import { api, errorMessage, isLoopbackOriginUrl } from './api.ts'
import { t, tf } from './i18n.ts'
import {
  badge, busy, button, callout, confirmAction, copyButton, empty, field, h, openDialog, pageHead, panel, readOnlyBanner, select, setFieldError, switchControl, table, timestamp, toast,
} from './ui.ts'
import type {
  ConsoleContext,
  ConsoleImBindingRecord,
  ConsoleUserRecord,
  ScheduledJobRecord,
} from './types.ts'

function providerLabel(provider: string): string {
  switch (provider) {
    case 'feishu': return t('飞书')
    case 'dingtalk': return t('钉钉')
    case 'wecom': return t('企业微信')
    default: return provider
  }
}

function targetKindLabel(kind: string): string {
  switch (kind) {
    case 'service_job': return t('企业定时任务')
    case 'web_workspace': return t('云端工作区')
    case 'computer_node': return t('电脑节点')
    default: return kind
  }
}

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canEdit = ctx.canManageSystem()

  const [bindingsResp, users, jobs, devices] = await Promise.all([
    api<{ bindings: ConsoleImBindingRecord[]; configured?: { feishu?: boolean; dingtalk?: boolean; wecom?: boolean }; publicUrl?: string }>('GET', '/admin/api/im-bindings', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch(() => [] as ConsoleUserRecord[]),
    api<ScheduledJobRecord[]>('GET', '/admin/api/schedules', undefined, reqOpts).catch(() => [] as ScheduledJobRecord[]),
    api<Array<{ id: string; user_id?: string; hostname?: string; status?: string; device_kind?: string }>>('GET', '/admin/api/devices', undefined, reqOpts).catch(() => []),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const bindings = Array.isArray(bindingsResp.bindings) ? bindingsResp.bindings : []
  const configured = bindingsResp.configured ?? {}
  const activeUsers = users.filter((u) => u.status === 'active')
  const activeDevices = devices.filter((d) => d.status === 'active')
  const serviceJobs = jobs.filter((j) => j.source_kind !== 'personal_synced')
  const userNameById = new Map(users.map((u) => [u.id, u.name]))
  const jobNameById = new Map(jobs.map((j) => [j.id, j.name]))
  const togglingIds = new Set<string>()

  const openBindingDialog = (existing?: ConsoleImBindingRecord): void => {
    const isCreate = existing === undefined
    const initialProvider: 'feishu' | 'dingtalk' | 'wecom' = existing?.provider ?? 'feishu'
    const initialTargetKind: 'service_job' | 'web_workspace' | 'computer_node' = existing?.targetKind ?? 'web_workspace'
    const initialTargetUserId = existing?.targetUserId ?? (activeUsers[0]?.id ?? '')
    const initialTargetJobId = existing?.targetJobId ?? (serviceJobs[0]?.id ?? '')
    const initialTargetDeviceId = existing?.targetDeviceId ?? ''
    let provider = initialProvider
    let targetKind = initialTargetKind
    let targetUserId = initialTargetUserId
    let targetJobId = initialTargetJobId
    let targetDeviceId = initialTargetDeviceId

    const chatErr = h('div', { class: 'error', role: 'alert' })
    const userErr = h('div', { class: 'error', role: 'alert' })
    const targetErr = h('div', { class: 'error', role: 'alert' })
    const chatInput = h('input', {
      type: 'text',
      value: existing?.externalChatId ?? '',
      placeholder: t('例如群聊会话 ID'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(chatInput, chatErr, '') },
    })
    const userFieldHost = h('div')
    const jobFieldHost = h('div')
    const deviceFieldHost = h('div')
    let activeJobSelect: HTMLSelectElement | null = null
    let activeDeviceSelect: HTMLSelectElement | null = null

    const providerOptions: Array<[string, string]> = [
      ['feishu', t('飞书')],
      ['dingtalk', t('钉钉')],
      ['wecom', t('企业微信')],
    ]
    const targetKindOptions: Array<[string, string]> = [
      ['web_workspace', t('云端工作区')],
      ['computer_node', t('电脑节点')],
      ['service_job', t('企业定时任务')],
    ]
    const userOptions: Array<[string, string]> = activeUsers.map((u) => [u.id, u.email ? `${u.name} (${u.email})` : u.name])
    const jobOptions: Array<[string, string]> = serviceJobs.map((j): [string, string] => [j.id, j.name])
    const userSelect = select(userOptions, targetUserId, (v) => {
      targetUserId = v
      setFieldError(userSelect, userErr, '')
      drawDynamicFields()
    }, t('关联成员'))

    const drawDynamicFields = (): void => {
      setFieldError(null, targetErr, '')
      if (targetKind === 'service_job') {
        activeDeviceSelect = null
        activeJobSelect = select(jobOptions.length > 0 ? jobOptions : [['', t('暂无企业定时任务')]], targetJobId, (v) => {
          targetJobId = v
          setFieldError(activeJobSelect, targetErr, '')
        }, t('目标定时任务'))
        userFieldHost.replaceChildren(callout('info', t('企业定时任务将自动关联对应服务账号的责任人作为默认告警与审批归属，无需手动指定成员。')))
        jobFieldHost.replaceChildren(field(t('目标定时任务'), activeJobSelect, null, targetErr))
        deviceFieldHost.replaceChildren()
      } else if (targetKind === 'computer_node') {
        activeJobSelect = null
        const userDevs = activeDevices.filter((d) => d.user_id === targetUserId)
        const devOptions: Array<[string, string]> = userDevs.map((d): [string, string] => [
          d.id,
          `${d.hostname ?? d.id}${d.device_kind === 'computer_node' ? ' · ' + t('电脑节点') : ''}`,
        ])
        if (existing?.targetDeviceId && targetUserId === initialTargetUserId && !userDevs.some((d) => d.id === existing.targetDeviceId)) {
          devOptions.unshift([existing.targetDeviceId, tf('{name}（已离线）', { name: existing.targetDeviceId })])
          if (targetDeviceId === '') targetDeviceId = existing.targetDeviceId
        } else if (targetDeviceId !== '' && !userDevs.some((d) => d.id === targetDeviceId)) {
          targetDeviceId = userDevs[0]?.id ?? ''
        } else if (targetDeviceId === '' && userDevs.length > 0) {
          targetDeviceId = userDevs[0]?.id ?? ''
        }
        if (devOptions.length === 0) {
          devOptions.push(['', t('该成员暂无在线设备')])
        }
        activeDeviceSelect = select(devOptions, targetDeviceId, (v) => {
          targetDeviceId = v
          setFieldError(activeDeviceSelect, targetErr, '')
        }, t('目标电脑节点'))
        userFieldHost.replaceChildren(field(t('关联成员'), userSelect, null, userErr))
        jobFieldHost.replaceChildren()
        deviceFieldHost.replaceChildren(field(t('目标电脑节点'), activeDeviceSelect, null, targetErr))
      } else {
        activeJobSelect = null
        activeDeviceSelect = null
        userFieldHost.replaceChildren(field(t('关联成员'), userSelect, null, userErr))
        jobFieldHost.replaceChildren()
        deviceFieldHost.replaceChildren()
      }
    }
    drawDynamicFields()

    void openDialog({
      title: isCreate ? t('新增 IM 渠道绑定') : t('编辑 IM 渠道绑定'),
      isDirty: () => chatInput.value.trim() !== (existing?.externalChatId ?? '')
        || provider !== initialProvider
        || targetKind !== initialTargetKind
        || (targetKind !== 'service_job' && targetUserId !== initialTargetUserId)
        || (targetKind === 'service_job' && targetJobId !== initialTargetJobId)
        || (targetKind === 'computer_node' && targetDeviceId !== initialTargetDeviceId),
      build: (close) => ({
        body: [
          field(t('IM 平台'), select(providerOptions, provider, (v) => { provider = v as 'feishu' | 'dingtalk' | 'wecom' }, t('IM 平台'))),
          field(t('外部会话 ID'), chatInput, t('填写飞书 chat_id、钉钉 conversationId 或企业微信会话 ID；将机器人拉入未绑定群并发送 /chatid 可自助获取'), chatErr),
          field(t('目标类型'), select(targetKindOptions, targetKind, (v) => {
            targetKind = v as 'service_job' | 'web_workspace' | 'computer_node'
            drawDynamicFields()
          }, t('目标类型'))),
          userFieldHost,
          jobFieldHost,
          deviceFieldHost,
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (ev) => {
              const externalChatId = chatInput.value.trim()
              if (setFieldError(chatInput, chatErr, externalChatId === '' ? t('请填写外部会话 ID') : '')) { chatInput.focus(); return }
              if (targetKind !== 'service_job' && setFieldError(userSelect, userErr, targetUserId === '' ? t('请选择关联成员') : '')) { userSelect.focus(); return }
              if (targetKind === 'service_job' && setFieldError(activeJobSelect, targetErr, targetJobId === '' ? t('请选择目标定时任务') : '')) { activeJobSelect?.focus(); return }
              if (targetKind === 'computer_node' && setFieldError(activeDeviceSelect, targetErr, targetDeviceId === '' ? t('请选择目标电脑节点') : '')) { activeDeviceSelect?.focus(); return }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                try {
                  const payload = {
                    provider,
                    externalChatId,
                    targetKind,
                    targetUserId: targetKind === 'service_job' ? '' : targetUserId,
                    ...(targetKind === 'service_job' ? { targetJobId, targetDeviceId: null } : {}),
                    ...(targetKind === 'computer_node' ? { targetDeviceId, targetJobId: null } : {}),
                    ...(targetKind === 'web_workspace' ? { targetDeviceId: null, targetJobId: null } : {}),
                    enabled: existing?.enabled ?? true,
                  }
                  if (isCreate) {
                    await api('POST', '/admin/api/im-bindings', payload)
                    toast(t('IM 渠道绑定已创建'))
                  } else {
                    await api('PUT', `/admin/api/im-bindings/${encodeURIComponent(existing.id)}`, payload)
                    toast(t('IM 渠道绑定已更新'))
                  }
                  close(true)
                  await ctx.refresh()
                } catch (err) {
                  toast(errorMessage(err), 'bad')
                }
              })
            },
          }),
        ],
      }),
    })
  }

  const toggleBinding = async (row: ConsoleImBindingRecord, next: boolean, sw: HTMLButtonElement): Promise<void> => {
    if (togglingIds.has(row.id)) return
    togglingIds.add(row.id)
    sw.disabled = true
    try {
      await api('PUT', `/admin/api/im-bindings/${encodeURIComponent(row.id)}`, {
        provider: row.provider,
        externalChatId: row.externalChatId,
        ...(row.externalThreadId !== undefined && row.externalThreadId !== null ? { externalThreadId: row.externalThreadId } : {}),
        ...(row.externalUserId !== undefined && row.externalUserId !== null ? { externalUserId: row.externalUserId } : {}),
        targetKind: row.targetKind,
        targetUserId: row.targetUserId,
        targetJobId: row.targetJobId,
        targetDeviceId: row.targetDeviceId,
        enabled: next,
      })
      toast(next ? t('IM 渠道绑定已启用') : t('IM 渠道绑定已暂停'))
      await ctx.refresh()
    } catch (err) {
      toast(errorMessage(err), 'bad')
    } finally {
      togglingIds.delete(row.id)
      sw.disabled = false
    }
  }

  const deleteBinding = async (row: ConsoleImBindingRecord, btn: HTMLButtonElement): Promise<void> => {
    const ok = await confirmAction({
      title: t('删除 IM 渠道绑定'),
      text: tf('确定删除会话「{chat}」的 IM 渠道绑定？删除后该群聊消息不再触发任务', { chat: row.externalChatId }),
      confirmLabel: t('确认删除'),
      danger: true,
    })
    if (!ok) return
    await busy(btn, async () => {
      await api('DELETE', `/admin/api/im-bindings/${encodeURIComponent(row.id)}`)
      toast(t('IM 渠道绑定已删除'))
      await ctx.refresh()
    })
  }

  const publicOrigin = (bindingsResp.publicUrl ?? ctx.me.publicUrl ?? location.origin).replace(/\/+$/u, '')
  const feishuUrl = `${publicOrigin}/v1/im/feishu/webhook`
  const dingtalkUrl = `${publicOrigin}/v1/im/dingtalk/webhook`
  const wecomUrl = `${publicOrigin}/v1/im/wecom/webhook`
  const isLoopback = isLoopbackOriginUrl(publicOrigin)

  const statusBadgeFor = (ok: boolean | undefined): HTMLSpanElement =>
    badge(ok === true ? t('已配置密钥') : t('未配置密钥'), ok === true ? 'ok' : 'plain')

  const webhookRow = (url: string, ok: boolean | undefined, envHint: string): HTMLElement => h('div', { class: 'im-webhook-row' },
    h('div', { class: 'title-line' },
      h('code', { class: 'mono' }, url),
      copyButton(url, { iconOnly: true }),
      statusBadgeFor(ok)),
    ok !== true ? h('div', { class: 'cell-sub mono' }, envHint) : null)

  const ingressPanel = panel({
    title: t('回调入口地址'),
    description: t('在对应 IM 开放平台配置下方回调地址与服务端密钥后，拉机器人入群发送 /chatid 即可自助获取外部会话 ID'),
    body: [
      isLoopback
        ? callout('warn', t('当前回调地址为本机回环地址（127.0.0.1 / localhost），IM 平台云端无法直接回调；请在服务端配置可访问的公网或内网域名 DSMATRIX_PUBLIC_URL。'))
        : null,
      h('dl', { class: 'props' },
        h('dt', {}, t('飞书')), h('dd', {}, webhookRow(feishuUrl, configured.feishu, 'DSMATRIX_IM_FEISHU_VERIFICATION_TOKEN / DSMATRIX_IM_FEISHU_ENCRYPT_KEY')),
        h('dt', {}, t('钉钉')), h('dd', {}, webhookRow(dingtalkUrl, configured.dingtalk, 'DSMATRIX_IM_DINGTALK_SIGN_SECRET')),
        h('dt', {}, t('企业微信')), h('dd', {}, webhookRow(wecomUrl, configured.wecom, 'DSMATRIX_IM_WECOM_TOKEN / DSMATRIX_IM_WECOM_AES_KEY / DSMATRIX_IM_WECOM_CORP_ID'))),
    ].filter(Boolean),
  })

  const bindingsTable = table<ConsoleImBindingRecord>(
    [
      { label: t('IM 平台'), cell: (row) => badge(providerLabel(row.provider), 'plain') },
      { label: t('外部会话 ID'), cell: (row) => h('span', { class: 'mono' }, row.externalChatId) },
      { label: t('目标类型'), cell: (row) => badge(targetKindLabel(row.targetKind), 'plain') },
      {
        label: t('目标对象'),
        cell: (row) => h('div', {},
          h('div', { class: 'cell-title' }, row.targetJobId
            ? (row.targetJobName ?? jobNameById.get(row.targetJobId) ?? row.targetJobId)
            : (row.targetUserName ?? userNameById.get(row.targetUserId) ?? row.targetUserId)),
          row.targetJobId ? h('div', { class: 'cell-sub' }, tf('责任人：{name}', { name: row.targetUserName ?? userNameById.get(row.targetUserId) ?? row.targetUserId })) : null,
          row.targetDeviceId ? h('div', { class: 'cell-sub mono' }, row.targetDeviceName ?? row.targetDeviceId) : null),
      },
      {
        label: t('启用状态'),
        cell: (row) => canEdit
          ? switchControl({
            checked: row.enabled,
            label: tf('切换 {chat} 启用状态', { chat: row.externalChatId }),
            onchange: (next, ev) => { void toggleBinding(row, next, ev.currentTarget as HTMLButtonElement) },
          })
          : badge(row.enabled ? t('已启用') : t('已暂停'), row.enabled ? 'ok' : 'plain'),
      },
      { label: t('创建时间'), className: 'num', cell: (row) => timestamp(row.createdAt) },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => canEdit
          ? h('div', { class: 'row-actions' },
            button(t('编辑'), { kind: 'small', onclick: () => openBindingDialog(row) }),
            button(t('删除'), {
              kind: 'small danger-outline',
              onclick: (ev) => { void deleteBinding(row, ev.currentTarget as HTMLButtonElement) },
            }))
          : '—',
      },
    ],
    bindings,
    {
      emptyState: empty({
        iconName: 'gateway',
        title: t('暂无 IM 渠道绑定'),
        text: t('绑定飞书、钉钉或企业微信会话后，成员可在群聊中直接派发任务并接收审批通知卡片'),
        action: canEdit ? button(t('新增绑定'), { iconName: 'plus', onclick: () => openBindingDialog() }) : null,
      }),
    },
  )

  ctx.render([{ label: t('IM 渠道绑定') }], [
    pageHead({
      title: t('IM 渠道绑定'),
      actions: canEdit ? [button(t('新增绑定'), { kind: 'primary', iconName: 'plus', onclick: () => openBindingDialog() })] : [],
    }),
    !canEdit ? readOnlyBanner(t('仅系统管理员可维护 IM 渠道绑定；当前角色仅支持只读查看')) : null,
    ingressPanel,
    panel({ title: t('绑定列表'), body: bindingsTable, flush: true }),
  ].filter(Boolean))
}
