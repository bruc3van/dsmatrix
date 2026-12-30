import { t, tf } from '../i18n.ts'
import { type ConsoleMe } from '../types.ts'
import {
  button, callout, checkboxCard, field, h, icon, panel, segmentedControl, select,
  setFieldError, } from '../ui.ts'
import type { ProtocolToolCapability } from '@dsmatrix/protocol/desired-state'
import {
  CAPABILITY_DOMAINS,
  isSecurityProfileTier,
  KNOWN_TOOLS,
  TOOL_GROUPS,
  TOOL_QUICK_PRESETS,
  } from './resolver.ts'
import type { ProfileDraft } from './types.ts'

export function chips(values: readonly string[], onRemove: (value: string) => void, writable: boolean): HTMLDivElement {
  return h('div', {}, values.map(value => h('span', { class: 'chip' }, value, writable && h('button', { type: 'button', 'aria-label': tf('移除 {name}', { name: value }), 'data-tooltip': tf('移除 {name}', { name: value }), onclick: () => { onRemove(value) } }, icon('x')))))
}

export function addRow(
  placeholder: string,
  onAdd: (value: string) => void,
  writable: boolean,
  validate?: (value: string) => string | undefined,
): HTMLDivElement | null {
  if (!writable) return null
  const input = h('input', { placeholder, autocomplete: 'off' })
  const error = h('div', { class: 'error' })
  const add = () => {
    const value = input.value.trim()
    if (value === '') return
    const problem = validate?.(value)
    if (problem) { error.textContent = problem; return }
    error.textContent = ''
    onAdd(value)
    input.value = ''
  }
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add() } })
  return h('div', {}, h('div', { class: 'inline-add' }, input, button(t('添加'), { onclick: add })), error)
}

