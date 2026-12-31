import { t, tf } from '../i18n.ts'
import { type ConsoleMe } from '../types.ts'
import {
  badge, button, callout, field, h, icon, panel, segmentedControl, setFieldError, settingRow,
} from '../ui.ts'
import type { ProtocolSecurityProfileTier } from '@dsmatrix/protocol/desired-state'
import {
  affectedCliSkills,
  applyPermissionMode,
  cleanupToolsSpec,
  countFineToolExceptions,
  detectPermissionMode,
  getAgentState,
  getCuaState,
  getFilesystemState,
  getHostAdminState,
  getMcpCapabilityAllowed,
  getNetworkState,
  getPermissionModeTemplate,
  getPersonalScheduleAllowed,
  getTerminalState,
  isToolCoveredByDomain,
  PRIMARY_PERMISSION_MODES,
  setAgentAllowed,
  setCuaState,
  setFilesystemState,
  setHostAdminAllowed,
  setMcpCapabilityAllowed,
  setNetworkAllowed,
  setPersonalScheduleAllowed,
  setTerminalAllowed,
  summarizeSecurityTierPreset,
  type LegacyPolicyHint,
} from './policy-model.ts'
import {
  FINE_TOOL_GROUPS,
  isSecurityProfileTier,
  KNOWN_TOOLS,
} from './resolver.ts'
import type { ProfileDraft, ProfileSecurityContext } from './types.ts'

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

function tierDisplayLabel(tier: ProtocolSecurityProfileTier | undefined): string {
  if (tier === 'strict') return t('严格')
  if (tier === 'relaxed') return t('宽松')
  return t('标准')
}

function legacyHintLabel(hint: LegacyPolicyHint): string {
  if (hint === 'office') return t('旧版办公安全策略')
  if (hint === 'strict') return t('旧版严格管控策略')
  return t('旧版只读助理策略')
}

function positiveCheckboxControl({
  allowed,
  indeterminate = false,
  stateText,
  stateTone = 'plain',
  ariaLabel,
  disabled,
  dataAttr,
  capKey,
  onchange,
}: {
  allowed: boolean
  indeterminate?: boolean
  stateText: string
  stateTone?: string
  ariaLabel: string
  disabled: boolean
  dataAttr?: string
  capKey?: string
  onchange: (checked: boolean) => void
}): HTMLLabelElement {
  const input = h('input', {
    type: 'checkbox',
    checked: allowed && !indeterminate,
    disabled,
    'aria-label': ariaLabel,
    onchange: (event: Event) => {
      const target = event.target as HTMLInputElement
      onchange(target.checked)
    },
  })
  input.indeterminate = indeterminate
  const attrs: Record<string, string> = { class: 'cap-check' + (disabled ? ' disabled' : '') }
  if (dataAttr) attrs[dataAttr] = ''
  if (capKey) attrs['data-cap-check'] = capKey
  return h('label', attrs,
    badge(stateText, stateTone),
    input)
}

