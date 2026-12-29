import { encodeQrMatrix, qrMatrixToSvgPath } from '@dsmatrix/protocol/qr-matrix'
import { api, errorMessage, isLoopbackOriginUrl } from './api.ts'
import { t, tf } from './i18n.ts'
import { orgTreePicker, type ExtraSelectedTarget } from './org-tree.ts'
import {
  badge, busy, button, callout, checkboxCard, confirmAction, copyButton, empty, field, h, openDialog, pageHead, panel, readOnlyBanner, segmentedControl, select, setFieldError, switchControl, table, timestamp, toast,
} from './ui.ts'
import type {
  ConsoleContext,
  ConsoleImBindingRecord,
  ConsoleUserRecord,
  DepartmentRecord,
  ImChannelAccountRecord,
  ScheduledJobRecord,
  TargetRef,
} from './types.ts'

interface ImCapabilitySummary {
  scopes?: string[]
  provisionModes?: string[]
  streamingMode?: string
  interactiveButtons?: boolean
  proactivePush?: boolean
  listGroups?: boolean
  supportsThreads?: boolean
  maxTextBytes?: number
}

interface ReusableIdentityProviders {
  feishu?: {
    configured: boolean
    appId: string
    platform: 'feishu' | 'lark'
    apiUrl: string
    accountsUrl: string
  }
  dingtalk?: {
    configured: boolean
    clientId: string
    apiUrl: string
    oapiUrl: string
  }
}

interface ImChannelsResponse {
  gatewayConfigured: boolean
  maxPersonalAccounts: number
  activePersonalAccounts: number
  capabilities?: Record<string, ImCapabilitySummary>
  reusableIdentityProviders?: ReusableIdentityProviders
  accounts: ImChannelAccountRecord[]
}

interface DoctorIssueItem {
  code: string
  message: string
  fixUrl?: string
}

interface ProvisionStartResponse {
  sessionId: string
  qrContent: string
  userCode?: string
  expiresAt: number
}

interface ProvisionPollResponse {
  status: 'pending' | 'scanned' | 'confirmed' | 'expired' | 'denied'
  reason?: string
  account?: ImChannelAccountRecord
}

