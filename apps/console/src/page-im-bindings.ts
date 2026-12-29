import { encodeQrMatrix, qrMatrixToSvgPath } from '@dsmatrix/protocol/qr-matrix'
import { api, errorMessage, isLoopbackOriginUrl } from './api.ts'
import { t, tf } from './i18n.ts'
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

function parseIdList(raw: string): string[] {
  return [...new Set(raw.split(/[\s,，;；]+/u).map((v) => v.trim()).filter(Boolean))]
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
  const activeUsers = users.filter((u) => u.status === 'active')
  const activeDevices = devices.filter((d) => d.status === 'active')
  const serviceJobs = jobs.filter((j) => j.source_kind !== 'personal_synced')
  const userNameById = new Map(users.map((u) => [u.id, u.name]))
  const deptNameById = new Map(depts.map((d) => [d.id, d.name]))
  const jobNameById = new Map(jobs.map((j) => [j.id, j.name]))
  const accountById = new Map(accounts.map((a) => [a.id, a]))
  const togglingIds = new Set<string>()

  const openWecomAccountDialog = (existing?: ImChannelAccountRecord): void => {
    const isCreate = existing === undefined
    const labelInput = h('input', {
      type: 'text',
      value: existing?.label ?? t('企业微信机器人'),
      placeholder: t('例如：研发中心企微机器人'),
      'data-modal-autofocus': '',
    })
    const botIdInput = h('input', {
      type: 'text',
      value: existing?.externalBotId ?? '',
      placeholder: t('填写企业微信 AI Bot ID'),
    })
    const secretInput = h('input', {
      type: 'password',
      value: '',
      autocomplete: 'new-password',
      placeholder: isCreate ? t('填写 AI Bot Secret') : t('留空保持原有密钥不变'),
    })
    const labelErr = h('div', { class: 'error', role: 'alert' })
    const botIdErr = h('div', { class: 'error', role: 'alert' })
    const secretErr = h('div', { class: 'error', role: 'alert' })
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
          qrChildren.push(h('a', { class: 'link', href: started.qrContent, target: '_blank', rel: 'noopener noreferrer' }, t('在浏览器打开授权页')))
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

    const labelInput = h('input', {
      type: 'text',
      value: existing?.label ?? t('飞书机器人'),
      placeholder: t('例如：公司全员飞书机器人'),
      'data-modal-autofocus': '',
    })
    const appIdInput = h('input', {
      type: 'text',
      value: existing?.externalBotId ?? '',
      placeholder: t('填写飞书 App ID（例如 cli_xxx）'),
    })
    const appSecretInput = h('input', {
      type: 'password',
      value: '',
      autocomplete: 'new-password',
      placeholder: isCreate ? t('填写飞书 App Secret') : t('留空保持原有密钥不变'),
    })
    const labelErr = h('div', { class: 'error', role: 'alert' })
    const appIdErr = h('div', { class: 'error', role: 'alert' })
    const secretErr = h('div', { class: 'error', role: 'alert' })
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

    const labelInput = h('input', {
      type: 'text',
      value: existing?.label ?? t('钉钉机器人'),
      placeholder: t('例如：研发中心钉钉机器人'),
      'data-modal-autofocus': '',
    })
    const clientIdInput = h('input', {
      type: 'text',
      value: existing?.externalBotId ?? '',
      placeholder: t('填写钉钉 Client ID（AppKey）'),
    })
    const clientSecretInput = h('input', {
      type: 'password',
      value: '',
      autocomplete: 'new-password',
      placeholder: isCreate ? t('填写钉钉 Client Secret（AppSecret）') : t('留空保持原有密钥不变'),
    })
    const cardTemplateInput = h('input', {
      type: 'text',
      value: initialCardTemplateId,
      placeholder: t('可选：填写 AI Card 模板 ID 以启用流式卡片更新'),
    })
    const labelErr = h('div', { class: 'error', role: 'alert' })
    const clientIdErr = h('div', { class: 'error', role: 'alert' })
    const secretErr = h('div', { class: 'error', role: 'alert' })
    const modeHost = h('div')
    const bodyHost = h('div', { class: 'schedule-field-stack' })

    const renderModeBody = (): void => {
      if (mode === 'reuse') {
        bodyHost.replaceChildren(
          callout('info', tf('将直接复用当前身份源应用凭据（Client ID：{clientId}）开启 Stream 长连接。', {
            clientId: reusable.dingtalk?.clientId ?? '',
          })),
          field(t('AI Card 模板 ID（可选）'), cardTemplateInput),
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
        field(t('AI Card 模板 ID（可选）'), cardTemplateInput),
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
                        ? h('a', { class: 'link', href: issue.fixUrl, target: '_blank', rel: 'noopener noreferrer' }, t('前往处理'))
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
    let accountId = tenantAccounts[0]?.id ?? ''
    let targetKind: 'service_job' | 'computer_node' = 'service_job'
    let targetUserId = activeUsers[0]?.id ?? ''
    let targetJobId = serviceJobs[0]?.id ?? ''
    let targetDeviceId = ''
    let allowPromptOverride = false

    const allowedUsersInput = h('textarea', {
      rows: '2',
      placeholder: t('输入允许触发的成员 ID，多个用逗号或换行分隔'),
    })
    const allowedDeptsInput = h('textarea', {
      rows: '2',
      placeholder: t('输入允许触发的部门 ID，多个用逗号或换行分隔'),
    })
    const targetErr = h('div', { class: 'error', role: 'alert' })
    const allowlistErr = h('div', { class: 'error', role: 'alert' })
    const dynamicHost = h('div')

    const accountOptions: Array<[string, string]> = tenantAccounts.length > 0
      ? tenantAccounts.map((a) => [a.id, `${a.label} (${providerLabel(a.provider)})`])
      : [['', t('暂无可用的长连接机器人通道')]]

    const renderDynamic = (): void => {
      setFieldError(null, targetErr, '')
      if (targetKind === 'service_job') {
        const jobOptions: Array<[string, string]> = serviceJobs.length > 0
          ? serviceJobs.map((j) => [j.id, j.name])
          : [['', t('暂无企业定时任务')]]
        dynamicHost.replaceChildren(
          field(t('目标定时任务'), select(jobOptions, targetJobId, (v) => { targetJobId = v }, t('目标定时任务')), null, targetErr),
        )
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
      }
    }
    renderDynamic()

    void openDialog({
      title: t('生成群绑定码'),
      build: (close) => ({
        body: [
          field(t('接入通道'), select(accountOptions, accountId, (v) => { accountId = v }, t('接入通道'))),
          field(t('目标类型'), select([
            ['service_job', t('企业定时任务')],
            ['computer_node', t('电脑节点')],
          ], targetKind, (v) => {
            targetKind = v as 'service_job' | 'computer_node'
            renderDynamic()
          }, t('目标类型'))),
          dynamicHost,
          field(t('允许触发成员 ID 白名单'), allowedUsersInput, t('电脑节点绑定必须至少配置成员或部门白名单')),
          field(t('允许触发部门 ID 白名单'), allowedDeptsInput, null, allowlistErr),
          field(t('允许群消息覆盖提示词'), checkboxCard({
            checked: allowPromptOverride,
            title: t('允许群消息覆盖任务默认提示词'),
            description: t('关闭时仅按定时任务固定提示词执行，防止群聊注入篡改'),
            onchange: (next) => { allowPromptOverride = next },
          })),
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('生成绑定码'), {
            kind: 'primary',
            disabled: accountId === '',
            onclick: (ev) => {
              const allowedUserIds = parseIdList(allowedUsersInput.value)
              const allowedDeptIds = parseIdList(allowedDeptsInput.value)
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
                setFieldError(allowedDeptsInput, allowlistErr, t('请至少填写一个允许触发的成员或部门 ID'))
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
                    allowPromptOverride,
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
    const initialProvider: 'feishu' | 'dingtalk' | 'wecom' | 'weixin' = existing?.provider ?? 'feishu'
    const initialAccountId = existing?.accountId ?? ''
    const initialTargetKind: 'service_job' | 'web_workspace' | 'computer_node' = existing?.targetKind ?? 'web_workspace'
    const initialTargetUserId = existing?.targetUserId ?? (activeUsers[0]?.id ?? '')
    const initialTargetJobId = existing?.targetJobId ?? (serviceJobs[0]?.id ?? '')
    const initialTargetDeviceId = existing?.targetDeviceId ?? ''
    let provider = initialProvider
    let accountId = initialAccountId
    let targetKind = initialTargetKind
    let targetUserId = initialTargetUserId
    let targetJobId = initialTargetJobId
    let targetDeviceId = initialTargetDeviceId
    let allowPromptOverride = existing?.allowPromptOverride ?? false
    let loadedGroups: Array<{ chatId: string; name: string }> = []
    let dialogClosed = false
    let groupLoadSeq = 0
    let groupLoadAbort: AbortController | undefined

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
    const allowedUsersInput = h('input', {
      type: 'text',
      value: (existing?.allowedUserIds ?? []).join(', '),
      placeholder: t('留空不限（仅限兼容 Webhook）或逗号分隔成员 ID'),
    })
    const allowedDeptsInput = h('input', {
      type: 'text',
      value: (existing?.allowedDeptIds ?? []).join(', '),
      placeholder: t('逗号分隔部门 ID'),
    })
    const groupPickerHost = h('div')
    const userFieldHost = h('div')
    const jobFieldHost = h('div')
    const deviceFieldHost = h('div')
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
      ['', t('兼容 Webhook 直连（无网关通道）')],
      ...tenantAccounts.map((a): [string, string] => [a.id, `${a.label} (${providerLabel(a.provider)})`]),
    ]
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
        if (devOptions.length === 0) devOptions.push(['', t('该成员暂无在线设备')])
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
    renderGroupPicker()

    const initialAllowedUsersText = (existing?.allowedUserIds ?? []).join(', ')
    const initialAllowedDeptsText = (existing?.allowedDeptIds ?? []).join(', ')
    const providerSelect = select(providerOptions, provider, (v) => { provider = v as 'feishu' | 'dingtalk' | 'wecom' }, t('IM 平台'))
    providerSelect.disabled = accountId !== ''
    const advancedSection = h('details', { class: 'schedule-advanced', ...(accountId === '' ? { open: '' } : {}) },
      h('summary', { class: 'schedule-advanced-summary' }, t('高级：外部会话 ID 与平台')),
      h('div', { class: 'schedule-advanced-body' },
        field(t('IM 平台'), providerSelect),
        field(t('外部会话 ID'), chatInput, t('填写飞书 chat_id、钉钉 conversationId 或企业微信会话 ID；将机器人拉入未绑定群并发送 /chatid 可自助获取'), chatErr)))

    void openDialog({
      title: isCreate ? t('新增 IM 渠道绑定') : t('编辑 IM 渠道绑定'),
      isDirty: () => chatInput.value.trim() !== (existing?.externalChatId ?? '')
        || provider !== initialProvider
        || accountId !== initialAccountId
        || targetKind !== initialTargetKind
        || (targetKind !== 'service_job' && targetUserId !== initialTargetUserId)
        || (targetKind === 'service_job' && targetJobId !== initialTargetJobId)
        || (targetKind === 'computer_node' && targetDeviceId !== initialTargetDeviceId)
        || allowedUsersInput.value.trim() !== initialAllowedUsersText
        || allowedDeptsInput.value.trim() !== initialAllowedDeptsText
        || allowPromptOverride !== (existing?.allowPromptOverride ?? false),
      build: (close) => ({
        body: [
          field(t('接入通道'), select(accountOptions, accountId, (v) => {
            accountId = v
            groupLoadAbort?.abort()
            groupLoadSeq += 1
            loadedGroups = []
            const chosen = accountById.get(v)
            if (chosen !== undefined) {
              provider = chosen.provider
              providerSelect.value = chosen.provider
              providerSelect.disabled = true
            } else {
              providerSelect.disabled = false
              advancedSection.open = true
            }
            renderGroupPicker()
          }, t('接入通道'))),
          groupPickerHost,
          field(t('目标类型'), select(targetKindOptions, targetKind, (v) => {
            targetKind = v as 'service_job' | 'web_workspace' | 'computer_node'
            drawDynamicFields()
          }, t('目标类型'))),
          userFieldHost,
          jobFieldHost,
          deviceFieldHost,
          field(t('允许触发成员 ID 白名单'), allowedUsersInput, t('网关群聊绑定个人工作区或电脑节点时需至少配置成员或部门白名单')),
          field(t('允许触发部门 ID 白名单'), allowedDeptsInput, null, allowlistErr),
          field(t('允许群消息覆盖提示词'), checkboxCard({
            checked: allowPromptOverride,
            title: t('允许群消息覆盖任务默认提示词'),
            onchange: (next) => { allowPromptOverride = next },
          })),
          advancedSection,
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (ev) => {
              const externalChatId = chatInput.value.trim()
              const allowedUserIds = parseIdList(allowedUsersInput.value)
              const allowedDeptIds = parseIdList(allowedDeptsInput.value)
              if (setFieldError(chatInput, chatErr, externalChatId === '' ? t('请填写外部会话 ID') : '')) {
                advancedSection.open = true
                chatInput.focus()
                return
              }
              if (targetKind !== 'service_job' && setFieldError(userSelect, userErr, targetUserId === '' ? t('请选择关联成员') : '')) { userSelect.focus(); return }
              if (targetKind === 'service_job' && setFieldError(activeJobSelect, targetErr, targetJobId === '' ? t('请选择目标定时任务') : '')) { activeJobSelect?.focus(); return }
              if (targetKind === 'computer_node' && setFieldError(activeDeviceSelect, targetErr, targetDeviceId === '' ? t('请选择目标电脑节点') : '')) { activeDeviceSelect?.focus(); return }
              if (accountId !== '' && (targetKind === 'computer_node' || targetKind === 'web_workspace') && allowedUserIds.length === 0 && allowedDeptIds.length === 0) {
                setFieldError(allowedDeptsInput, allowlistErr, t('网关群聊绑定个人工作区或电脑节点时需至少配置成员或部门白名单'))
                allowedDeptsInput.focus()
                return
              }
              const btn = ev.currentTarget as HTMLButtonElement
              void busy(btn, async () => {
                try {
                  const payload = {
                    provider,
                    accountId,
                    externalChatId,
                    targetKind,
                    targetUserId: targetKind === 'service_job' ? '' : targetUserId,
                    ...(targetKind === 'service_job' ? { targetJobId, targetDeviceId: null } : {}),
                    ...(targetKind === 'computer_node' ? { targetDeviceId, targetJobId: null } : {}),
                    ...(targetKind === 'web_workspace' ? { targetDeviceId: null, targetJobId: null } : {}),
                    allowedUserIds,
                    allowedDeptIds,
                    allowPromptOverride,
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

  // Section 1: Channel ingress & status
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
        text: t('配置企业微信、飞书 / Lark 或钉钉长连接后，成员可直接在私聊或群聊中派单与审批'),
        action: canEdit ? h('div', { class: 'im-channel-actions' },
          button(t('接入飞书 / Lark'), { iconName: 'plus', onclick: () => openFeishuAccountDialog() }),
          button(t('接入钉钉'), { iconName: 'plus', onclick: () => openDingTalkAccountDialog() }),
          button(t('接入企业微信'), { iconName: 'plus', onclick: () => openWecomAccountDialog() })) : null,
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
  const channelsPanel = panel({
    title: t('渠道接入与状态'),
    description: t('管理飞书 / Lark、钉钉、企业微信 AI Bot 长连接通道及成员个人微信扫码接入状态'),
    actions: canEdit ? [
      button(t('接入飞书 / Lark'), { iconName: 'plus', onclick: () => openFeishuAccountDialog() }),
      button(t('接入钉钉'), { iconName: 'plus', onclick: () => openDingTalkAccountDialog() }),
      button(t('接入企业微信'), { iconName: 'plus', onclick: () => openWecomAccountDialog() }),
    ] : [],
    body: [
      !channelsResp.gatewayConfigured
        ? callout('info', t('当前服务端未配置 DSMATRIX_IM_GATEWAY_URL 与 DSMATRIX_IM_GATEWAY_TOKEN，长连接与个人微信扫码能力处于待启用状态。'))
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
          if (usersCount === 0 && deptsCount === 0) return badge(t('未限制（仅兼容）'), 'plain')
          const parts: string[] = []
          if (usersCount > 0) parts.push(tf('{n} 名成员', { n: usersCount }))
          if (deptsCount > 0) parts.push(tf('{n} 个部门', { n: deptsCount }))
          const deptTitle = (row.allowedDeptIds ?? []).map((id) => deptNameById.get(id) ?? id).join(', ')
          return h('span', { class: 'cell-sub', ...(deptTitle ? { 'aria-label': deptTitle } : {}) }, parts.join(' · '))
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

  // Section 3: Legacy webhook compatibility panel
  const webhookPanel = panel({
    title: t('Webhook 兼容入口'),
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

  ctx.render([{ label: t('IM 渠道绑定') }], [
    pageHead({
      title: t('IM 渠道绑定'),
      actions: canEdit ? [
        button(t('生成群绑定码'), { onclick: () => openGroupBindCodeDialog() }),
        button(t('新增绑定'), { kind: 'primary', iconName: 'plus', onclick: () => openBindingDialog() }),
      ] : [],
    }),
    !canEdit ? readOnlyBanner(t('仅系统管理员可维护 IM 渠道绑定；当前角色仅支持只读查看')) : null,
    channelsPanel,
    panel({ title: t('群聊与任务绑定'), body: bindingsTable, flush: true }),
    webhookPanel,
  ].filter(Boolean))
}