export function toolsTab(
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  features?: ConsoleMe['features'],
  securityContext?: ProfileSecurityContext | null,
): HTMLDivElement {
  const spec = draft.spec
  const host = h('div')
  let fineToolsOpen = false
  let wsAdvancedOpen = Boolean(
    spec.workspace?.defaultKind !== undefined || spec.workspace?.vdIdleDemoteMinutes !== undefined,
  )
  let cloudImOpen = Boolean(spec.workspace || spec.im)
    || features?.orchestrator !== false
    || features?.browserPool !== false
    || features?.imGateway !== false

  const redraw = (focusSelector?: string) => {
    changed()
    host.replaceChildren(...content())
    if (focusSelector !== undefined) {
      host.querySelector<HTMLElement>(focusSelector)?.focus()
    }
  }

  const buildAgentPermissionsPanel = (): HTMLElement => {
    const detected = detectPermissionMode(spec)
    const termState = getTerminalState(spec)
    const fsState = getFilesystemState(spec)
    const netState = getNetworkState(spec)
    const cuaMode = getCuaState(spec)
    const personalScheduleAllowed = getPersonalScheduleAllowed(spec)
    const hostAdminState = getHostAdminState(spec)
    const agentState = getAgentState(spec)
    const mcpAllowed = getMcpCapabilityAllowed(spec)
    const cliSkills = termState.affectsPython ? affectedCliSkills(spec) : []
    const fineCount = countFineToolExceptions(spec)
    const totalFineExtra = fineCount.extraGroupCount + fineCount.customToolCount + fineCount.denyMcpCount

    const modeGrid = h('div', { class: 'mode-grid', role: 'group', 'aria-label': t('岗位权限模式') },
      PRIMARY_PERMISSION_MODES.map((modeId) => {
        const tpl = getPermissionModeTemplate(modeId)
        const active = detected.mode === modeId
        return h('button', {
          type: 'button',
          class: 'mode-card' + (active ? ' active' : ''),
          'aria-pressed': active ? 'true' : 'false',
          'data-mode-card': modeId,
          disabled: !writable,
          onclick: () => {
            applyPermissionMode(spec, modeId)
            redraw(`[data-mode-card="${modeId}"]`)
          },
        },
        h('div', { class: 'mode-card-title title-line' },
          t(tpl.labelZh),
          modeId === 'doc-analysis-office' && badge(t('办公推荐'), 'plain')),
        h('div', { class: 'mode-card-desc' }, t(tpl.descriptionZh)))
      }),
    )

    const legacyTargetMode = detected.legacyHint === 'readonly' ? 'readonly-qa' : 'doc-analysis-office'
    const legacyCallout = detected.legacyHint
      ? callout('info', h('div', { class: 'title-line' },
          h('span', {}, tf('当前配置来自{legacy}；可保持不变，或一键切换为推荐的「{target}」模式。', {
            legacy: legacyHintLabel(detected.legacyHint),
            target: t(getPermissionModeTemplate(legacyTargetMode).labelZh),
          })),
          writable && button(t('升级为推荐模式'), {
            kind: 'small',
            onclick: () => {
              applyPermissionMode(spec, legacyTargetMode)
              redraw(`[data-mode-card="${legacyTargetMode}"]`)
            },
          })))
      : null

    const platformSuffix = termState.restrictedPlatforms === 'unix'
      ? t('（仅影响 macOS / Linux）')
      : termState.restrictedPlatforms === 'windows'
        ? t('（仅影响 Windows）')
        : ''
    const pythonWarning = termState.affectsPython
      ? callout('warn', cliSkills.length > 0
          ? tf('禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本；以下关联 CLI 技能也将受限：{skills}', {
              skills: cliSkills.slice(0, 6).join(t('、')) + (cliSkills.length > 6 ? '…' : ''),
            }) + platformSuffix
          : t('禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本') + platformSuffix)
      : null

    const fsSeg = segmentedControl(
      [
        { id: 'readwrite', label: t('允许读写'), disabled: !writable },
        { id: 'readonly', label: t('仅只读'), disabled: !writable },
        { id: 'disabled', label: t('禁止'), disabled: !writable },
      ],
      fsState === 'partial' ? '' : fsState,
      {
        ariaLabel: t('文件系统与文档'),
        onchange: (val) => {
          if (!writable) return
          if (val === 'readwrite' || val === 'readonly' || val === 'disabled') {
            setFilesystemState(spec, val)
            redraw('[data-fs-segmented] [aria-pressed="true"]')
          }
        },
      },
    )
    fsSeg.setAttribute('data-fs-segmented', '')

    const cuaSeg = segmentedControl(
      [
        { id: 'disabled', label: t('禁止'), disabled: !writable },
        { id: 'approval-required', label: t('需审批'), disabled: !writable },
        { id: 'enabled', label: t('允许'), disabled: !writable },
      ],
      cuaMode === 'partial' ? '' : cuaMode,
      {
        ariaLabel: t('桌面操控策略'),
        onchange: (val) => {
          if (!writable) return
          if (val === 'disabled' || val === 'approval-required' || val === 'enabled') {
            setCuaState(spec, val)
            redraw('[data-cua-segmented] [aria-pressed="true"]')
          }
        },
      },
    )
    cuaSeg.setAttribute('data-cua-segmented', '')

    const fineSummaryParts: string[] = []
    if (totalFineExtra > 0) fineSummaryParts.push(tf('额外禁用 {n} 项', { n: totalFineExtra }))
    if (fineCount.hasMessage) fineSummaryParts.push(t('已设拦截提示'))
    const fineSummaryText = fineSummaryParts.length > 0
      ? tf('精细工具例外与拦截提示（{detail}）', { detail: fineSummaryParts.join(' · ') })
      : t('精细工具例外与拦截提示')

    const denyMcpEntries = spec.tools?.denyMcp ?? []
    const fineToolsDetails = h('details', {
      class: 'schedule-advanced',
      ...(fineToolsOpen ? { open: '' } : {}),
      ontoggle: (ev: Event) => {
        fineToolsOpen = (ev.currentTarget as HTMLDetailsElement).open
      },
    },
    h('summary', { class: 'schedule-advanced-summary' }, fineSummaryText),
    h('div', { class: 'schedule-advanced-body' },
      ...FINE_TOOL_GROUPS.map(group => h('div', {},
        h('div', { class: 'section-title' }, group.title),
        h('div', { class: 'checks' }, group.tools.map((tool) => {
          const coveredBy = isToolCoveredByDomain(spec, tool.id)
          const allDenied = tool.id.every(name => Boolean(spec.tools?.deny?.includes(name)))
          const someDenied = tool.id.some(name => Boolean(spec.tools?.deny?.includes(name)))
          const partialDenied = coveredBy === null && someDenied && !allDenied
          const checked = coveredBy !== null || allDenied
          const toolKey = tool.id[0] ?? tool.label
          const input = h('input', {
            type: 'checkbox',
            checked,
            disabled: !writable || coveredBy !== null,
            'data-fine-tool': toolKey,
            onchange: (event: Event) => {
              const target = event.target as HTMLInputElement
              spec.tools ??= {}
              const deny = new Set<string>(spec.tools.deny ?? [])
              for (const name of tool.id) {
                if (target.checked) deny.add(name)
                else deny.delete(name)
              }
              spec.tools.deny = [...deny]
              cleanupToolsSpec(spec)
              redraw(`[data-fine-tool="${toolKey}"]`)
            },
          })
          input.indeterminate = partialDenied
          return h('label', { class: 'check' + (checked || partialDenied ? ' on' : '') + (coveredBy !== null ? ' disabled' : '') },
            input,
            h('div', {},
              h('div', { class: 'check-title title-line' },
                tf('禁用{space}{label}', { space: /^[A-Za-z]/.test(tool.label) ? ' ' : '', label: tool.label }),
                coveredBy !== null && badge(t('已由能力域禁用'), 'plain'),
                partialDenied && badge(t('部分禁用'), 'warn plain')),
              h('div', { class: 'check-desc' }, tool.desc)))
        })))),
      denyMcpEntries.length > 0 && h('div', { class: 'field' },
        h('div', { class: 'label' }, t('已禁用的 MCP 工具')),
        chips(
          denyMcpEntries.map(ref => (ref.tool ? `${ref.server} / ${ref.tool}` : `${ref.server} / *`)),
          (label) => {
            if (!spec.tools?.denyMcp) return
            spec.tools.denyMcp = spec.tools.denyMcp.filter(ref => {
              const key = ref.tool ? `${ref.server} / ${ref.tool}` : `${ref.server} / *`
              return key !== label
            })
            cleanupToolsSpec(spec)
            redraw()
          },
          writable,
        )),
      h('div', { class: 'field' },
        h('div', { class: 'label' }, t('其他禁用的工具')),
        chips((spec.tools?.deny ?? []).filter(name => !KNOWN_TOOLS.has(name)), (name) => {
          if (!spec.tools?.deny) return
          spec.tools.deny = spec.tools.deny.filter(item => item !== name)
          cleanupToolsSpec(spec)
          redraw()
        }, writable),
        addRow(t('输入工具名，例如 job_kill 或 mcp__srv__tool'), (name) => {
          spec.tools ??= {}
          spec.tools.deny = [...new Set([...(spec.tools.deny ?? []), name])]
          redraw()
        }, writable, value => (/^[A-Za-z0-9_-]{1,128}$/.test(value) ? undefined : t('工具名仅支持字母、数字、下划线和连字符')))),
      field(t('拦截提示'), h('input', {
        value: spec.tools?.message ?? '',
        disabled: !writable,
        placeholder: t('该工具已被管理员禁用。'),
        oninput: (event: Event) => {
          const target = event.target as HTMLInputElement
          spec.tools ??= {}
          if (target.value === '') delete spec.tools.message
          else spec.tools.message = target.value
          cleanupToolsSpec(spec)
          changed()
        },
      }), t('工具被拦截时返回给模型的提示，模型会据此向员工说明原因'))))

    const modeStatusBadge = detected.mode === 'custom'
      ? badge(t('自定义'), 'warn plain')
      : detected.mode === 'unrestricted'
        ? badge(t('不限制'), 'plain')
        : null

    return panel({
      title: h('span', { class: 'title-line' }, t('Agent 能力权限'), modeStatusBadge),
      description: t('先选择岗位权限模式，再按需微调单项能力；多场景包叠加时禁止优先'),
      actions: writable && detected.mode !== 'unrestricted'
        ? [button(t('重置为不限制'), {
            kind: 'small ghost',
            onclick: () => {
              applyPermissionMode(spec, 'unrestricted')
              redraw()
            },
          })]
        : [],
      body: [
        modeGrid,
        legacyCallout,
        pythonWarning,
        settingRow({
          title: h('span', { class: 'title-line' }, t('文件系统与文档'), fsState === 'partial' && badge(t('部分受限'), 'warn plain')),
          description: t('读写工作区文件、目录检索、补丁修改与文档转换'),
          control: fsSeg,
        }),
        settingRow({
          title: t('命令行与代码执行'),
          description: t('Shell 命令、交互式终端、后台任务与代码运行'),
          control: positiveCheckboxControl({
            allowed: termState.state === 'allowed',
            indeterminate: termState.state === 'partial',
            stateText: termState.state === 'allowed'
              ? t('允许')
              : termState.state === 'disabled'
                ? t('已禁用')
                : tf('部分禁用（{d}/{t}）', { d: termState.deniedGroups, t: termState.totalGroups }),
            stateTone: termState.state === 'allowed' ? 'plain' : 'warn plain',
            ariaLabel: t('允许命令行与代码执行'),
            disabled: !writable,
            capKey: 'terminal',
            onchange: (checked) => { setTerminalAllowed(spec, checked); redraw('[data-cap-check="terminal"] input[type="checkbox"]') },
          }),
        }),
        settingRow({
          title: t('联网抓取与搜索'),
          description: t('直接网页抓取与在线检索；禁用时云端隔离浏览器同步不生效'),
          control: positiveCheckboxControl({
            allowed: netState === 'allowed',
            indeterminate: netState === 'partial',
            stateText: netState === 'allowed' ? t('允许') : netState === 'disabled' ? t('已禁用') : t('部分禁用'),
            stateTone: netState === 'allowed' ? 'plain' : 'warn plain',
            ariaLabel: t('允许联网抓取与搜索'),
            disabled: !writable,
            capKey: 'network',
            onchange: (checked) => { setNetworkAllowed(spec, checked); redraw('[data-cap-check="network"] input[type="checkbox"]') },
          }),
        }),
        settingRow({
          title: h('span', { class: 'title-line' }, t('操控电脑屏幕'), cuaMode === 'partial' && badge(t('部分受限'), 'warn plain')),
          description: t('截屏与键鼠操控本机桌面；多场景包叠加时取更严格规则（禁止 > 需审批 > 允许）'),
          control: cuaSeg,
        }),
        settingRow({
          title: t('个人定时任务'),
          description: t('成员在客户端与云端工作区创建和管理个人定时任务'),
          control: positiveCheckboxControl({
            allowed: personalScheduleAllowed,
            stateText: personalScheduleAllowed ? t('允许') : t('已禁用'),
            stateTone: personalScheduleAllowed ? 'plain' : 'warn plain',
            ariaLabel: t('允许个人定时任务'),
            disabled: !writable,
            dataAttr: 'data-personal-schedule-check',
            capKey: 'schedule',
            onchange: (checked) => {
              setPersonalScheduleAllowed(spec, checked)
              redraw('[data-personal-schedule-check] input[type="checkbox"]')
            },
          }),
        }),
        settingRow({
          title: t('插件管理与执行宿主切换'),
          description: t('允许 Agent 自动安装/卸载插件或切换远程执行宿主'),
          control: positiveCheckboxControl({
            allowed: hostAdminState === 'allowed',
            indeterminate: hostAdminState === 'partial',
            stateText: hostAdminState === 'allowed' ? t('允许') : hostAdminState === 'disabled' ? t('已禁用') : t('部分禁用'),
            stateTone: hostAdminState === 'allowed' ? 'plain' : 'warn plain',
            ariaLabel: t('允许插件管理与执行宿主切换'),
            disabled: !writable,
            capKey: 'host-admin',
            onchange: (checked) => { setHostAdminAllowed(spec, checked); redraw('[data-cap-check="host-admin"] input[type="checkbox"]') },
          }),
        }),
        settingRow({
          title: t('多智能体与工作流'),
          description: t('派生子智能体、团队协作与多步工作流编排'),
          control: positiveCheckboxControl({
            allowed: agentState === 'allowed',
            indeterminate: agentState === 'partial',
            stateText: agentState === 'allowed' ? t('允许') : agentState === 'disabled' ? t('已禁用') : t('部分禁用'),
            stateTone: agentState === 'allowed' ? 'plain' : 'warn plain',
            ariaLabel: t('允许多智能体与工作流'),
            disabled: !writable,
            capKey: 'agent',
            onchange: (checked) => { setAgentAllowed(spec, checked); redraw('[data-cap-check="agent"] input[type="checkbox"]') },
          }),
        }),
        settingRow({
          title: t('外部 MCP 工具与资源'),
          description: t('读取外部 MCP 服务资源与动态挂载 MCP 工具'),
          noDivider: true,
          control: positiveCheckboxControl({
            allowed: mcpAllowed,
            stateText: mcpAllowed ? t('允许') : t('已禁用'),
            stateTone: mcpAllowed ? 'plain' : 'warn plain',
            ariaLabel: t('允许外部 MCP 工具与资源'),
            disabled: !writable,
            capKey: 'mcp',
            onchange: (checked) => { setMcpCapabilityAllowed(spec, checked); redraw('[data-cap-check="mcp"] input[type="checkbox"]') },
          }),
        }),
        fineToolsDetails,
      ],
    })
  }

  const buildSecurityTierPanel = (): HTMLElement => {
    const tenantDefault = securityContext?.tenantDefaultTier ?? 'standard'
    const activeTierValue = spec.securityProfile ?? ''
    const effectiveTier: ProtocolSecurityProfileTier = spec.securityProfile ?? tenantDefault
    const presetSummary = summarizeSecurityTierPreset(securityContext?.profilePresets?.[effectiveTier], t)

    const tierSeg = segmentedControl(
      [
        { id: '', label: tf('沿用默认（{tier}）', { tier: tierDisplayLabel(tenantDefault) }), disabled: !writable },
        { id: 'relaxed', label: t('宽松'), disabled: !writable },
        { id: 'standard', label: t('标准'), disabled: !writable },
        { id: 'strict', label: t('严格'), disabled: !writable },
      ],
      activeTierValue,
      {
        ariaLabel: t('客户端安全防护级别'),
        onchange: (val) => {
          if (!writable) return
          if (val === '') delete spec.securityProfile
          else if (isSecurityProfileTier(val)) spec.securityProfile = val
          redraw('[data-sec-tier-segmented] [aria-pressed="true"]')
        },
      },
    )
    tierSeg.setAttribute('data-sec-tier-segmented', '')

    return panel({
      title: t('客户端安全防护级别'),
      description: t('控制文件访问边界、高危命令拦截与客户端防泄漏规则，独立于上方工具开关；多场景包叠加时取最严档位'),
      actions: [h('a', { class: 'btn small ghost', href: '#/security/client' }, t('前往安全防护 ↗'))],
      body: [
        settingRow({
          title: t('安全防护档位'),
          description: presetSummary || tf('当前生效档位：{tier}', { tier: tierDisplayLabel(effectiveTier) }),
          noDivider: true,
          control: tierSeg,
        }),
      ],
    })
  }

  const buildCloudAndImSection = (): HTMLElement => {
    const cleanupWorkspace = (): void => {
      if (spec.workspace !== undefined && Object.keys(spec.workspace).length === 0) {
        delete spec.workspace
      }
    }
    const cleanupIm = (): void => {
      if (spec.im !== undefined && Object.keys(spec.im).length === 0) {
        delete spec.im
      }
    }
    const ws = spec.workspace
    const im = spec.im
    const cloudDisabled = ws?.cloudExecutionEnabled === false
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

    const accessSeg = segmentedControl(
      [
        { id: 'allowed', label: t('沿用默认'), disabled: !writable },
        { id: 'web_only', label: t('仅限 Web'), disabled: !writable },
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
          redraw('[data-ws-access-mode] [aria-pressed="true"]')
        },
      },
    )
    accessSeg.setAttribute('data-ws-access-mode', '')

    const defaultKindSeg = segmentedControl(
      [
        { id: 'unset', label: t('沿用默认'), disabled: !writable },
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
          redraw('[data-ws-default-kind] [aria-pressed="true"]')
        },
      },
    )
    defaultKindSeg.setAttribute('data-ws-default-kind', '')

    const autoEscalateSeg = segmentedControl(
      [
        { id: 'unset', label: t('沿用默认'), disabled: !writable },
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
          redraw('[data-ws-auto-escalate] [aria-pressed="true"]')
        },
      },
    )
    autoEscalateSeg.setAttribute('data-ws-auto-escalate', '')

    const browserPoolSeg = segmentedControl(
      [
        { id: 'unset', label: t('沿用默认'), disabled: !writable },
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
          redraw('[data-ws-browser-pool] [aria-pressed="true"]')
        },
      },
    )
    browserPoolSeg.setAttribute('data-ws-browser-pool', '')

    const dmSeg = segmentedControl(
      [
        { id: 'unset', label: t('沿用默认'), disabled: !writable },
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
          redraw('[data-im-personal-dm] [aria-pressed="true"]')
        },
      },
    )
    dmSeg.setAttribute('data-im-personal-dm', '')

    const weixinSeg = segmentedControl(
      [
        { id: 'unset', label: t('沿用默认'), disabled: !writable },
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
          redraw('[data-im-personal-weixin] [aria-pressed="true"]')
        },
      },
    )
    weixinSeg.setAttribute('data-im-personal-weixin', '')

    const replySeg = segmentedControl(
      [
        { id: 'unset', label: t('沿用默认'), disabled: !writable },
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
          redraw('[data-im-reply-body] [aria-pressed="true"]')
        },
      },
    )
    replySeg.setAttribute('data-im-reply-body', '')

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
        ? field(t('虚拟桌面闲置自动切回时长（分钟）'), h('div', {}, demoteInput, demoteError), t('范围 5–1440 分钟；多场景包合并取最小值'))
        : null))

    const unconfiguredModules: string[] = []
    if (features?.orchestrator === false) unconfiguredModules.push(t('云端工作区编排服务'))
    else if (features?.virtualDesktop === false) unconfiguredModules.push(t('云端虚拟桌面镜像'))
    if (features?.browserPool === false) unconfiguredModules.push(t('云端隔离浏览器服务'))
    if (features?.imGateway === false) unconfiguredModules.push(t('IM 长连接网关服务'))

    const showVdRow = !cloudDisabled && vdAllowed && (features?.virtualDesktop !== false || ws?.autoEscalateMode !== undefined)
    const showBrowserRow = !cloudDisabled && (features?.browserPool !== false || ws?.browserPoolMode !== undefined)

    const innerBody = [
      unconfiguredModules.length > 0
        ? callout('info', tf('服务端尚未启用以下扩展模块：{list}。当前保存的策略将在对应模块启用后自动生效。', { list: unconfiguredModules.join(t('、')) }))
        : null,
      settingRow({
        title: t('云端工作区访问'),
        description: t('禁止云端执行将同时关闭云端工作区访问、桌面转交云端执行及 IM 个人云端派单'),
        control: accessSeg,
      }),
      showVdRow && settingRow({
        title: t('自动升级至云端虚拟桌面'),
        description: t('任务需要图形界面时自动从 Web 工作区升档；多场景包合并时禁止优先'),
        control: autoEscalateSeg,
      }),
      showBrowserRow && settingRow({
        title: t('云端隔离浏览器'),
        description: t('为 Web 工作区与后台执行节点提供无状态的隔离浏览器'),
        control: browserPoolSeg,
      }),
      !cloudDisabled && wsAdvancedDetails,
      cloudDisabled
        ? callout('warn', t('已禁止云端执行；个人 IM 私聊调度与个人微信扫码接入须先允许云端工作区方可生效。'))
        : [
            settingRow({
              title: t('个人 IM 私聊调度'),
              description: t('允许成员通过企业机器人私聊发起云端任务并接收审批通知'),
              control: dmSeg,
            }),
            settingRow({
              title: t('个人微信扫码接入'),
              description: t('允许成员在工作台扫码绑定个人微信；多场景包合并时禁止优先'),
              control: weixinSeg,
            }),
          ],
      settingRow({
        title: t('IM 回传内容模式'),
        description: t('控制任务结果回传 IM 时是否附带脱敏正文摘要；合并时「仅状态与链接」优先'),
        noDivider: true,
        control: replySeg,
      }),
    ]

    const allModulesDisabled = features?.orchestrator === false
      && features?.browserPool === false
      && features?.imGateway === false
    const hasOverride = Boolean(spec.workspace || spec.im)
    if (allModulesDisabled && !hasOverride) {
      return h('details', {
        class: 'schedule-advanced',
        ...(cloudImOpen ? { open: '' } : {}),
        ontoggle: (ev: Event) => {
          cloudImOpen = (ev.currentTarget as HTMLDetailsElement).open
        },
      },
      h('summary', { class: 'schedule-advanced-summary' }, t('云端工作区与 IM 调度（服务端未启用对应模块 · 默认沿用组织设置）')),
      h('div', { class: 'schedule-advanced-body' }, ...innerBody))
    }

    return panel({
      title: t('云端工作区与 IM 调度'),
      description: t('控制云端执行渠道、隔离浏览器与 IM 私聊派单权限；未覆盖项沿用组织默认设置'),
      body: innerBody,
    })
  }

  const content = (): HTMLElement[] => [
    buildAgentPermissionsPanel(),
    buildSecurityTierPanel(),
    buildCloudAndImSection(),
  ]

  host.append(...content())
  return host
}