export function toolsTab(
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  features?: ConsoleMe['features'],
): HTMLDivElement {
  const spec = draft.spec
  const host = h('div')
  let fineToolsOpen = Boolean(spec.tools?.message)
  let wsAdvancedOpen = Boolean(
    spec.workspace?.defaultKind !== undefined || spec.workspace?.vdIdleDemoteMinutes !== undefined,
  )
  const redraw = (focusSelector?: string) => {
    changed()
    host.replaceChildren(content())
    if (focusSelector !== undefined) {
      host.querySelector<HTMLElement>(focusSelector)?.focus()
    }
  }
  const content = () => {
    const denyCaps = spec.tools?.denyCapabilities ?? []
    const terminalDisabled = denyCaps.includes('terminal')
      || Boolean(spec.tools?.deny?.includes('bash') && spec.tools.deny.includes('pwsh'))
    const individualDenyCount = spec.tools?.deny?.length ?? 0
    const fineToolsSummary = individualDenyCount > 0 || Boolean(spec.tools?.message)
      ? tf('精细工具控制与拦截提示（已单独禁用 {n} 项）', { n: individualDenyCount })
      : t('精细工具控制与拦截提示（高级）')
    const fineToolsDetails = h('details', {
      class: 'schedule-advanced',
      ...(fineToolsOpen ? { open: '' } : {}),
      ontoggle: (ev: Event) => {
        fineToolsOpen = (ev.currentTarget as HTMLDetailsElement).open
      },
    },
    h('summary', { class: 'schedule-advanced-summary' }, fineToolsSummary),
    h('div', { class: 'schedule-advanced-body' },
      ...TOOL_GROUPS.map(group => h('div', {}, h('div', { class: 'section-title' }, group.title), h('div', { class: 'checks' }, group.tools.map(tool => {
        const on = tool.id.every(name => Boolean(spec.tools?.deny?.includes(name)))
        return h('label', { class: 'check' + (on ? ' on' : '') },
          h('input', { type: 'checkbox', checked: on, disabled: !writable, onchange: (event: Event) => {
            const target = event.target as HTMLInputElement
            spec.tools ??= {}
            const deny = new Set<string>(spec.tools.deny ?? [])
            for (const name of tool.id) {
              if (target.checked) deny.add(name)
              else deny.delete(name)
            }
            spec.tools.deny = [...deny]
            if (spec.tools.deny.length === 0) delete spec.tools.deny
            if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
            redraw()
          } }),
          h('div', {}, h('div', { class: 'check-title' }, tf('禁用{space}{label}', { space: /^[A-Za-z]/.test(tool.label) ? ' ' : '', label: tool.label })), h('div', { class: 'check-desc' }, tool.desc)))
      })))),
      h('div', { class: 'field' }, h('div', { class: 'label' }, t('其他禁用的工具')),
        chips((spec.tools?.deny ?? []).filter(name => !KNOWN_TOOLS.has(name)), (name) => {
          if (!spec.tools?.deny) return
          spec.tools.deny = spec.tools.deny.filter(item => item !== name)
          if (spec.tools.deny.length === 0) delete spec.tools.deny
          if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
          redraw()
        }, writable),
        addRow(t('输入工具名，例如 job_kill 或 mcp__srv__tool'), (name) => { spec.tools ??= {}; spec.tools.deny = [...new Set([...(spec.tools.deny ?? []), name])]; redraw() }, writable,
          value => (/^[A-Za-z0-9_-]{1,128}$/.test(value) ? undefined : t('工具名仅支持字母、数字、下划线和连字符')))),
      field(t('拦截提示'), h('input', { value: spec.tools?.message ?? '', disabled: !writable, placeholder: t('该工具已被管理员禁用。'), oninput: (event: Event) => {
        const target = event.target as HTMLInputElement
        spec.tools ??= {}
        if (target.value === '') delete spec.tools.message; else spec.tools.message = target.value
        if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
        changed()
      } }), t('工具被拦截时返回给模型的提示，模型会据此向员工说明原因'))))

    const cuaDisabledByCap = denyCaps.includes('desktop-automation')
    let activeCuaMode: 'disabled' | 'approval-required' | 'enabled' = 'enabled'
    if (cuaDisabledByCap || spec.cua?.disabled === true || spec.cua?.mode === 'disabled') activeCuaMode = 'disabled'
    else if (spec.cua?.mode === 'approval-required') activeCuaMode = 'approval-required'

    const cloudDisabled = spec.workspace?.cloudExecutionEnabled === false

    return panel({
      title: t('工具权限与安全档位'),
      description: t('按能力域或安全档位快速配置，多场景包叠加时取更严格的规则'),
      body: [
        writable && h('div', { class: 'field' },
          h('div', { class: 'label' }, t('快捷模板填充')),
          h('div', { class: 'actions' }, TOOL_QUICK_PRESETS.map(preset => button(preset.label, {
            kind: 'small',
            onclick: () => {
              spec.tools ??= {}
              if (preset.denyCapabilities.length > 0) spec.tools.denyCapabilities = [...preset.denyCapabilities]
              else delete spec.tools.denyCapabilities
              if (preset.deny.length > 0) spec.tools.deny = [...preset.deny]
              else delete spec.tools.deny
              if (preset.denyCapabilities.includes('desktop-automation')) {
                spec.cua = { disabled: true, mode: 'disabled' }
              } else if (spec.cua?.disabled === true || spec.cua?.mode === 'disabled') {
                delete spec.cua
              }
              if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
              redraw()
            },
          }))),
        ),
        terminalDisabled && callout('warn', t('禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本')),
        (() => {
          const tierSelect = select([
            ['', t('沿用租户默认')],
            ['relaxed', t('宽松（relaxed）')],
            ['standard', t('标准（standard）')],
            ['strict', t('严格（strict）')],
          ], spec.securityProfile ?? '', (val) => {
            if (val === '') delete spec.securityProfile
            else if (isSecurityProfileTier(val)) spec.securityProfile = val
            changed()
          }, t('引用租户安全档位'))
          tierSelect.disabled = !writable
          return field(t('引用租户安全档位'), tierSelect, t('多场景包叠加时自动取最严安全档位'))
        })(),
        h('div', { class: 'section-title' }, t('能力域整组禁用')),
        h('div', { class: 'checks' }, CAPABILITY_DOMAINS.map((cap) => {
          const on = denyCaps.includes(cap.id)
          return h('label', { class: 'check' + (on ? ' on' : '') },
            h('input', { type: 'checkbox', checked: on, disabled: !writable, onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              spec.tools ??= {}
              const set = new Set<ProtocolToolCapability>(spec.tools.denyCapabilities ?? [])
              if (target.checked) set.add(cap.id)
              else set.delete(cap.id)
              if (cap.id === 'desktop-automation') {
                if (target.checked) spec.cua = { disabled: true, mode: 'disabled' }
                else if (spec.cua?.disabled === true || spec.cua?.mode === 'disabled') delete spec.cua
              }
              if (set.size > 0) spec.tools.denyCapabilities = [...set]
              else delete spec.tools.denyCapabilities
              if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
              redraw()
            } }),
            h('div', {}, h('div', { class: 'check-title' }, tf('禁用 {label}', { label: cap.label })), h('div', { class: 'check-desc' }, cap.desc)))
        })),
        fineToolsDetails,
        field(
          t('桌面操控策略'),
          (() => {
            const seg = segmentedControl(
              [
                { id: 'disabled', label: t('禁止'), disabled: !writable },
                { id: 'approval-required', label: t('需审批'), disabled: !writable },
                { id: 'enabled', label: t('允许'), disabled: !writable },
              ],
              activeCuaMode,
              {
                ariaLabel: t('桌面操控策略'),
                onchange: (val) => {
                  if (!writable) return
                  if (val === 'disabled') {
                    spec.cua = { disabled: true, mode: 'disabled' }
                    spec.tools ??= {}
                    const nextCaps = new Set<ProtocolToolCapability>(spec.tools.denyCapabilities ?? [])
                    nextCaps.add('desktop-automation')
                    spec.tools.denyCapabilities = [...nextCaps]
                  } else {
                    if (spec.tools?.denyCapabilities?.includes('desktop-automation')) {
                      const nextCaps = spec.tools.denyCapabilities.filter(c => c !== 'desktop-automation')
                      if (nextCaps.length > 0) spec.tools.denyCapabilities = nextCaps
                      else delete spec.tools.denyCapabilities
                      if (!spec.tools.deny && !spec.tools.denyCapabilities && !spec.tools.denyMcp && !spec.tools.message) delete spec.tools
                    }
                    if (val === 'approval-required') spec.cua = { mode: 'approval-required' }
                    else delete spec.cua
                  }
                  redraw('[data-cua-segmented] [aria-checked="true"], [data-cua-segmented] [aria-pressed="true"]')
                },
              },
            )
            seg.setAttribute('data-cua-segmented', '')
            return seg
          })(),
          t('与上方「操控电脑屏幕」能力域自动同步；多场景包合并时以更严格为准（禁止 > 需审批 > 允许）'),
        ),
        field(
          t('个人定时任务'),
          (() => {
            const card = checkboxCard({
              checked: spec.schedule?.personalEnabled === false,
              disabled: !writable,
              title: t('禁用个人定时任务'),
              description: t('勾选后成员客户端与云端工作区将锁定禁用个人定时任务工具'),
              onchange: (checked) => {
                if (checked) {
                  spec.schedule = { personalEnabled: false }
                } else {
                  delete spec.schedule
                }
                redraw('[data-personal-schedule-check] input[type="checkbox"]')
              },
            })
            card.setAttribute('data-personal-schedule-check', '')
            return card
          })(),
        ),
        (() => {
          const cleanupWorkspace = (): void => {
            if (spec.workspace !== undefined && Object.keys(spec.workspace).length === 0) {
              delete spec.workspace
            }
          }
          const ws = spec.workspace
          const vdDisabled = ws?.allowedKinds !== undefined && !ws.allowedKinds.includes('virtual_desktop')
          const vdAllowed = !cloudDisabled && !vdDisabled
          const activeAccessMode: 'allowed' | 'web_only' | 'disabled' = cloudDisabled
            ? 'disabled'
            : vdDisabled
              ? 'web_only'
              : 'allowed'
          const activeDefaultKind: 'unset' | 'web' | 'virtual_desktop' = ws?.defaultKind === 'virtual_desktop' && vdAllowed
            ? 'virtual_desktop'
            : ws?.defaultKind === 'web'
              ? 'web'
              : 'unset'
          const activeAutoEscalate: 'unset' | 'enabled' | 'disabled' = ws?.autoEscalateMode === 'enabled'
            ? 'enabled'
            : ws?.autoEscalateMode === 'disabled'
              ? 'disabled'
              : 'unset'
          const activeBrowserPool: 'unset' | 'enabled' | 'disabled' = ws?.browserPoolMode === 'enabled'
            ? 'enabled'
            : ws?.browserPoolMode === 'disabled'
              ? 'disabled'
              : 'unset'

          const accessSeg = segmentedControl(
            [
              { id: 'allowed', label: t('允许使用（默认）'), disabled: !writable },
              { id: 'web_only', label: t('仅限 Web（禁用虚拟桌面）'), disabled: !writable },
              { id: 'disabled', label: t('禁止云端执行'), disabled: !writable },
            ],
            activeAccessMode,
            {
              ariaLabel: t('云端工作区访问'),
              onchange: (val) => {
                if (!writable) return
                if (val === 'disabled') {
                  spec.workspace = { cloudExecutionEnabled: false }
                } else if (val === 'web_only') {
                  spec.workspace ??= {}
                  delete spec.workspace.cloudExecutionEnabled
                  spec.workspace.allowedKinds = ['web']
                  if (spec.workspace.defaultKind === 'virtual_desktop') delete spec.workspace.defaultKind
                  if (spec.workspace.autoEscalateMode === 'enabled') delete spec.workspace.autoEscalateMode
                  delete spec.workspace.vdIdleDemoteMinutes
                } else {
                  spec.workspace ??= {}
                  delete spec.workspace.cloudExecutionEnabled
                  delete spec.workspace.allowedKinds
                }
                cleanupWorkspace()
                redraw('[data-ws-access-mode] [aria-checked="true"], [data-ws-access-mode] [aria-pressed="true"]')
              },
            },
          )
          accessSeg.setAttribute('data-ws-access-mode', '')

          const defaultKindSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（Web 工作区）'), disabled: !writable },
              { id: 'web', label: t('Web 工作区'), disabled: !writable },
              { id: 'virtual_desktop', label: t('云端虚拟桌面'), disabled: !writable || !vdAllowed },
            ],
            activeDefaultKind,
            {
              ariaLabel: t('默认工作区类型'),
              onchange: (val) => {
                if (!writable) return
                spec.workspace ??= {}
                if (val === 'virtual_desktop' && vdAllowed) spec.workspace.defaultKind = 'virtual_desktop'
                else if (val === 'web') spec.workspace.defaultKind = 'web'
                else delete spec.workspace.defaultKind
                cleanupWorkspace()
                redraw('[data-ws-default-kind] [aria-checked="true"], [data-ws-default-kind] [aria-pressed="true"]')
              },
            },
          )
          defaultKindSeg.setAttribute('data-ws-default-kind', '')

          const autoEscalateSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（关闭）'), disabled: !writable },
              { id: 'enabled', label: t('允许'), disabled: !writable || !vdAllowed },
              { id: 'disabled', label: t('禁止'), disabled: !writable },
            ],
            activeAutoEscalate,
            {
              ariaLabel: t('自动升级至云端虚拟桌面'),
              onchange: (val) => {
                if (!writable) return
                spec.workspace ??= {}
                if (val === 'enabled' && vdAllowed) spec.workspace.autoEscalateMode = 'enabled'
                else if (val === 'disabled') spec.workspace.autoEscalateMode = 'disabled'
                else delete spec.workspace.autoEscalateMode
                cleanupWorkspace()
                redraw('[data-ws-auto-escalate] [aria-checked="true"], [data-ws-auto-escalate] [aria-pressed="true"]')
              },
            },
          )
          autoEscalateSeg.setAttribute('data-ws-auto-escalate', '')

          const browserPoolSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（关闭）'), disabled: !writable },
              { id: 'enabled', label: t('允许'), disabled: !writable },
              { id: 'disabled', label: t('禁止'), disabled: !writable },
            ],
            activeBrowserPool,
            {
              ariaLabel: t('云端隔离浏览器'),
              onchange: (val) => {
                if (!writable) return
                spec.workspace ??= {}
                if (val === 'enabled') spec.workspace.browserPoolMode = 'enabled'
                else if (val === 'disabled') spec.workspace.browserPoolMode = 'disabled'
                else delete spec.workspace.browserPoolMode
                cleanupWorkspace()
                redraw('[data-ws-browser-pool] [aria-checked="true"], [data-ws-browser-pool] [aria-pressed="true"]')
              },
            },
          )
          browserPoolSeg.setAttribute('data-ws-browser-pool', '')

          const demoteError = h('div', { class: 'error', role: 'alert' })
          const demoteInput = h('input', {
            type: 'number',
            min: '5',
            max: '1440',
            step: '1',
            value: ws?.vdIdleDemoteMinutes !== undefined ? String(ws.vdIdleDemoteMinutes) : '',
            placeholder: t('留空跟随服务端默认（15 分钟）'),
            disabled: !writable,
            oninput: (event: Event) => {
              const raw = (event.target as HTMLInputElement).value.trim()
              spec.workspace ??= {}
              if (raw === '') {
                delete spec.workspace.vdIdleDemoteMinutes
                setFieldError(demoteInput, demoteError, '')
                cleanupWorkspace()
                changed()
                return
              }
              const parsed = Number(raw)
              if (!Number.isInteger(parsed) || parsed < 5 || parsed > 1440) {
                setFieldError(demoteInput, demoteError, t('请输入 5–1440 之间的整数'))
                spec.workspace.vdIdleDemoteMinutes = Number.isFinite(parsed) ? parsed : -1
                changed()
                return
              }
              setFieldError(demoteInput, demoteError, '')
              spec.workspace.vdIdleDemoteMinutes = parsed
              cleanupWorkspace()
              changed()
            },
          })
          if (
            ws?.vdIdleDemoteMinutes !== undefined
            && (!Number.isInteger(ws.vdIdleDemoteMinutes) || ws.vdIdleDemoteMinutes < 5 || ws.vdIdleDemoteMinutes > 1440)
          ) {
            setFieldError(demoteInput, demoteError, t('请输入 5–1440 之间的整数'))
          }

          const wsAdvSummary = ws?.defaultKind === 'virtual_desktop' || ws?.vdIdleDemoteMinutes !== undefined
            ? tf('云端工作区高级参数（默认：{kind} · {min} 分钟切回）', {
                kind: ws?.defaultKind === 'virtual_desktop' ? t('云端虚拟桌面') : t('Web 工作区'),
                min: ws?.vdIdleDemoteMinutes ?? 15,
              })
            : t('云端工作区高级参数（默认：Web 工作区 · 15 分钟自动切回）')

          const wsAdvancedDetails = h('details', {
            class: 'schedule-advanced',
            ...(wsAdvancedOpen ? { open: '' } : {}),
            ontoggle: (ev: Event) => {
              wsAdvancedOpen = (ev.currentTarget as HTMLDetailsElement).open
            },
          },
          h('summary', { class: 'schedule-advanced-summary' }, wsAdvSummary),
          h('div', { class: 'schedule-advanced-body' },
            field(t('默认工作区类型'), defaultKindSeg, t('首次自动创建云端工作区时使用的初始类型')),
            vdAllowed
              ? field(t('虚拟桌面闲置自动切回时长（分钟）'), h('div', {}, demoteInput, demoteError), t('范围 5–1440 分钟；多场景包合并取最小值，管理员锁定工作区类型时不受影响'))
              : null))

          const unconfiguredModules: string[] = []
          if (features?.orchestrator === false) unconfiguredModules.push(t('云端工作区编排服务'))
          else if (features?.virtualDesktop === false) unconfiguredModules.push(t('云端虚拟桌面镜像'))
          if (features?.browserPool === false) unconfiguredModules.push(t('云端隔离浏览器服务'))

          return h('div', {},
            h('div', { class: 'section-title' }, t('云端工作区与浏览器')),
            unconfiguredModules.length > 0
              ? callout('info', tf('服务端尚未启用以下扩展模块：{list}。当前保存的策略将在对应模块启用后自动生效。', { list: unconfiguredModules.join('、') }))
              : null,
            field(t('云端工作区访问'), accessSeg, t('禁止云端执行将同时关闭云端工作区访问、桌面转交云端执行及 IM 个人云端派单')),
            !cloudDisabled && vdAllowed
              ? field(t('自动升级至云端虚拟桌面'), autoEscalateSeg, t('任务需要图形界面时自动从 Web 工作区升档；多场景包合并时禁止优先'))
              : null,
            !cloudDisabled
              ? field(t('云端隔离浏览器'), browserPoolSeg, t('为 Web 工作区与后台执行节点提供无状态的隔离浏览器'))
              : null,
            !cloudDisabled ? wsAdvancedDetails : null)
        })(),
        (() => {
          const cleanupIm = (): void => {
            if (spec.im !== undefined && Object.keys(spec.im).length === 0) {
              delete spec.im
            }
          }
          const im = spec.im
          const activeDmMode: 'unset' | 'enabled' | 'disabled' = im?.personalDmMode === 'enabled'
            ? 'enabled'
            : im?.personalDmMode === 'disabled'
              ? 'disabled'
              : 'unset'
          const activeWeixinMode: 'unset' | 'enabled' | 'disabled' = im?.personalWeixinMode === 'enabled'
            ? 'enabled'
            : im?.personalWeixinMode === 'disabled'
              ? 'disabled'
              : 'unset'
          const activeReplyMode: 'unset' | 'summary' | 'status_only' = im?.replyBodyMode === 'summary'
            ? 'summary'
            : im?.replyBodyMode === 'status_only'
              ? 'status_only'
              : 'unset'

          const dmSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（关闭）'), disabled: !writable },
              { id: 'enabled', label: t('允许'), disabled: !writable },
              { id: 'disabled', label: t('禁止'), disabled: !writable },
            ],
            activeDmMode,
            {
              ariaLabel: t('个人 IM 私聊调度'),
              onchange: (val) => {
                if (!writable) return
                spec.im ??= {}
                if (val === 'enabled' || val === 'disabled') spec.im.personalDmMode = val
                else delete spec.im.personalDmMode
                cleanupIm()
                redraw('[data-im-personal-dm] [aria-checked="true"], [data-im-personal-dm] [aria-pressed="true"]')
              },
            },
          )
          dmSeg.setAttribute('data-im-personal-dm', '')

          const weixinSeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（关闭）'), disabled: !writable },
              { id: 'enabled', label: t('允许'), disabled: !writable },
              { id: 'disabled', label: t('禁止'), disabled: !writable },
            ],
            activeWeixinMode,
            {
              ariaLabel: t('个人微信扫码接入'),
              onchange: (val) => {
                if (!writable) return
                spec.im ??= {}
                if (val === 'enabled' || val === 'disabled') spec.im.personalWeixinMode = val
                else delete spec.im.personalWeixinMode
                cleanupIm()
                redraw('[data-im-personal-weixin] [aria-checked="true"], [data-im-personal-weixin] [aria-pressed="true"]')
              },
            },
          )
          weixinSeg.setAttribute('data-im-personal-weixin', '')

          const replySeg = segmentedControl(
            [
              { id: 'unset', label: t('默认（脱敏摘要）'), disabled: !writable },
              { id: 'summary', label: t('脱敏正文摘要'), disabled: !writable },
              { id: 'status_only', label: t('仅状态与链接'), disabled: !writable },
            ],
            activeReplyMode,
            {
              ariaLabel: t('IM 回传内容模式'),
              onchange: (val) => {
                if (!writable) return
                spec.im ??= {}
                if (val === 'summary' || val === 'status_only') spec.im.replyBodyMode = val
                else delete spec.im.replyBodyMode
                cleanupIm()
                redraw('[data-im-reply-body] [aria-checked="true"], [data-im-reply-body] [aria-pressed="true"]')
              },
            },
          )
          replySeg.setAttribute('data-im-reply-body', '')

          return h('div', {},
            h('div', { class: 'section-title' }, t('IM 会话调度')),
            cloudDisabled
              ? callout('warn', t('当前场景包已禁止云端执行；个人 IM 私聊调度与个人微信扫码接入须先允许云端工作区方可生效。'))
              : null,
            features?.imGateway === false
              ? callout('info', t('服务端尚未启用独立 IM 长连接网关服务，个人微信扫码接入暂未激活。'))
              : null,
            field(t('个人 IM 私聊调度'), dmSeg, t('允许成员通过企业机器人私聊发起云端任务并接收审批通知；多场景包合并时禁止优先')),
            field(t('个人微信扫码接入'), weixinSeg, t('允许成员在工作台扫码绑定个人微信；多场景包合并时禁止优先')),
            field(t('IM 回传内容模式'), replySeg, t('控制任务结果回传 IM 时是否附带脱敏后的正文摘要；多场景包合并时「仅状态与链接」优先')))
        })(),
      ],
    })
  }
  host.append(content())
  return host
}