function providerLabel(provider: string): string {
  switch (provider) {
    case 'feishu': return t('飞书')
    case 'dingtalk': return t('钉钉')
    case 'wecom': return t('企业微信')
    case 'weixin': return t('微信')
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

function accountStatusBadge(status: string): HTMLSpanElement {
  switch (status) {
    case 'connected': return badge(t('已连接'), 'ok')
    case 'connecting': return badge(t('连接中'), 'warn')
    case 'error': return badge(t('连接异常'), 'bad')
    case 'disconnected': return badge(t('已断开'), 'plain')
    default: return badge(t('待初始化'), 'plain')
  }
}

function renderLocalQrSvg(content: string): SVGSVGElement {
  const matrix = encodeQrMatrix(content)
  const { size, pathData } = qrMatrixToSvgPath(matrix)
  const svgNs = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(svgNs, 'svg')
  svg.setAttribute('viewBox', `0 0 ${String(size)} ${String(size)}`)
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', t('扫码二维码'))
  svg.classList.add('im-qr-svg')
  const path = document.createElementNS(svgNs, 'path')
  path.setAttribute('d', pathData)
  path.setAttribute('fill', 'currentColor')
  svg.appendChild(path)
  return svg
}

function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch (_badUrl) {
    // Reject non-HTTP(S) links inside diagnostic dialogs.
    return false
  }
}

export async function render(ctx: ConsoleContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canEdit = ctx.canManageSystem()
  const canRevoke = ctx.canManageSystem() || ctx.canManageSecurity()

  const [bindingsResp, channelsResp, users, depts, jobs, devices] = await Promise.all([
    api<{ bindings: ConsoleImBindingRecord[]; configured?: { feishu?: boolean; dingtalk?: boolean; wecom?: boolean }; gatewayConfigured?: boolean; publicUrl?: string }>('GET', '/admin/api/im-bindings', undefined, reqOpts),
    api<ImChannelsResponse>('GET', '/admin/api/im-channels', undefined, reqOpts).catch(() => ({
      gatewayConfigured: false,
      maxPersonalAccounts: 100,
      activePersonalAccounts: 0,
      capabilities: {} as Record<string, ImCapabilitySummary>,
      reusableIdentityProviders: {} as ReusableIdentityProviders,
      accounts: [] as ImChannelAccountRecord[],
    })),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts).catch(() => [] as ConsoleUserRecord[]),
    api<DepartmentRecord[]>('GET', '/admin/api/departments', undefined, reqOpts).catch(() => [] as DepartmentRecord[]),
    api<ScheduledJobRecord[]>('GET', '/admin/api/schedules', undefined, reqOpts).catch(() => [] as ScheduledJobRecord[]),
    api<Array<{ id: string; user_id?: string; hostname?: string; status?: string; device_kind?: string }>>('GET', '/admin/api/devices', undefined, reqOpts).catch(() => []),
  ])
  if (ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) return

  const bindings = Array.isArray(bindingsResp.bindings) ? bindingsResp.bindings : []
  const accounts = Array.isArray(channelsResp.accounts) ? channelsResp.accounts : []
  const capabilities = channelsResp.capabilities ?? {}
  const reusable = channelsResp.reusableIdentityProviders ?? {}
  const tenantAccounts = accounts.filter((a) => a.scope === 'tenant')
  const personalAccounts = accounts.filter((a) => a.scope === 'user')
  const configured = bindingsResp.configured ?? {}
  const activeUsers = users.filter((u) => u.status === 'active' && u.role !== 'secadmin' && u.role !== 'auditor')
  const activeDevices = devices.filter((d) => d.status === 'active')
  const serviceJobs = jobs.filter((j) => j.source_kind !== 'personal_synced')
  const userNameById = new Map(users.map((u) => [u.id, u.name]))
  const deptNameById = new Map(depts.map((d) => [d.id, d.name]))
  const jobNameById = new Map(jobs.map((j) => [j.id, j.name]))
  const accountById = new Map(accounts.map((a) => [a.id, a]))
  const togglingIds = new Set<string>()

  const createAllowlistPicker = (initialUserIds: readonly string[], initialDeptIds: readonly string[], onChange?: () => void) => {
    const selected: TargetRef[] = [
      ...initialDeptIds.map((id): TargetRef => ({ type: 'department', id })),
      ...initialUserIds.map((id): TargetRef => ({ type: 'user', id })),
    ]
    const activeUserIdSet = new Set(activeUsers.map((u) => u.id))
    const deptIdSet = new Set(depts.map((d) => d.id))
    const extraSelected: ExtraSelectedTarget[] = [
      ...initialDeptIds
        .filter((id) => !deptIdSet.has(id))
        .map((id): ExtraSelectedTarget => ({ type: 'department', id, label: deptNameById.get(id) ?? id, badge: t('历史部门') })),
      ...initialUserIds
        .filter((id) => !activeUserIdSet.has(id))
        .map((id): ExtraSelectedTarget => ({ type: 'user', id, label: userNameById.get(id) ?? id, badge: t('历史成员') })),
    ]
    const picker = orgTreePicker({
      orgName: ctx.me.organization?.name ?? '',
      departments: depts,
      users: activeUsers,
      mode: 'multi',
      allowTenant: false,
      allowDepartment: true,
      allowUser: true,
      selected,
      extraSelected,
      compact: true,
      showSelectedPane: true,
      searchPlaceholder: t('搜索成员或部门'),
      onChange,
    })
    const getIds = (): { allowedUserIds: string[]; allowedDeptIds: string[] } => {
      const items = picker.getSelected()
      return {
        allowedUserIds: items.filter((it) => it.type === 'user' && it.id).map((it) => it.id),
        allowedDeptIds: items.filter((it) => it.type === 'department' && it.id).map((it) => it.id),
      }
    }
    const signature = (userIds: readonly string[], deptIds: readonly string[]): string =>
      `${[...deptIds].sort().join(',')}|${[...userIds].sort().join(',')}`
    const initialSig = signature(initialUserIds, initialDeptIds)
    return {
      element: picker.element,
      getIds,
      isDirty: () => {
        const cur = getIds()
        return signature(cur.allowedUserIds, cur.allowedDeptIds) !== initialSig
      },
    }
  }

  const openWecomAccountDialog = (existing?: ImChannelAccountRecord): void => {
    const isCreate = existing === undefined
    const labelErr = h('div', { class: 'error', role: 'alert' })
    const botIdErr = h('div', { class: 'error', role: 'alert' })
    const secretErr = h('div', { class: 'error', role: 'alert' })
    const labelInput = h('input', {
      type: 'text',
      value: existing?.label ?? t('企业微信机器人'),
      placeholder: t('例如：研发中心企微机器人'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(labelInput, labelErr, '') },
    })
    const botIdInput = h('input', {
      type: 'text',
      value: existing?.externalBotId ?? '',
      placeholder: t('填写企业微信 AI Bot ID'),
      oninput: () => { setFieldError(botIdInput, botIdErr, '') },
    })
    const secretInput = h('input', {
      type: 'password',
      value: '',
      autocomplete: 'new-password',
      placeholder: isCreate ? t('填写 AI Bot Secret') : t('留空保持原有密钥不变'),
      oninput: () => { setFieldError(secretInput, secretErr, '') },
    })
    let enabled = existing?.enabled ?? true

    void openDialog({
      title: isCreate ? t('新增企业微信 AI Bot 长连接') : t('编辑企业微信 AI Bot 长连接'),
      isDirty: () => labelInput.value.trim() !== (existing?.label ?? t('企业微信机器人'))
        || botIdInput.value.trim() !== (existing?.externalBotId ?? '')
        || secretInput.value.trim() !== ''
        || enabled !== (existing?.enabled ?? true),
      build: (close) => ({
        body: [
          field(t('通道名称'), labelInput, null, labelErr),
          field(t('Bot ID'), botIdInput, t('在企业微信管理后台「智能机器人」中获取'), botIdErr),
          field(t('Bot Secret'), secretInput, t('密钥将加密存储于服务端，仅下发给独立 IM 网关进程'), secretErr),
          field(t('启用状态'), checkboxCard({
            checked: enabled,
            title: t('保存后立即启用长连接'),
            onchange: (next) => { enabled = next },
          })),
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (ev) => {
              const label = labelInput.value.trim()
              const botId = botIdInput.value.trim()
              const secret = secretInput.value.trim()
              if (setFieldError(labelInput, labelErr, label === '' ? t('请填写通道名称') : '')) { labelInput.focus(); return }
              if (setFieldError(botIdInput, botIdErr, botId === '' ? t('请填写 Bot ID') : '')) { botIdInput.focus(); return }
              if (isCreate && setFieldError(secretInput, secretErr, secret === '' ? t('请填写 Bot Secret') : '')) { secretInput.focus(); return }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                try {
                  const credentials: Record<string, string> = { botId }
                  if (secret !== '') credentials['secret'] = secret
                  const payload = {
                    provider: 'wecom',
                    label,
                    externalBotId: botId,
                    credentials,
                    enabled,
                  }
                  if (isCreate) {
                    await api('POST', '/admin/api/im-channels', payload)
                    toast(t('企业微信 AI Bot 通道已创建'))
                  } else {
                    await api('PUT', `/admin/api/im-channels/${encodeURIComponent(existing.id)}`, payload)
                    toast(t('企业微信 AI Bot 通道已更新'))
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

  const openFeishuQrProvisionDialog = (label: string, initialProduct: 'feishu' | 'lark'): void => {
    let product: 'feishu' | 'lark' = initialProduct
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    let activeAbort: AbortController | undefined
    let runSeq = 0
    let closed = false
    const stageHost = h('div', { class: 'im-qr-wrap' })
    const productHost = h('div')

    const stopPolling = (): void => {
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer)
        pollTimer = undefined
      }
      activeAbort?.abort()
      activeAbort = undefined
    }

    const renderProductCtrl = (): void => {
      productHost.replaceChildren(segmentedControl([
        { id: 'feishu', label: t('飞书国内版') },
        { id: 'lark', label: t('Lark 国际版') },
      ], product, {
        ariaLabel: t('目标版本'),
        onchange: (v) => {
          product = v as 'feishu' | 'lark'
          renderProductCtrl()
          void runProvision()
        },
      }))
    }

    let closeDialogRef: ((ok?: boolean) => void) | undefined

    const runProvision = async (): Promise<void> => {
      stopPolling()
      const seq = ++runSeq
      const controller = new AbortController()
      activeAbort = controller
      stageHost.replaceChildren(h('div', { class: 'cell-sub' }, t('正在生成飞书扫码创建二维码...')))
      try {
        const started = await api<ProvisionStartResponse>('POST', '/admin/api/im-channels/provision/start', {
          provider: 'feishu',
          label,
          product,
        }, { signal: controller.signal })
        if (closed || seq !== runSeq) return
        const qrNode = renderLocalQrSvg(started.qrContent)
        const statusLine = h('div', { class: 'cell-sub' }, t('请使用飞书或 Lark 手机端扫码并确认创建机器人应用'))
        const qrChildren: HTMLElement[] = [h('div', { class: 'im-qr-box' }, qrNode)]
        if (started.userCode) {
          qrChildren.push(h('div', { class: 'im-qr-code-row' },
            h('span', { class: 'cell-sub' }, t('配对码：')),
            h('code', { class: 'mono' }, started.userCode),
            copyButton(started.userCode, { iconOnly: true })))
        }
        qrChildren.push(statusLine)
        if (isSafeExternalUrl(started.qrContent)) {
          qrChildren.push(h('a', { href: started.qrContent, target: '_blank', rel: 'noopener noreferrer' }, t('在浏览器打开授权页')))
        }
        stageHost.replaceChildren(...qrChildren)

        const pollOnce = async (): Promise<void> => {
          if (closed || seq !== runSeq) return
          try {
            const polled = await api<ProvisionPollResponse>(
              'GET',
              `/admin/api/im-channels/provision/poll/${encodeURIComponent(started.sessionId)}`,
              undefined,
              { signal: controller.signal },
            )
            if (closed || seq !== runSeq) return
            if (polled.status === 'confirmed') {
              stopPolling()
              toast(t('飞书机器人通道已创建并开始连接'))
              closeDialogRef?.(true)
              await ctx.refresh()
              return
            }
            if (polled.status === 'expired' || polled.status === 'denied') {
              stopPolling()
              statusLine.textContent = polled.status === 'expired'
                ? t('二维码已过期，请重新生成')
                : t('授权已取消或被拒绝，请重新发起')
              return
            }
            statusLine.textContent = polled.status === 'scanned'
              ? t('已扫码，请在手机端确认授权')
              : t('请使用飞书或 Lark 手机端扫码并确认创建机器人应用')
            pollTimer = setTimeout(() => { void pollOnce() }, 2500)
          } catch (err) {
            if (!closed && seq === runSeq) {
              stopPolling()
              statusLine.textContent = errorMessage(err)
            }
          }
        }
        pollTimer = setTimeout(() => { void pollOnce() }, 2500)
      } catch (err) {
        if (!closed && seq === runSeq) {
          stageHost.replaceChildren(callout('bad', errorMessage(err)))
        }
      }
    }

    renderProductCtrl()
    void openDialog({
      title: t('扫码创建飞书 / Lark 机器人'),
      build: (close) => {
        closeDialogRef = close
        const regenerateBtn = button(t('重新生成二维码'), {
          onclick: () => { void runProvision() },
        })
        void runProvision()
        return {
          body: [
            field(t('目标版本'), productHost),
            stageHost,
          ],
          actions: [
            regenerateBtn,
            button(t('关闭'), { kind: 'primary', autofocus: true, onclick: () => close() }),
          ],
        }
      },
    }).finally(() => {
      closed = true
      stopPolling()
    })
  }

  const openFeishuAccountDialog = (existing?: ImChannelAccountRecord): void => {
    const isCreate = existing === undefined
    const feishuReusable = reusable.feishu?.configured === true
    let mode: 'reuse' | 'qr' | 'credentials' = isCreate
      ? (feishuReusable ? 'reuse' : 'credentials')
      : 'credentials'
    const initialPlatform: 'feishu' | 'lark' = existing?.platform ?? reusable.feishu?.platform ?? 'feishu'
    let platform: 'feishu' | 'lark' = initialPlatform
    let enabled = existing?.enabled ?? true

    const labelErr = h('div', { class: 'error', role: 'alert' })
    const appIdErr = h('div', { class: 'error', role: 'alert' })
    const secretErr = h('div', { class: 'error', role: 'alert' })
    const labelInput = h('input', {
      type: 'text',
      value: existing?.label ?? t('飞书机器人'),
      placeholder: t('例如：公司全员飞书机器人'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(labelInput, labelErr, '') },
    })
    const appIdInput = h('input', {
      type: 'text',
      value: existing?.externalBotId ?? '',
      placeholder: t('填写飞书 App ID（例如 cli_xxx）'),
      oninput: () => { setFieldError(appIdInput, appIdErr, '') },
    })
    const appSecretInput = h('input', {
      type: 'password',
      value: '',
      autocomplete: 'new-password',
      placeholder: isCreate ? t('填写飞书 App Secret') : t('留空保持原有密钥不变'),
      oninput: () => { setFieldError(appSecretInput, secretErr, '') },
    })
    const modeHost = h('div')
    const bodyHost = h('div', { class: 'schedule-field-stack' })
    const enabledHost = h('div')
    let submitBtnRef: HTMLButtonElement | undefined

    const makePlatformControl = (): HTMLDivElement => {
      const pHost = h('div')
      const drawPlatform = (): void => {
        pHost.replaceChildren(segmentedControl([
          { id: 'feishu', label: t('飞书国内版') },
          { id: 'lark', label: t('Lark 国际版') },
        ], platform, {
          ariaLabel: t('目标版本'),
          onchange: (v) => {
            platform = v as 'feishu' | 'lark'
            drawPlatform()
          },
        }))
      }
      drawPlatform()
      return pHost
    }

    const renderModeBody = (): void => {
      if (mode === 'reuse') {
        bodyHost.replaceChildren(
          callout('info', tf('将直接复用当前身份源应用凭据（App ID：{appId}，版本：{platform}），确保员工 union_id 与通讯录完全一致。', {
            appId: reusable.feishu?.appId ?? '',
            platform: reusable.feishu?.platform === 'lark' ? 'Lark' : t('飞书'),
          })),
        )
      } else if (mode === 'qr') {
        bodyHost.replaceChildren(
          callout('info', t('点击「开始扫码」后将生成本地 SVG 二维码，扫码确认后服务端加密保存新创建机器人应用的凭据。')),
          field(t('目标版本'), makePlatformControl()),
        )
      } else {
        const nodes: HTMLElement[] = []
        if (existing?.reusedIdentity === true) {
          nodes.push(callout('info', t('当前编辑的是复用身份源创建的通道，端点地址随身份源只读同步。')))
        }
        nodes.push(
          field(t('目标版本'), makePlatformControl()),
          field(t('App ID'), appIdInput, null, appIdErr),
          field(t('App Secret'), appSecretInput, t('密钥将加密存储于服务端，仅下发给独立 IM 网关进程'), secretErr),
        )
        bodyHost.replaceChildren(...nodes)
      }
      if (mode !== 'qr') {
        enabledHost.replaceChildren(field(t('启用状态'), checkboxCard({
          checked: enabled,
          title: t('保存后立即启用长连接'),
          onchange: (next) => { enabled = next },
        })))
      } else {
        enabledHost.replaceChildren()
      }
      if (submitBtnRef !== undefined) {
        submitBtnRef.textContent = mode === 'qr' ? t('开始扫码') : t('保存')
      }
    }

    const modeOptions: Array<{ id: string; label: string }> = []
    if (isCreate && feishuReusable) modeOptions.push({ id: 'reuse', label: t('复用身份源') })
    if (isCreate && channelsResp.gatewayConfigured) modeOptions.push({ id: 'qr', label: t('扫码创建') })
    modeOptions.push({ id: 'credentials', label: t('手工录入') })

    const renderModeCtrl = (): void => {
      modeHost.replaceChildren(segmentedControl(modeOptions, mode, {
        ariaLabel: t('接入方式'),
        onchange: (v) => {
          mode = v as 'reuse' | 'qr' | 'credentials'
          renderModeCtrl()
          renderModeBody()
        },
      }))
    }

    renderModeCtrl()
    renderModeBody()

    void openDialog({
      title: isCreate ? t('新增飞书 / Lark 长连接') : t('编辑飞书 / Lark 长连接'),
      isDirty: () => labelInput.value.trim() !== (existing?.label ?? t('飞书机器人'))
        || platform !== initialPlatform
        || appIdInput.value.trim() !== (existing?.externalBotId ?? '')
        || appSecretInput.value.trim() !== ''
        || enabled !== (existing?.enabled ?? true),
      build: (close) => {
        const submitBtn = button(mode === 'qr' ? t('开始扫码') : t('保存'), {
          kind: 'primary',
          onclick: (ev) => {
            const label = labelInput.value.trim()
            if (setFieldError(labelInput, labelErr, label === '' ? t('请填写通道名称') : '')) { labelInput.focus(); return }
            if (mode === 'qr') {
              close(true)
              openFeishuQrProvisionDialog(label, platform)
              return
            }
            if (mode === 'credentials') {
              const appId = appIdInput.value.trim()
              const appSecret = appSecretInput.value.trim()
              if (setFieldError(appIdInput, appIdErr, appId === '' ? t('请填写 App ID') : '')) { appIdInput.focus(); return }
              if (isCreate && setFieldError(appSecretInput, secretErr, appSecret === '' ? t('请填写 App Secret') : '')) { appSecretInput.focus(); return }
            }
            const btn = ev.currentTarget as HTMLButtonElement
            void busy(btn, async () => {
              try {
                if (mode === 'reuse') {
                  await api('POST', '/admin/api/im-channels', {
                    provider: 'feishu',
                    label,
                    reuseIdentity: true,
                    enabled,
                  })
                  toast(t('飞书机器人通道已创建'))
                } else {
                  const appId = appIdInput.value.trim()
                  const appSecret = appSecretInput.value.trim()
                  const credentials: Record<string, string> = { appId, platform }
                  if (appSecret !== '') credentials['appSecret'] = appSecret
                  const payload = {
                    provider: 'feishu',
                    label,
                    externalBotId: appId,
                    credentials,
                    enabled,
                  }
                  if (isCreate) {
                    await api('POST', '/admin/api/im-channels', payload)
                    toast(t('飞书机器人通道已创建'))
                  } else {
                    await api('PUT', `/admin/api/im-channels/${encodeURIComponent(existing.id)}`, payload)
                    toast(t('飞书机器人通道已更新'))
                  }
                }
                close(true)
                await ctx.refresh()
              } catch (err) {
                toast(errorMessage(err), 'bad')
              }
            })
          },
        })
        submitBtnRef = submitBtn

        return {
          body: [
            field(t('通道名称'), labelInput, null, labelErr),
            modeOptions.length > 1 ? field(t('接入方式'), modeHost) : null,
            bodyHost,
            enabledHost,
          ].filter(Boolean),
          actions: [
            button(t('取消'), { onclick: () => close() }),
            submitBtn,
          ],
        }
      },
    })
  }

  const openDingTalkAccountDialog = (existing?: ImChannelAccountRecord): void => {
    const isCreate = existing === undefined
    const dingReusable = reusable.dingtalk?.configured === true
    let mode: 'reuse' | 'credentials' = isCreate && dingReusable ? 'reuse' : 'credentials'
    let enabled = existing?.enabled ?? true
    const initialCardTemplateId = existing?.cardTemplateId ?? ''

    const labelErr = h('div', { class: 'error', role: 'alert' })
    const clientIdErr = h('div', { class: 'error', role: 'alert' })
    const secretErr = h('div', { class: 'error', role: 'alert' })
    const labelInput = h('input', {
      type: 'text',
      value: existing?.label ?? t('钉钉机器人'),
      placeholder: t('例如：研发中心钉钉机器人'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(labelInput, labelErr, '') },
    })
    const clientIdInput = h('input', {
      type: 'text',
      value: existing?.externalBotId ?? '',
      placeholder: t('填写钉钉 Client ID（AppKey）'),
      oninput: () => { setFieldError(clientIdInput, clientIdErr, '') },
    })
    const clientSecretInput = h('input', {
      type: 'password',
      value: '',
      autocomplete: 'new-password',
      placeholder: isCreate ? t('填写钉钉 Client Secret（AppSecret）') : t('留空保持原有密钥不变'),
      oninput: () => { setFieldError(clientSecretInput, secretErr, '') },
    })
    const cardTemplateInput = h('input', {
      type: 'text',
      value: initialCardTemplateId,
      placeholder: t('可选：填写 AI Card 模板 ID 以启用流式卡片更新'),
    })
    const modeHost = h('div')
    const bodyHost = h('div', { class: 'schedule-field-stack' })

    const cardTemplateAdvanced = h('details', { class: 'schedule-advanced', ...(initialCardTemplateId !== '' ? { open: '' } : {}) },
      h('summary', { class: 'schedule-advanced-summary' }, t('高级选项：AI Card 流式卡片模板（可选）')),
      h('div', { class: 'schedule-advanced-body' },
        field(t('AI Card 模板 ID（可选）'), cardTemplateInput)))

    const renderModeBody = (): void => {
      if (mode === 'reuse') {
        bodyHost.replaceChildren(
          callout('info', tf('将直接复用当前身份源应用凭据（Client ID：{clientId}）开启 Stream 长连接。', {
            clientId: reusable.dingtalk?.clientId ?? '',
          })),
          cardTemplateAdvanced,
        )
        return
      }
      const nodes: HTMLElement[] = []
      if (existing?.reusedIdentity === true) {
        nodes.push(callout('info', t('当前编辑的是复用身份源创建的通道，端点地址随身份源只读同步。')))
      }
      nodes.push(
        field(t('Client ID'), clientIdInput, null, clientIdErr),
        field(t('Client Secret'), clientSecretInput, t('密钥将加密存储于服务端，仅下发给独立 IM 网关进程'), secretErr),
        cardTemplateAdvanced,
      )
      bodyHost.replaceChildren(...nodes)
    }

    const renderModeCtrl = (): void => {
      modeHost.replaceChildren(segmentedControl([
        { id: 'reuse', label: t('复用身份源') },
        { id: 'credentials', label: t('手工录入') },
      ], mode, {
        ariaLabel: t('接入方式'),
        onchange: (v) => {
          mode = v as 'reuse' | 'credentials'
          renderModeCtrl()
          renderModeBody()
        },
      }))
    }

    renderModeCtrl()
    renderModeBody()

    void openDialog({
      title: isCreate ? t('新增钉钉 Stream 长连接') : t('编辑钉钉 Stream 长连接'),
      isDirty: () => labelInput.value.trim() !== (existing?.label ?? t('钉钉机器人'))
        || clientIdInput.value.trim() !== (existing?.externalBotId ?? '')
        || clientSecretInput.value.trim() !== ''
        || cardTemplateInput.value.trim() !== initialCardTemplateId
        || enabled !== (existing?.enabled ?? true),
      build: (close) => ({
        body: [
          field(t('通道名称'), labelInput, null, labelErr),
          isCreate && dingReusable ? field(t('接入方式'), modeHost) : null,
          bodyHost,
          field(t('启用状态'), checkboxCard({
            checked: enabled,
            title: t('保存后立即启用长连接'),
            onchange: (next) => { enabled = next },
          })),
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (ev) => {
              const label = labelInput.value.trim()
              if (setFieldError(labelInput, labelErr, label === '' ? t('请填写通道名称') : '')) { labelInput.focus(); return }
              if (mode === 'credentials') {
                const cid = clientIdInput.value.trim()
                const secret = clientSecretInput.value.trim()
                if (setFieldError(clientIdInput, clientIdErr, cid === '' ? t('请填写 Client ID') : '')) { clientIdInput.focus(); return }
                if (isCreate && setFieldError(clientSecretInput, secretErr, secret === '' ? t('请填写 Client Secret') : '')) { clientSecretInput.focus(); return }
              }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                try {
                  const templateId = cardTemplateInput.value.trim()
                  if (mode === 'reuse') {
                    await api('POST', '/admin/api/im-channels', {
                      provider: 'dingtalk',
                      label,
                      reuseIdentity: true,
                      ...(templateId !== '' ? { credentials: { cardTemplateId: templateId } } : {}),
                      enabled,
                    })
                    toast(t('钉钉 Stream 通道已创建'))
                  } else {
                    const clientId = clientIdInput.value.trim()
                    const clientSecret = clientSecretInput.value.trim()
                    const credentials: Record<string, string> = { clientId }
                    if (clientSecret !== '') credentials['clientSecret'] = clientSecret
                    if (templateId !== '') credentials['cardTemplateId'] = templateId
                    else if (!isCreate && initialCardTemplateId !== '') credentials['cardTemplateId'] = ''
                    const payload = {
                      provider: 'dingtalk',
                      label,
                      externalBotId: clientId,
                      credentials,
                      enabled,
                    }
                    if (isCreate) {
                      await api('POST', '/admin/api/im-channels', payload)
                      toast(t('钉钉 Stream 通道已创建'))
                    } else {
                      await api('PUT', `/admin/api/im-channels/${encodeURIComponent(existing.id)}`, payload)
                      toast(t('钉钉 Stream 通道已更新'))
                    }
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

  const openConnectBotDialog = (initialProvider: 'feishu' | 'dingtalk' | 'wecom' = 'feishu'): void => {
    let provider: 'feishu' | 'dingtalk' | 'wecom' = initialProvider
    const feishuReusable = reusable.feishu?.configured === true
    const dingReusable = reusable.dingtalk?.configured === true
    let feishuMode: 'reuse' | 'qr' | 'credentials' = feishuReusable ? 'reuse' : 'credentials'
    let feishuPlatform: 'feishu' | 'lark' = reusable.feishu?.platform ?? 'feishu'
    let dingMode: 'reuse' | 'credentials' = dingReusable ? 'reuse' : 'credentials'
    let enabled = true

    const defaultLabelFor = (p: 'feishu' | 'dingtalk' | 'wecom'): string =>
      p === 'feishu' ? t('飞书机器人') : p === 'dingtalk' ? t('钉钉机器人') : t('企业微信机器人')
    let lastAutoLabel = defaultLabelFor(provider)

    const labelErr = h('div', { class: 'error', role: 'alert' })
    const idErr = h('div', { class: 'error', role: 'alert' })
    const secretErr = h('div', { class: 'error', role: 'alert' })
    const labelInput = h('input', {
      type: 'text',
      value: lastAutoLabel,
      placeholder: t('例如：公司全员机器人'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(labelInput, labelErr, '') },
    })
    const appIdInput = h('input', { type: 'text', placeholder: t('填写飞书 App ID（例如 cli_xxx）'), oninput: () => { setFieldError(appIdInput, idErr, '') } })
    const appSecretInput = h('input', { type: 'password', autocomplete: 'new-password', placeholder: t('填写飞书 App Secret'), oninput: () => { setFieldError(appSecretInput, secretErr, '') } })
    const clientIdInput = h('input', { type: 'text', placeholder: t('填写钉钉 Client ID（AppKey）'), oninput: () => { setFieldError(clientIdInput, idErr, '') } })
    const clientSecretInput = h('input', { type: 'password', autocomplete: 'new-password', placeholder: t('填写钉钉 Client Secret（AppSecret）'), oninput: () => { setFieldError(clientSecretInput, secretErr, '') } })
    const cardTemplateInput = h('input', { type: 'text', placeholder: t('可选：填写 AI Card 模板 ID 以启用流式卡片更新') })
    const botIdInput = h('input', { type: 'text', placeholder: t('填写企业微信 AI Bot ID'), oninput: () => { setFieldError(botIdInput, idErr, '') } })
    const botSecretInput = h('input', { type: 'password', autocomplete: 'new-password', placeholder: t('填写 AI Bot Secret'), oninput: () => { setFieldError(botSecretInput, secretErr, '') } })
    const providerHost = h('div')
    const bodyHost = h('div', { class: 'schedule-field-stack' })
    const enabledHost = h('div')
    let submitBtnRef: HTMLButtonElement | undefined

    const makeFeishuPlatformCtrl = (): HTMLDivElement => {
      const host = h('div')
      const draw = (restoreFocus = false): void => {
        host.replaceChildren(segmentedControl([
          { id: 'feishu', label: t('飞书国内版') },
          { id: 'lark', label: t('Lark 国际版') },
        ], feishuPlatform, {
          ariaLabel: t('目标版本'),
          onchange: (v) => { feishuPlatform = v as 'feishu' | 'lark'; draw(true) },
        }))
        if (restoreFocus) {
          host.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
        }
      }
      draw(false)
      return host
    }

    const dingCardDetails = h('details', { class: 'schedule-advanced' },
      h('summary', { class: 'schedule-advanced-summary' }, t('高级选项：AI Card 流式卡片模板（可选）')),
      h('div', { class: 'schedule-advanced-body' },
        field(t('AI Card 模板 ID（可选）'), cardTemplateInput)))

    const renderBody = (restoreModeFocus = false): void => {
      setFieldError(null, idErr, '')
      setFieldError(null, secretErr, '')
      for (const input of [appIdInput, appSecretInput, clientIdInput, clientSecretInput, botIdInput, botSecretInput]) {
        input.removeAttribute('aria-invalid')
      }
      const isQrMode = provider === 'feishu' && feishuMode === 'qr'
      let activeModeHost: HTMLElement | null = null
      if (provider === 'feishu') {
        const modeOpts: Array<{ id: string; label: string }> = []
        if (feishuReusable) modeOpts.push({ id: 'reuse', label: t('复用身份源') })
        if (channelsResp.gatewayConfigured) modeOpts.push({ id: 'qr', label: t('扫码创建') })
        modeOpts.push({ id: 'credentials', label: t('手工录入') })
        const modeHost = h('div')
        activeModeHost = modeHost
        const drawMode = (): void => {
          modeHost.replaceChildren(segmentedControl(modeOpts, feishuMode, {
            ariaLabel: t('接入方式'),
            onchange: (v) => { feishuMode = v as 'reuse' | 'qr' | 'credentials'; renderBody(true) },
          }))
        }
        drawMode()
        const nodes: HTMLElement[] = []
        if (modeOpts.length > 1) nodes.push(field(t('接入方式'), modeHost))
        if (feishuMode === 'reuse') {
          nodes.push(callout('info', tf('将直接复用当前身份源应用凭据（App ID：{appId}，版本：{platform}），确保员工 union_id 与通讯录完全一致。', {
            appId: reusable.feishu?.appId ?? '',
            platform: reusable.feishu?.platform === 'lark' ? 'Lark' : t('飞书'),
          })))
        } else if (feishuMode === 'qr') {
          nodes.push(
            callout('info', t('点击「开始扫码」后将生成本地 SVG 二维码，扫码确认后服务端加密保存新创建机器人应用的凭据。')),
            field(t('目标版本'), makeFeishuPlatformCtrl()),
          )
        } else {
          nodes.push(
            field(t('目标版本'), makeFeishuPlatformCtrl()),
            field(t('App ID'), appIdInput, null, idErr),
            field(t('App Secret'), appSecretInput, t('密钥将加密存储于服务端，仅下发给独立 IM 网关进程'), secretErr),
          )
        }
        bodyHost.replaceChildren(...nodes)
      } else if (provider === 'dingtalk') {
        const nodes: HTMLElement[] = []
        if (dingReusable) {
          const modeHost = h('div')
          activeModeHost = modeHost
          modeHost.replaceChildren(segmentedControl([
            { id: 'reuse', label: t('复用身份源') },
            { id: 'credentials', label: t('手工录入') },
          ], dingMode, {
            ariaLabel: t('接入方式'),
            onchange: (v) => { dingMode = v as 'reuse' | 'credentials'; renderBody(true) },
          }))
          nodes.push(field(t('接入方式'), modeHost))
        }
        if (dingMode === 'reuse') {
          nodes.push(callout('info', tf('将直接复用当前身份源应用凭据（Client ID：{clientId}）开启 Stream 长连接。', {
            clientId: reusable.dingtalk?.clientId ?? '',
          })))
        } else {
          nodes.push(
            field(t('Client ID'), clientIdInput, null, idErr),
            field(t('Client Secret'), clientSecretInput, t('密钥将加密存储于服务端，仅下发给独立 IM 网关进程'), secretErr),
          )
        }
        nodes.push(dingCardDetails)
        bodyHost.replaceChildren(...nodes)
      } else {
        bodyHost.replaceChildren(
          field(t('Bot ID'), botIdInput, t('在企业微信管理后台「智能机器人」中获取'), idErr),
          field(t('Bot Secret'), botSecretInput, t('密钥将加密存储于服务端，仅下发给独立 IM 网关进程'), secretErr),
        )
      }
      if (restoreModeFocus && activeModeHost !== null) {
        activeModeHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
      if (!isQrMode) {
        enabledHost.replaceChildren(field(t('启用状态'), checkboxCard({
          checked: enabled,
          title: t('保存后立即启用长连接'),
          onchange: (next) => { enabled = next },
        })))
      } else {
        enabledHost.replaceChildren()
      }
      if (submitBtnRef !== undefined) {
        submitBtnRef.textContent = isQrMode ? t('开始扫码') : t('保存')
      }
    }

    const renderProviderCtrl = (restoreFocus = false): void => {
      providerHost.replaceChildren(segmentedControl([
        { id: 'feishu', label: t('飞书 / Lark') },
        { id: 'dingtalk', label: t('钉钉') },
        { id: 'wecom', label: t('企业微信') },
      ], provider, {
        ariaLabel: t('IM 平台'),
        onchange: (v) => {
          const next = v as 'feishu' | 'dingtalk' | 'wecom'
          if (labelInput.value.trim() === lastAutoLabel || labelInput.value.trim() === '') {
            lastAutoLabel = defaultLabelFor(next)
            labelInput.value = lastAutoLabel
          }
          provider = next
          renderProviderCtrl(true)
          renderBody()
        },
      }))
      if (restoreFocus) {
        providerHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
    }

    renderProviderCtrl()
    renderBody()

    void openDialog({
      title: t('接入机器人'),
      isDirty: () => labelInput.value.trim() !== lastAutoLabel
        || appIdInput.value.trim() !== ''
        || appSecretInput.value.trim() !== ''
        || clientIdInput.value.trim() !== ''
        || clientSecretInput.value.trim() !== ''
        || cardTemplateInput.value.trim() !== ''
        || botIdInput.value.trim() !== ''
        || botSecretInput.value.trim() !== ''
        || enabled !== true,
      build: (close) => {
        const submitBtn = button(provider === 'feishu' && feishuMode === 'qr' ? t('开始扫码') : t('保存'), {
          kind: 'primary',
          onclick: (ev) => {
            const label = labelInput.value.trim()
            if (setFieldError(labelInput, labelErr, label === '' ? t('请填写通道名称') : '')) { labelInput.focus(); return }
            if (provider === 'feishu' && feishuMode === 'qr') {
              close(true)
              openFeishuQrProvisionDialog(label, feishuPlatform)
              return
            }
            if (provider === 'feishu' && feishuMode === 'credentials') {
              if (setFieldError(appIdInput, idErr, appIdInput.value.trim() === '' ? t('请填写 App ID') : '')) { appIdInput.focus(); return }
              if (setFieldError(appSecretInput, secretErr, appSecretInput.value.trim() === '' ? t('请填写 App Secret') : '')) { appSecretInput.focus(); return }
            }
            if (provider === 'dingtalk' && dingMode === 'credentials') {
              if (setFieldError(clientIdInput, idErr, clientIdInput.value.trim() === '' ? t('请填写 Client ID') : '')) { clientIdInput.focus(); return }
              if (setFieldError(clientSecretInput, secretErr, clientSecretInput.value.trim() === '' ? t('请填写 Client Secret') : '')) { clientSecretInput.focus(); return }
            }
            if (provider === 'wecom') {
              if (setFieldError(botIdInput, idErr, botIdInput.value.trim() === '' ? t('请填写 Bot ID') : '')) { botIdInput.focus(); return }
              if (setFieldError(botSecretInput, secretErr, botSecretInput.value.trim() === '' ? t('请填写 Bot Secret') : '')) { botSecretInput.focus(); return }
            }
            const btn = ev.currentTarget as HTMLButtonElement
            void busy(btn, async () => {
              try {
                if (provider === 'feishu') {
                  if (feishuMode === 'reuse') {
                    await api('POST', '/admin/api/im-channels', { provider: 'feishu', label, reuseIdentity: true, enabled })
                  } else {
                    const appId = appIdInput.value.trim()
                    await api('POST', '/admin/api/im-channels', {
                      provider: 'feishu',
                      label,
                      externalBotId: appId,
                      credentials: { appId, platform: feishuPlatform, appSecret: appSecretInput.value.trim() },
                      enabled,
                    })
                  }
                  toast(t('飞书机器人通道已创建'))
                } else if (provider === 'dingtalk') {
                  const templateId = cardTemplateInput.value.trim()
                  if (dingMode === 'reuse') {
                    await api('POST', '/admin/api/im-channels', {
                      provider: 'dingtalk',
                      label,
                      reuseIdentity: true,
                      ...(templateId !== '' ? { credentials: { cardTemplateId: templateId } } : {}),
                      enabled,
                    })
                  } else {
                    const clientId = clientIdInput.value.trim()
                    const credentials: Record<string, string> = { clientId, clientSecret: clientSecretInput.value.trim() }
                    if (templateId !== '') credentials['cardTemplateId'] = templateId
                    await api('POST', '/admin/api/im-channels', {
                      provider: 'dingtalk',
                      label,
                      externalBotId: clientId,
                      credentials,
                      enabled,
                    })
                  }
                  toast(t('钉钉 Stream 通道已创建'))
                } else {
                  const botId = botIdInput.value.trim()
                  await api('POST', '/admin/api/im-channels', {
                    provider: 'wecom',
                    label,
                    externalBotId: botId,
                    credentials: { botId, secret: botSecretInput.value.trim() },
                    enabled,
                  })
                  toast(t('企业微信 AI Bot 通道已创建'))
                }
                close(true)
                await ctx.refresh()
              } catch (err) {
                toast(errorMessage(err), 'bad')
              }
            })
          },
        })
        submitBtnRef = submitBtn
        return {
          body: [
            field(t('IM 平台'), providerHost),
            field(t('通道名称'), labelInput, null, labelErr),
            bodyHost,
            enabledHost,
          ],
          actions: [
            button(t('取消'), { onclick: () => close() }),
            submitBtn,
          ],
        }
      },
    })
  }

  const openEditAccountDialog = (row: ImChannelAccountRecord): void => {
    if (row.provider === 'feishu') openFeishuAccountDialog(row)
    else if (row.provider === 'dingtalk') openDingTalkAccountDialog(row)
    else openWecomAccountDialog(row)
  }

  const toggleAccount = async (row: ImChannelAccountRecord, next: boolean, sw: HTMLButtonElement): Promise<void> => {
    if (togglingIds.has(row.id)) return
    togglingIds.add(row.id)
    sw.disabled = true
    try {
      await api('PUT', `/admin/api/im-channels/${encodeURIComponent(row.id)}`, { enabled: next })
      toast(next ? t('IM 接入通道已启用') : t('IM 接入通道已停用'))
      await ctx.refresh()
    } catch (err) {
      toast(errorMessage(err), 'bad')
    } finally {
      togglingIds.delete(row.id)
      sw.disabled = false
    }
  }

  const runAccountDoctor = async (row: ImChannelAccountRecord, btn: HTMLButtonElement): Promise<void> => {
    await busy(btn, async () => {
      try {
        const report = await api<{ status: string; issues?: DoctorIssueItem[] }>(
          'POST',
          `/admin/api/im-channels/${encodeURIComponent(row.id)}/doctor`,
          {},
        )
        const issues = Array.isArray(report.issues) ? report.issues : []
        if (report.status === 'ready' && issues.length === 0) {
          toast(t('连接诊断通过'))
          return
        }
        void openDialog({
          title: tf('连接诊断：{label}', { label: row.label }),
          build: (close) => ({
            body: [
              h('div', { class: 'im-doctor-list' },
                ...(issues.length > 0
                  ? issues.map((issue) => h('div', { class: 'im-doctor-item' },
                    h('div', { class: 'im-doctor-item-head' },
                      badge(issue.code, report.status === 'error' ? 'bad' : 'warn'),
                      issue.fixUrl && isSafeExternalUrl(issue.fixUrl)
                        ? h('a', { href: issue.fixUrl, target: '_blank', rel: 'noopener noreferrer' }, t('前往处理'))
                        : null),
                    h('div', { class: 'cell-sub' }, issue.message)))
                  : [callout('warn', t('连接诊断发现异常'))])),
            ],
            actions: [button(t('关闭'), { kind: 'primary', autofocus: true, onclick: () => close() })],
          }),
        })
      } catch (err) {
        toast(errorMessage(err), 'bad')
      }
    })
  }

  const deleteAccount = async (row: ImChannelAccountRecord, btn: HTMLButtonElement): Promise<void> => {
    const ok = await confirmAction({
      title: t('删除 IM 接入通道'),
      text: tf('确定删除接入通道「{label}」？删除后网关将立即断开连接并擦除密钥', { label: row.label }),
      confirmLabel: t('确认删除'),
      danger: true,
    })
    if (!ok) return
    await busy(btn, async () => {
      await api('DELETE', `/admin/api/im-channels/${encodeURIComponent(row.id)}`)
      toast(t('IM 接入通道已删除'))
      await ctx.refresh()
    })
  }

  const revokePersonalAccount = async (row: ImChannelAccountRecord, btn: HTMLButtonElement): Promise<void> => {
    const ownerName = row.ownerUserId ? (userNameById.get(row.ownerUserId) ?? row.ownerUserId) : row.label
    const ok = await confirmAction({
      title: t('吊销个人微信接入'),
      text: tf('确定吊销「{name}」的个人微信接入？吊销后网关将断开长轮询并清除凭证', { name: ownerName }),
      confirmLabel: t('确认吊销'),
      danger: true,
    })
    if (!ok) return
    await busy(btn, async () => {
      await api('POST', `/admin/api/im-channels/${encodeURIComponent(row.id)}/revoke`, {})
      toast(t('个人微信接入已吊销'))
      await ctx.refresh()
    })
  }

  const openGroupBindCodeDialog = (): void => {
    const initialAccountId = tenantAccounts[0]?.id ?? ''
    const initialTargetKind: 'service_job' | 'computer_node' = 'service_job'
    const initialTargetUserId = activeUsers[0]?.id ?? ''
    const initialTargetJobId = serviceJobs[0]?.id ?? ''
    const initialTargetDeviceId = ''
    let accountId = initialAccountId
    let targetKind: 'service_job' | 'computer_node' = initialTargetKind
    let targetUserId = initialTargetUserId
    let targetJobId = initialTargetJobId
    let targetDeviceId = initialTargetDeviceId
    let allowPromptOverride = false

    const targetErr = h('div', { class: 'error', role: 'alert' })
    const allowlistErr = h('div', { class: 'error', role: 'alert' })
    const allowlistPicker = createAllowlistPicker([], [], () => { setFieldError(null, allowlistErr, '') })
    const targetKindHost = h('div')
    const dynamicHost = h('div')
    const promptOverrideHost = h('div')

    const accountOptions: Array<[string, string]> = tenantAccounts.length > 0
      ? tenantAccounts.map((a) => [a.id, `${a.label} (${providerLabel(a.provider)})`])
      : [['', t('暂无可用的长连接机器人通道')]]

    const renderTargetKindCtrl = (restoreFocus = false): void => {
      targetKindHost.replaceChildren(segmentedControl(
        [
          { id: 'service_job', label: t('企业定时任务') },
          { id: 'computer_node', label: t('电脑节点') },
        ],
        targetKind,
        {
          ariaLabel: t('目标类型'),
          onchange: (v) => {
            targetKind = v === 'computer_node' ? 'computer_node' : 'service_job'
            if (targetKind !== 'service_job') allowPromptOverride = false
            renderTargetKindCtrl(true)
            renderDynamic()
          },
        },
      ))
      if (restoreFocus) {
        targetKindHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
      }
    }

    const renderDynamic = (): void => {
      setFieldError(null, targetErr, '')
      if (targetKind === 'service_job') {
        const jobOptions: Array<[string, string]> = serviceJobs.length > 0
          ? serviceJobs.map((j) => [j.id, j.name])
          : [['', t('暂无企业定时任务')]]
        dynamicHost.replaceChildren(
          field(t('目标定时任务'), select(jobOptions, targetJobId, (v) => { targetJobId = v }, t('目标定时任务')), null, targetErr),
        )
        promptOverrideHost.replaceChildren(field(t('允许群消息覆盖提示词'), checkboxCard({
          checked: allowPromptOverride,
          title: t('允许群消息覆盖任务默认提示词'),
          description: t('关闭时仅按定时任务固定提示词执行，防止群聊注入篡改'),
          onchange: (next) => { allowPromptOverride = next },
        })))
      } else {
        const userOptions: Array<[string, string]> = activeUsers.map((u) => [u.id, u.email ? `${u.name} (${u.email})` : u.name])
        const userDevs = activeDevices.filter((d) => d.user_id === targetUserId)
        const devOptions: Array<[string, string]> = userDevs.length > 0
          ? userDevs.map((d) => [d.id, `${d.hostname ?? d.id}${d.device_kind === 'computer_node' ? ' · ' + t('电脑节点') : ''}`])
          : [['', t('该成员暂无在线设备')]]
        if (targetDeviceId === '' || !userDevs.some((d) => d.id === targetDeviceId)) {
          targetDeviceId = userDevs[0]?.id ?? ''
        }
        dynamicHost.replaceChildren(
          field(t('关联成员'), select(userOptions, targetUserId, (v) => { targetUserId = v; renderDynamic() }, t('关联成员'))),
          field(t('目标电脑节点'), select(devOptions, targetDeviceId, (v) => { targetDeviceId = v }, t('目标电脑节点')), null, targetErr),
        )
        promptOverrideHost.replaceChildren()
      }
    }
    renderTargetKindCtrl(false)
    renderDynamic()

    void openDialog({
      title: t('生成群绑定码'),
      wide: true,
      isDirty: () => allowlistPicker.isDirty()
        || accountId !== initialAccountId
        || (targetKind === 'service_job'
          ? (targetJobId !== initialTargetJobId || allowPromptOverride !== false)
          : (targetUserId !== initialTargetUserId || targetDeviceId !== initialTargetDeviceId))
        || targetKind !== initialTargetKind,
      build: (close) => ({
        body: [
          field(t('接入通道'), select(accountOptions, accountId, (v) => { accountId = v }, t('接入通道'))),
          field(t('目标类型'), targetKindHost),
          dynamicHost,
          field(t('允许触发的成员与部门'), allowlistPicker.element, t('电脑节点绑定必须至少选择一名成员或一个部门'), allowlistErr),
          promptOverrideHost,
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('生成绑定码'), {
            kind: 'primary',
            disabled: accountId === '',
            onclick: (ev) => {
              const { allowedUserIds, allowedDeptIds } = allowlistPicker.getIds()
              if (accountId === '') {
                toast(t('暂无可用的长连接机器人通道'), 'bad')
                return
              }
              if (targetKind === 'service_job' && targetJobId === '') {
                setFieldError(null, targetErr, t('请选择目标定时任务'))
                return
              }
              if (targetKind === 'computer_node' && targetDeviceId === '') {
                setFieldError(null, targetErr, t('请选择目标电脑节点'))
                return
              }
              if (targetKind === 'computer_node' && allowedUserIds.length === 0 && allowedDeptIds.length === 0) {
                setFieldError(null, allowlistErr, t('请至少选择一名允许触发的成员或一个部门'))
                return
              }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                try {
                  const res = await api<{ id: string; code: string; expiresAt: string }>('POST', '/admin/api/im-bind-codes', {
                    accountId,
                    targetKind,
                    ...(targetKind === 'service_job' ? { targetJobId } : { targetUserId, targetDeviceId }),
                    allowedUserIds,
                    allowedDeptIds,
                    allowPromptOverride: targetKind === 'service_job' ? allowPromptOverride : false,
                  })
                  const cmd = `@${t('机器人')} /bind ${res.code}`
                  close(true)
                  void openDialog({
                    title: t('群绑定码已生成'),
                    build: (closeResult) => ({
                      body: [
                        h('div', { class: 'im-bind-result' },
                          h('div', { class: 'cell-sub' }, t('请在目标群聊中由具备绑定权限的管理员发送以下命令（10 分钟内有效，单次使用）：')),
                          h('div', { class: 'im-bind-cmd-row' },
                            h('code', { class: 'mono im-bind-cmd' }, cmd),
                            copyButton(cmd)),
                          h('div', { class: 'cell-sub' }, tf('过期时间：{time}', { time: timestamp(res.expiresAt) }))),
                      ],
                      actions: [button(t('关闭'), { kind: 'primary', autofocus: true, onclick: () => closeResult() })],
                    }),
                  })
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

  const openBindingDialog = (existing?: ConsoleImBindingRecord): void => {
    const isCreate = existing === undefined
    const initialAccountId = isCreate ? (tenantAccounts[0]?.id ?? '') : (existing.accountId ?? '')
    const initialAccount = accountById.get(initialAccountId)
    const deletedInitialAccountId = !isCreate && initialAccountId !== '' && !tenantAccounts.some((a) => a.id === initialAccountId)
      ? initialAccountId
      : null
    const initialProvider: 'feishu' | 'dingtalk' | 'wecom' | 'weixin' = existing?.provider
      ?? initialAccount?.provider
      ?? 'feishu'
    const initialExternalUserId = existing?.externalUserId ?? ''
    const initialTargetKind: 'service_job' | 'web_workspace' | 'computer_node' = existing?.targetKind
      ?? (initialAccountId !== '' ? 'service_job' : 'web_workspace')
    const initialTargetUserId = existing?.targetUserId ?? (activeUsers[0]?.id ?? '')
    const initialTargetJobId = existing?.targetJobId ?? (serviceJobs[0]?.id ?? '')
    const initialTargetDeviceId = existing?.targetDeviceId ?? ''
    let provider = initialProvider
    let accountId = initialAccountId
    let targetKind = initialTargetKind
    let targetUserId = initialTargetUserId
    let targetJobId = initialTargetJobId
    let targetDeviceId = initialTargetDeviceId
    let allowPromptOverride = existing?.targetKind === 'service_job' ? (existing.allowPromptOverride ?? false) : false
    let loadedGroups: Array<{ chatId: string; name: string }> = []
    let dialogClosed = false
    let groupLoadSeq = 0
    let groupLoadAbort: AbortController | undefined

    const accountErr = h('div', { class: 'error', role: 'alert' })
    const chatErr = h('div', { class: 'error', role: 'alert' })
    const userErr = h('div', { class: 'error', role: 'alert' })
    const targetErr = h('div', { class: 'error', role: 'alert' })
    const allowlistErr = h('div', { class: 'error', role: 'alert' })
    const chatInput = h('input', {
      type: 'text',
      value: existing?.externalChatId ?? '',
      placeholder: t('例如群聊会话 ID'),
      'data-modal-autofocus': '',
      oninput: () => { setFieldError(chatInput, chatErr, '') },
    })
    const externalUserIdInput = h('input', {
      type: 'text',
      value: initialExternalUserId,
      placeholder: t('留空不限发送人，填写则仅允许指定外部用户 ID 触发'),
    })
    const allowlistPicker = createAllowlistPicker(
      existing?.allowedUserIds ?? [],
      existing?.allowedDeptIds ?? [],
      () => { setFieldError(null, allowlistErr, '') },
    )
    const groupPickerHost = h('div')
    const targetKindHost = h('div')
    const legacyTargetWarnHost = h('div')
    const userFieldHost = h('div')
    const jobFieldHost = h('div')
    const deviceFieldHost = h('div')
    const promptOverrideHost = h('div')
    let activeJobSelect: HTMLSelectElement | null = null
    let activeDeviceSelect: HTMLSelectElement | null = null

    const loadGroupsForSelectedAccount = async (targetAccountId: string, refreshBtn?: HTMLButtonElement): Promise<void> => {
      groupLoadAbort?.abort()
      const controller = new AbortController()
      groupLoadAbort = controller
      const seq = ++groupLoadSeq
      const work = async (): Promise<void> => {
        try {
          const res = await api<{ groups?: Array<{ chatId: string; name: string }> }>(
            'GET',
            `/admin/api/im-channels/${encodeURIComponent(targetAccountId)}/chats`,
            undefined,
            { signal: controller.signal },
          )
          if (dialogClosed || seq !== groupLoadSeq || accountId !== targetAccountId) return
          loadedGroups = Array.isArray(res.groups) ? res.groups : []
          renderGroupPicker()
          if (loadedGroups.length === 0) toast(t('当前机器人暂未加入任何群聊'))
        } catch (err) {
          if (dialogClosed || seq !== groupLoadSeq || accountId !== targetAccountId) return
          toast(errorMessage(err), 'bad')
        }
      }
      if (refreshBtn !== undefined) await busy(refreshBtn, work)
      else await work()
    }

    const renderGroupPicker = (): void => {
      const chosen = accountById.get(accountId)
      const supportsListGroups = chosen !== undefined && capabilities[chosen.provider]?.listGroups === true
      if (!supportsListGroups) {
        groupPickerHost.replaceChildren()
        return
      }
      const currentChatId = chatInput.value.trim()
      const options: Array<[string, string]> = loadedGroups.length > 0
        ? [['', t('请选择机器人所在群')], ...loadedGroups.map((g): [string, string] => [g.chatId, `${g.name} (${g.chatId})`])]
        : [['', t('点击右侧按钮拉取群列表')]]
      if (currentChatId !== '' && !options.some(([id]) => id === currentChatId)) {
        options.splice(1, 0, [currentChatId, currentChatId])
      }
      const groupSelect = select(options, currentChatId, (v) => {
        if (v !== '') {
          chatInput.value = v
          setFieldError(chatInput, chatErr, '')
        }
      }, t('选择机器人所在群'))
      const refreshBtn = button(t('刷新群列表'), {
        kind: 'small',
        onclick: (ev) => { void loadGroupsForSelectedAccount(accountId, ev.currentTarget as HTMLButtonElement) },
      })
      groupPickerHost.replaceChildren(
        field(t('从机器人所在群选择'), h('div', { class: 'im-chat-picker-row' }, groupSelect, refreshBtn)),
      )
    }

    const accountOptions: Array<[string, string]> = [
      ...(deletedInitialAccountId !== null
        ? [[deletedInitialAccountId, tf('{id}（通道已删除，请重新选择）', { id: deletedInitialAccountId })] as [string, string]]
        : []),
      ...tenantAccounts.map((a): [string, string] => [a.id, `${a.label} (${providerLabel(a.provider)})`]),
      ['', t('兼容 Webhook 直连（无网关通道）')],
    ]
    const providerOptions: Array<[string, string]> = [
      ['feishu', t('飞书')],
      ['dingtalk', t('钉钉')],
      ['wecom', t('企业微信')],
    ]
    const buildTargetKindOptions = (): Array<[string, string]> => (
      accountId !== ''
        ? [
            ['service_job', t('企业定时任务')],
            ['computer_node', t('电脑节点')],
          ]
        : [
            ['web_workspace', t('云端工作区')],
            ['computer_node', t('电脑节点')],
            ['service_job', t('企业定时任务')],
          ]
    )
    const renderTargetKindSelect = (): void => {
      const isLegacyGatewayWorkspace = accountId !== '' && targetKind === 'web_workspace'
      const opts = buildTargetKindOptions()
      if (isLegacyGatewayWorkspace) {
        opts.unshift(['web_workspace', t('云端工作区（长连接群聊不支持）')])
      }
      targetKindHost.replaceChildren(
        field(t('目标类型'), select(opts, targetKind, (v) => {
          targetKind = v as 'service_job' | 'web_workspace' | 'computer_node'
          if (targetKind !== 'service_job') allowPromptOverride = false
          renderTargetKindSelect()
          drawDynamicFields()
        }, t('目标类型'))),
      )
      if (isLegacyGatewayWorkspace) {
        legacyTargetWarnHost.replaceChildren(
          callout('warn', t('长连接群聊仅支持绑定企业定时任务或电脑节点；个人云端工作区请通过与机器人私聊使用，请改选目标类型或切回兼容 Webhook。')),
        )
      } else {
        legacyTargetWarnHost.replaceChildren()
      }
    }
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
        promptOverrideHost.replaceChildren(field(t('允许群消息覆盖提示词'), checkboxCard({
          checked: allowPromptOverride,
          title: t('允许群消息覆盖任务默认提示词'),
          onchange: (next) => { allowPromptOverride = next },
        })))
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
        if (devOptions.length === 0) devOptions.push(['', t('该成员暂无在线设备')])
        activeDeviceSelect = select(devOptions, targetDeviceId, (v) => {
          targetDeviceId = v
          setFieldError(activeDeviceSelect, targetErr, '')
        }, t('目标电脑节点'))
        userFieldHost.replaceChildren(field(t('关联成员'), userSelect, null, userErr))
        jobFieldHost.replaceChildren()
        deviceFieldHost.replaceChildren(field(t('目标电脑节点'), activeDeviceSelect, null, targetErr))
        promptOverrideHost.replaceChildren()
      } else {
        activeJobSelect = null
        activeDeviceSelect = null
        userFieldHost.replaceChildren(field(t('关联成员'), userSelect, null, userErr))
        jobFieldHost.replaceChildren()
        deviceFieldHost.replaceChildren()
        promptOverrideHost.replaceChildren()
      }
    }
    renderTargetKindSelect()
    drawDynamicFields()
    renderGroupPicker()

    const providerSelect = select(providerOptions, provider, (v) => { provider = v as 'feishu' | 'dingtalk' | 'wecom' }, t('IM 平台'))
    providerSelect.disabled = accountId !== ''
    const needsManualChatId = (accId: string, prov: string): boolean =>
      accId === '' || capabilities[prov]?.listGroups !== true
    const advancedSection = h('details', { class: 'schedule-advanced', ...(needsManualChatId(accountId, provider) || initialExternalUserId !== '' ? { open: '' } : {}) },
      h('summary', { class: 'schedule-advanced-summary' }, t('高级：外部会话 ID 与平台')),
      h('div', { class: 'schedule-advanced-body' },
        field(t('IM 平台'), providerSelect),
        field(t('外部会话 ID'), chatInput, t('填写飞书 chat_id、钉钉 conversationId 或企业微信会话 ID；将机器人拉入未绑定群并发送 /chatid 可自助获取'), chatErr),
        field(t('限定发送人外部 ID（可选）'), externalUserIdInput, t('仅允许该外部发送人 ID 触发，留空表示不按单一外部发送人限制'))))

    const accountSelect = select(accountOptions, accountId, (v) => {
      accountId = v
      setFieldError(accountSelect, accountErr, '')
      groupLoadAbort?.abort()
      groupLoadSeq += 1
      loadedGroups = []
      const chosen = accountById.get(v)
      if (chosen !== undefined) {
        provider = chosen.provider
        providerSelect.value = chosen.provider
        providerSelect.disabled = true
        if (targetKind === 'web_workspace') {
          targetKind = 'service_job'
        }
        if (capabilities[chosen.provider]?.listGroups !== true) {
          advancedSection.open = true
        }
      } else {
        providerSelect.disabled = false
        advancedSection.open = true
      }
      renderTargetKindSelect()
      drawDynamicFields()
      renderGroupPicker()
    }, t('接入通道'))

    void openDialog({
      title: isCreate ? t('新增 IM 渠道绑定') : t('编辑 IM 渠道绑定'),
      wide: true,
      isDirty: () => chatInput.value.trim() !== (existing?.externalChatId ?? '')
        || externalUserIdInput.value.trim() !== initialExternalUserId
        || provider !== initialProvider
        || accountId !== initialAccountId
        || targetKind !== initialTargetKind
        || (targetKind !== 'service_job' && targetUserId !== initialTargetUserId)
        || (targetKind === 'service_job' && targetJobId !== initialTargetJobId)
        || (targetKind === 'computer_node' && targetDeviceId !== initialTargetDeviceId)
        || allowlistPicker.isDirty()
        || (targetKind === 'service_job' && allowPromptOverride !== (existing?.allowPromptOverride ?? false)),
      build: (close) => ({
        body: [
          field(t('接入通道'), accountSelect, null, accountErr),
          groupPickerHost,
          targetKindHost,
          legacyTargetWarnHost,
          userFieldHost,
          jobFieldHost,
          deviceFieldHost,
          field(t('允许触发的成员与部门'), allowlistPicker.element, t('网关群聊绑定电脑节点时需至少选择一名成员或一个部门'), allowlistErr),
          promptOverrideHost,
          advancedSection,
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (ev) => {
              const externalChatId = chatInput.value.trim()
              const externalUserId = externalUserIdInput.value.trim()
              const { allowedUserIds, allowedDeptIds } = allowlistPicker.getIds()
              if (deletedInitialAccountId !== null && accountId === deletedInitialAccountId) {
                setFieldError(accountSelect, accountErr, t('原接入通道已删除，请重新选择接入通道或切换为兼容 Webhook'))
                accountSelect.focus()
                return
              }
              if (setFieldError(chatInput, chatErr, externalChatId === '' ? t('请填写外部会话 ID') : '')) {
                advancedSection.open = true
                chatInput.focus()
                return
              }
              if (accountId !== '' && targetKind === 'web_workspace') {
                toast(t('长连接群聊不支持绑定云端工作区，请改选企业定时任务或电脑节点'), 'bad')
                return
              }
              if (targetKind !== 'service_job' && setFieldError(userSelect, userErr, targetUserId === '' ? t('请选择关联成员') : '')) { userSelect.focus(); return }
              if (targetKind === 'service_job' && setFieldError(activeJobSelect, targetErr, targetJobId === '' ? t('请选择目标定时任务') : '')) { activeJobSelect?.focus(); return }
              if (targetKind === 'computer_node' && setFieldError(activeDeviceSelect, targetErr, targetDeviceId === '' ? t('请选择目标电脑节点') : '')) { activeDeviceSelect?.focus(); return }
              if (accountId !== '' && targetKind === 'computer_node' && allowedUserIds.length === 0 && allowedDeptIds.length === 0 && externalUserId === '') {
                setFieldError(null, allowlistErr, t('网关群聊绑定电脑节点时需至少选择一名成员或一个部门'))
                return
              }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                try {
                  const payload = {
                    provider,
                    accountId,
                    externalChatId,
                    externalUserId: externalUserId !== '' ? externalUserId : null,
                    targetKind,
                    targetUserId: targetKind === 'service_job' ? '' : targetUserId,
                    ...(targetKind === 'service_job' ? { targetJobId, targetDeviceId: null } : {}),
                    ...(targetKind === 'computer_node' ? { targetDeviceId, targetJobId: null } : {}),
                    ...(targetKind === 'web_workspace' ? { targetDeviceId: null, targetJobId: null } : {}),
                    allowedUserIds,
                    allowedDeptIds,
                    allowPromptOverride: targetKind === 'service_job' ? allowPromptOverride : false,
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
    }).finally(() => {
      dialogClosed = true
      groupLoadAbort?.abort()
    })
  }

  const toggleBinding = async (row: ConsoleImBindingRecord, next: boolean, sw: HTMLButtonElement): Promise<void> => {
    if (togglingIds.has(row.id)) return
    togglingIds.add(row.id)
    sw.disabled = true
    try {
      await api('PUT', `/admin/api/im-bindings/${encodeURIComponent(row.id)}`, {
        provider: row.provider,
        accountId: row.accountId ?? '',
        externalChatId: row.externalChatId,
        ...(row.externalThreadId !== undefined && row.externalThreadId !== null ? { externalThreadId: row.externalThreadId } : {}),
        ...(row.externalUserId !== undefined && row.externalUserId !== null ? { externalUserId: row.externalUserId } : {}),
        targetKind: row.targetKind,
        targetUserId: row.targetUserId,
        targetJobId: row.targetJobId,
        targetDeviceId: row.targetDeviceId,
        allowedUserIds: row.allowedUserIds ?? [],
        allowedDeptIds: row.allowedDeptIds ?? [],
        allowPromptOverride: row.allowPromptOverride ?? false,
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

  const tenantAccountsTable = table<ImChannelAccountRecord>(
    [
      { label: t('IM 平台'), cell: (row) => badge(providerLabel(row.provider), 'plain') },
      { label: t('通道名称'), cell: (row) => h('div', {}, h('div', { class: 'cell-title' }, row.label), row.externalBotId ? h('div', { class: 'cell-sub mono' }, row.externalBotId) : null) },
      { label: t('连接状态'), cell: (row) => h('div', {}, accountStatusBadge(row.status), row.lastError ? h('div', { class: 'cell-sub' }, row.lastError) : null) },
      {
        label: t('启用状态'),
        cell: (row) => canEdit
          ? switchControl({
            checked: row.enabled,
            label: tf('切换 {label} 启用状态', { label: row.label }),
            onchange: (next, ev) => { void toggleAccount(row, next, ev.currentTarget as HTMLButtonElement) },
          })
          : badge(row.enabled ? t('已启用') : t('已停用'), row.enabled ? 'ok' : 'plain'),
      },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => canEdit
          ? h('div', { class: 'row-actions' },
            button(t('连接诊断'), { kind: 'small', onclick: (ev) => { void runAccountDoctor(row, ev.currentTarget as HTMLButtonElement) } }),
            button(t('编辑'), { kind: 'small', onclick: () => openEditAccountDialog(row) }),
            button(t('删除'), { kind: 'small danger-outline', onclick: (ev) => { void deleteAccount(row, ev.currentTarget as HTMLButtonElement) } }))
          : '—',
      },
    ],
    tenantAccounts,
    {
      emptyState: empty({
        iconName: 'gateway',
        title: t('暂无长连接机器人通道'),
        text: t('接入企业微信、飞书 / Lark 或钉钉机器人后，成员可直接在私聊或群聊中派单与审批'),
        action: canEdit ? button(t('接入机器人'), { iconName: 'plus', onclick: () => openConnectBotDialog() }) : null,
      }),
    },
  )

  const personalTable = table<ImChannelAccountRecord>(
    [
      { label: t('所属成员'), cell: (row) => row.ownerUserId ? (userNameById.get(row.ownerUserId) ?? row.ownerUserId) : row.label },
      { label: t('IM 平台'), cell: (row) => badge(providerLabel(row.provider), 'plain') },
      { label: t('连接状态'), cell: (row) => accountStatusBadge(row.status) },
      { label: t('最近连接'), className: 'num', cell: (row) => row.lastConnectedAt ? timestamp(row.lastConnectedAt) : '—' },
      {
        label: t('操作'),
        className: 'right',
        cell: (row) => canRevoke
          ? button(t('吊销'), { kind: 'small danger-outline', onclick: (ev) => { void revokePersonalAccount(row, ev.currentTarget as HTMLButtonElement) } })
          : '—',
      },
    ],
    personalAccounts,
    {
      emptyState: empty({
        iconName: 'gateway',
        title: t('暂无已接入的个人微信账号'),
        text: t('成员在工作台完成微信扫码后将在此显示，系统管理员与安全管理员可执行吊销'),
      }),
    },
  )

  const hasActiveTenantFeishu = tenantAccounts.some((a) => a.provider === 'feishu' && a.enabled)
  const hasActiveTenantDingTalk = tenantAccounts.some((a) => a.provider === 'dingtalk' && a.enabled)
  const hasAnyActiveTenantBot = tenantAccounts.some((a) => a.enabled)
  const channelsPanel = panel({
    title: t('机器人通道与状态'),
    description: t('管理飞书 / Lark、钉钉、企业微信长连接机器人及成员个人微信扫码接入状态'),
    body: [
      !channelsResp.gatewayConfigured
        ? callout('info', t('当前环境尚未启用 IM 长连接网关，长连接机器人与个人微信扫码能力暂不可用；请在服务端部署配置中启用 im-gateway 组件。'))
        : null,
      hasAnyActiveTenantBot
        ? callout('info', h('div', { class: 'title-line' },
          h('span', {}, t('机器人通道已就绪，请确保目标成员所在的场景包已开启「IM 渠道策略」授权。')),
          h('a', { class: 'btn small ghost', href: '#/profiles' }, t('前往场景包策略'))))
        : null,
      h('div', { class: 'im-channel-summary-row' },
        badge(tf('个人微信额度：{used} / {max}', { used: channelsResp.activePersonalAccounts, max: channelsResp.maxPersonalAccounts }), 'plain'),
        badge(
          hasActiveTenantFeishu
            ? t('飞书：长连接已接入')
            : reusable.feishu?.configured === true
              ? t('飞书：可复用身份源')
              : configured.feishu === true
                ? t('飞书：Webhook 已配置')
                : t('飞书：待配置'),
          hasActiveTenantFeishu || reusable.feishu?.configured === true || configured.feishu === true ? 'ok' : 'plain',
        ),
        badge(
          hasActiveTenantDingTalk
            ? t('钉钉：长连接已接入')
            : reusable.dingtalk?.configured === true
              ? t('钉钉：可复用身份源')
              : configured.dingtalk === true
                ? t('钉钉：Webhook 已配置')
                : t('钉钉：待配置'),
          hasActiveTenantDingTalk || reusable.dingtalk?.configured === true || configured.dingtalk === true ? 'ok' : 'plain',
        )),
      tenantAccountsTable,
      personalAccounts.length > 0 || channelsResp.gatewayConfigured ? h('div', { class: 'im-sub-section' },
        h('div', { class: 'schedule-section-head' }, t('个人微信已接入账号')),
        personalTable) : null,
    ].filter(Boolean),
  })

  // Section 2: Group & task bindings
  const bindingsTable = table<ConsoleImBindingRecord>(
    [
      { label: t('IM 平台'), cell: (row) => badge(providerLabel(row.provider), 'plain') },
      {
        label: t('外部会话 ID'),
        cell: (row) => h('div', {},
          h('span', { class: 'mono' }, row.externalChatId),
          row.accountId ? h('div', { class: 'cell-sub' }, accountById.get(row.accountId)?.label ?? row.accountId) : null),
      },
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
        label: t('触发白名单'),
        cell: (row) => {
          const usersCount = row.allowedUserIds?.length ?? 0
          const deptsCount = row.allowedDeptIds?.length ?? 0
          const pinnedSender = row.externalUserId?.trim() ?? ''
          if (usersCount === 0 && deptsCount === 0 && pinnedSender === '') return badge(t('未限制（仅兼容）'), 'plain')
          const parts: string[] = []
          if (usersCount > 0) parts.push(tf('{n} 名成员', { n: usersCount }))
          if (deptsCount > 0) parts.push(tf('{n} 个部门', { n: deptsCount }))
          if (pinnedSender !== '') parts.push(tf('限定发送人：{id}', { id: pinnedSender }))
          const deptTitle = (row.allowedDeptIds ?? []).map((id) => deptNameById.get(id) ?? id).join(', ')
          return h('span', { class: 'cell-sub', ...(deptTitle ? { 'data-tooltip': deptTitle } : {}) }, parts.join(' · '))
        },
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

  // Section 3: Legacy webhook compatibility (collapsed in bindings view)
  const hasAnyWebhookConfigured = configured.feishu === true || configured.dingtalk === true || configured.wecom === true
  const webhookDetails = h('details', { class: 'schedule-advanced', ...(hasAnyWebhookConfigured ? { open: '' } : {}) },
    h('summary', { class: 'schedule-advanced-summary' }, t('高级：Webhook 兼容入口（仅无长连接网关时使用）')),
    h('div', { class: 'schedule-advanced-body' },
      h('p', { class: 'cell-sub' }, t('在对应 IM 开放平台配置下方回调地址与服务端密钥后，拉机器人入群发送 /chatid 即可自助获取外部会话 ID')),
      isLoopback
        ? callout('warn', t('当前回调地址为本机回环地址（127.0.0.1 / localhost），IM 平台云端无法直接回调；请在服务端配置可访问的公网或内网域名。'))
        : null,
      h('dl', { class: 'props' },
        h('dt', {}, t('飞书')), h('dd', {}, webhookRow(feishuUrl, configured.feishu, 'FEISHU_VERIFICATION_TOKEN / FEISHU_ENCRYPT_KEY')),
        h('dt', {}, t('钉钉')), h('dd', {}, webhookRow(dingtalkUrl, configured.dingtalk, 'DINGTALK_WEBHOOK_SIGN_SECRET')),
        h('dt', {}, t('企业微信')), h('dd', {}, webhookRow(wecomUrl, configured.wecom, 'WECOM_CALLBACK_TOKEN / WECOM_CALLBACK_AES_KEY / WECOM_CORP_ID')))))

  let activeView: 'channels' | 'bindings' = ctx.query.get('view') === 'bindings' ? 'bindings' : 'channels'
  const headHost = h('div')
  const viewSwitchHost = h('div', { class: 'im-view-bar' })
  const viewBodyHost = h('div', { class: 'schedule-field-stack' })

  const renderView = (restoreFocus = false): void => {
    headHost.replaceChildren(pageHead({
      title: t('IM 机器人'),
      actions: canEdit
        ? (activeView === 'channels'
            ? [button(t('接入机器人'), { kind: 'primary', iconName: 'plus', onclick: () => openConnectBotDialog() })]
            : [
                button(t('生成群绑定码'), { onclick: () => openGroupBindCodeDialog() }),
                button(t('新增绑定'), { kind: 'primary', iconName: 'plus', onclick: () => openBindingDialog() }),
              ])
        : [],
    }))
    viewSwitchHost.replaceChildren(segmentedControl(
      [
        { id: 'channels', label: tf('机器人通道 ({n})', { n: tenantAccounts.length }) },
        { id: 'bindings', label: tf('群聊绑定 ({n})', { n: bindings.length }) },
      ],
      activeView,
      {
        ariaLabel: t('IM 管理视图'),
        onchange: (v) => {
          activeView = v === 'bindings' ? 'bindings' : 'channels'
          ctx.replaceHash(activeView === 'bindings' ? '#/im-bindings?view=bindings' : '#/im-bindings')
          renderView(true)
        },
      },
    ))
    if (restoreFocus) {
      viewSwitchHost.querySelector<HTMLButtonElement>('[aria-pressed="true"], [aria-checked="true"]')?.focus()
    }
    if (activeView === 'channels') {
      viewBodyHost.replaceChildren(channelsPanel)
    } else {
      viewBodyHost.replaceChildren(
        panel({ title: t('群聊与任务绑定'), body: bindingsTable, flush: true }),
        webhookDetails,
      )
    }
  }
  renderView(false)

  ctx.render([{ label: t('IM 机器人') }], [
    headHost,
    !canEdit
      ? readOnlyBanner(
          canRevoke
            ? t('安全管理员可吊销成员个人微信接入，机器人通道与群聊绑定仅系统管理员可维护')
            : t('仅系统管理员可维护 IM 机器人与群聊绑定；当前角色仅支持只读查看'),
        )
      : null,
    viewSwitchHost,
    viewBodyHost,
  ].filter(Boolean))
}
