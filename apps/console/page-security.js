import { t, tf } from './i18n.js'
import { api } from './api.js'
import {
  badge, busy, button, callout, confirmAction, empty, field, h, openDialog, pageHead, panel, select, settingRow, switchControl, table, toast,
} from './ui.js'

const DLP_MODE_OPTIONS = [
  { id: 'audit', label: () => t('仅记录（观察）') },
  { id: 'redact', label: () => t('自动脱敏') },
  { id: 'block', label: () => t('直接拦截') },
]

function dlpActionLabel(action) {
  if (action === 'block') return t('直接拦截')
  if (action === 'redact') return t('自动脱敏')
  return t('仅记录')
}

const PROFILE_TIER_OPTIONS = [
  { id: 'relaxed', label: () => t('宽松') },
  { id: 'standard', label: () => t('标准') },
  { id: 'strict', label: () => t('严格') },
]

function profileTierLabel(profile) {
  const matched = PROFILE_TIER_OPTIONS.find(opt => opt.id === profile)
  return matched ? matched.label() : String(profile ?? '')
}

const COMMAND_CATEGORIES = [
  { id: 'destructive-fs', label: () => t('破坏性文件或磁盘删除'), ref: 'FS' },
  { id: 'remote-pipe-exec', label: () => t('远程下载直接管道执行'), ref: 'T1059' },
  { id: 'credential-path-access', label: () => t('命令触及受保护凭据路径'), ref: 'T1552' },
  { id: 'script-proxy-encoded', label: () => t('编码混淆或代理脚本执行'), ref: 'T1059 / T1218' },
  { id: 'persistence-schedule', label: () => t('计划任务或启动持久化修改'), ref: 'T1053' },
  { id: 'privilege-system-config', label: () => t('提权或系统服务配置修改'), ref: 'T1112 / T1548' },
]

function segmentedGroup(options, current, disabled, onChange, ariaLabel) {
  return h('div', { class: 'segmented', role: 'group', 'aria-label': ariaLabel },
    options.map(opt => h('button', {
      type: 'button',
      class: current === opt.id ? 'active' : null,
      'aria-pressed': current === opt.id ? 'true' : 'false',
      disabled,
      onclick: () => { if (!disabled && current !== opt.id) onChange(opt.id) },
    }, opt.label())),
  )
}

function splitCsvLines(raw) {
  return String(raw ?? '')
    .split(/[\r\n,]+/)
    .map(item => item.trim())
    .filter(Boolean)
}

export async function render(ctx) {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const canEdit = ctx.canManageSecurity()
  const canViewStats = ctx.canManageSecurity() || ctx.canViewAudit()

  const [policyResp, statsResp, users, departments] = await Promise.all([
    api('GET', '/admin/api/security/policy', undefined, reqOpts),
    canViewStats ? api('GET', '/admin/api/security/dlp-stats?days=7', undefined, reqOpts).catch(() => null) : Promise.resolve(null),
    api('GET', '/admin/api/users', undefined, reqOpts).catch(() => []),
    api('GET', '/admin/api/departments', undefined, reqOpts).catch(() => []),
  ])
  if (ctx.signal?.aborted) return

  let savedPolicy = structuredClone(policyResp.policy)
  let policy = structuredClone(savedPolicy)
  const builtinRules = policyResp.builtinRules ?? []
  const profilePresets = policyResp.profilePresets ?? {}
  const gatewayKind = policyResp.gatewayKind ?? 'direct'
  const emergencyBypass = policyResp.emergencyBypass === true
  let stats = statsResp
  let dirty = false
  let selectedInspectUserId = users[0]?.id ?? ''
  let inspectData = null
  let inspectLoading = false
  let inspectSeq = 0

  const saveBarHost = h('div')
  const statsHost = h('div')
  const gatewayHost = h('div')
  const clientHost = h('div')
  const inspectHost = h('div')

  const markDirty = () => {
    dirty = true
    ctx.setDirty(true)
    drawSaveBar()
  }

  const persistPolicy = async (triggerBtn) => busy(triggerBtn, async () => {
    const saved = await api('PUT', '/admin/api/security/policy', policy)
    savedPolicy = structuredClone(saved.policy)
    policy = structuredClone(savedPolicy)
    dirty = false
    ctx.setDirty(false)
    toast(t('安全策略已保存并生效'))
    drawAll()
  })

  const drawSaveBar = () => {
    if (!canEdit || !dirty) {
      saveBarHost.replaceChildren()
      return
    }
    const saveBtn = button(t('保存安全策略'), { kind: 'primary', onclick: () => void persistPolicy(saveBtn) })
    const resetBtn = button(t('放弃修改'), { onclick: () => { policy = structuredClone(savedPolicy); dirty = false; ctx.setDirty(false); drawAll() } })
    saveBarHost.replaceChildren(callout('warn', h('div', { class: 'title-line' },
      h('span', {}, t('当前有未保存的安全策略更改')),
      resetBtn,
      saveBtn,
    )))
  }

  const drawStats = () => {
    if (!canViewStats) {
      statsHost.replaceChildren()
      return
    }
    const rules = stats?.rules ?? []
    const body = stats === null
      ? callout('info', t('暂无近 7 天网关防泄漏命中统计数据'))
      : rules.length === 0
        ? empty({ iconName: 'shield', title: t('近 7 天无敏感信息命中'), text: t('开启网关防泄漏观察模式后，命中规则统计将显示在此处，便于灰度调优后切换至脱敏或阻断模式') })
        : [
            h('p', { class: 'help' }, tf('近 7 天累计命中 {n} 次，覆盖 {r} 条规则（脱敏聚合视图，不含个人对话原文）', { n: stats.totalHits ?? 0, r: rules.length })),
            table([
              { label: t('规则 ID'), cell: r => h('span', { class: 'mono' }, r.ruleId) },
              { label: t('命中次数'), className: 'right', cell: r => h('span', { class: 'num' }, String(r.hitCount)) },
              { label: t('受影响成员'), className: 'right', cell: r => h('span', { class: 'num' }, String(r.affectedUserCount)) },
              { label: t('处置分布'), cell: r => h('div', { class: 'title-line' },
                r.byAction?.detected > 0 && badge(tf('审计 {n}', { n: r.byAction.detected }), 'plain'),
                r.byAction?.redacted > 0 && badge(tf('脱敏 {n}', { n: r.byAction.redacted }), 'warn plain'),
                r.byAction?.blocked > 0 && badge(tf('阻断 {n}', { n: r.byAction.blocked }), 'bad plain'),
              ) },
              { label: '', className: 'right', cell: r => canEdit && button(t('添加忽略模式'), {
                kind: 'small',
                onclick: () => openIgnorePatternDialog(r.ruleId),
              }) },
            ], rules),
          ]
    statsHost.replaceChildren(panel({
      title: t('近 7 天网关防泄漏命中统计'),
      description: t('用于从观察期平滑过渡到自动脱敏与阻断模式'),
      actions: [
        button(t('刷新统计'), { kind: 'small', iconName: 'refresh', onclick: async (ev) => busy(ev.currentTarget, async () => {
          stats = await api('GET', '/admin/api/security/dlp-stats?days=7')
          drawStats()
        }) }),
      ],
      body,
    }))
  }

  const openIgnorePatternDialog = (ruleId) => {
    const patternInput = h('input', { placeholder: t('例如：^AKIA_INTERNAL_TEST_') })
    const errNode = h('div', { class: 'error', role: 'alert' })
    openDialog({
      title: tf('为规则 {id} 添加忽略模式', { id: ruleId }),
      compact: true,
      build: (close) => ({
        body: [
          field(t('忽略正则模式'), patternInput, t('匹配该正则的敏感值将被跳过，降低内部测试或文档示例误报'), errNode),
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('加入待保存策略'), {
            kind: 'primary',
            onclick: () => {
              const pat = patternInput.value.trim()
              if (pat === '') { errNode.textContent = t('请输入忽略模式'); return }
              policy.gatewayDlp.ruleOverrides ??= {}
              const cur = policy.gatewayDlp.ruleOverrides[ruleId] ?? {}
              const nextList = [...new Set([...(cur.ignorePatterns ?? []), pat])]
              policy.gatewayDlp.ruleOverrides[ruleId] = { ...cur, ignorePatterns: nextList }
              markDirty()
              drawGateway()
              close()
            },
          }),
        ],
      }),
    })
  }

  const openAddCustomRuleDialog = () => {
    const idInput = h('input', { placeholder: 'corp-secret-token' })
    const nameInput = h('input', { placeholder: t('公司内部业务令牌') })
    const patternInput = h('input', { placeholder: 'CORP-TOK-[0-9A-Z]{16}' })
    const actionSelect = select([
      ['audit', t('仅记录（新建推荐）')],
      ['redact', t('自动脱敏')],
      ['block', t('直接拦截')],
    ], 'audit', () => {}, t('处置方式'))
    const errNode = h('div', { class: 'error', role: 'alert' })
    openDialog({
      title: t('新增企业自定义 DLP 规则'),
      build: (close) => ({
        body: [
          field(t('规则 ID'), idInput, t('仅允许字母、数字和 . _ -')),
          field(t('规则可读名称'), nameInput, t('拦截提示与审计中展示的名称')),
          field(t('匹配正则表达式'), patternInput, t('保存时服务端将执行 ReDoS 与常规样本误报冒烟检查')),
          field(t('处置方式'), actionSelect, t('新建自定义规则默认先以“仅记录”模式灰度观察')),
          errNode,
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('添加规则'), {
            kind: 'primary',
            onclick: () => {
              const id = idInput.value.trim()
              const name = nameInput.value.trim()
              const pattern = patternInput.value.trim()
              if (!/^[A-Za-z0-9._-]{1,64}$/.test(id) || pattern === '') {
                errNode.textContent = t('请填写合法的规则 ID 和正则表达式')
                return
              }
              policy.gatewayDlp.customRules ??= []
              policy.gatewayDlp.customRules.push({
                id,
                name: name || id,
                enabled: true,
                action: actionSelect.value,
                pattern,
              })
              markDirty()
              drawGateway()
              close()
            },
          }),
        ],
      }),
    })
  }

  const openAddOverrideDialog = () => {
    let targetType = 'department'
    const deptOptions = departments.map(d => [d.id, d.name])
    const userOptions = users.map(u => [u.id, `${u.name} (${u.email ?? u.id})`])
    const targetWrap = h('div')
    let targetId = deptOptions[0]?.[0] ?? ''
    const renderTargetSelect = () => {
      const opts = targetType === 'department' ? deptOptions : userOptions
      targetId = opts[0]?.[0] ?? ''
      targetWrap.replaceChildren(
        opts.length === 0
          ? callout('info', t('暂无可选目标'))
          : select(opts, targetId, (v) => { targetId = v }, t('目标对象')),
      )
    }
    renderTargetSelect()
    let ovAction = 'audit'
    let ovEnabled = true
    const typeSelect = select([
      ['department', t('按部门覆盖')],
      ['user', t('按成员覆盖')],
    ], targetType, (v) => { targetType = v; renderTargetSelect() }, t('覆盖维度'))
    const actionSelect = select([
      ['audit', t('仅记录')],
      ['redact', t('自动脱敏')],
      ['block', t('直接拦截')],
    ], ovAction, (v) => { ovAction = v }, t('云端处置方式'))
    openDialog({
      title: t('添加部门或成员分级覆盖'),
      build: (close) => ({
        body: [
          field(t('覆盖维度'), typeSelect),
          field(t('目标对象'), targetWrap),
          settingRow({
            title: t('启用云端防泄漏'),
            control: switchControl({ checked: ovEnabled, label: t('启用云端防泄漏'), onchange: (next, _e, set) => { ovEnabled = next; set(next) } }),
          }),
          field(t('云端处置方式'), actionSelect),
        ],
        actions: [
          button(t('取消'), { onclick: () => close() }),
          button(t('添加覆盖'), {
            kind: 'primary',
            onclick: () => {
              if (!targetId) return
              policy.overrides ??= []
              policy.overrides = policy.overrides.filter(item => !(item.targetType === targetType && item.targetId === targetId))
              policy.overrides.push({
                id: `${targetType}:${targetId}`,
                targetType,
                targetId,
                gatewayDlpEnabled: ovEnabled,
                gatewayDlpAction: ovAction,
              })
              markDirty()
              drawGateway()
              close()
            },
          }),
        ],
      }),
    })
  }

  const drawGateway = () => {
    const gw = policy.gatewayDlp
    const sampleInput = h('textarea', {
      rows: 3,
      placeholder: t('粘贴测试文本（如模拟密钥或连接串）以预览命中规则与脱敏结果，不会写入审计日志'),
    })
    const simResultHost = h('div')
    const runSimBtn = button(t('模拟扫描测试'), {
      kind: 'small',
      onclick: async () => busy(runSimBtn, async () => {
        const res = await api('POST', '/admin/api/security/dlp-test', { sample: sampleInput.value, config: gw })
        if ((res.matches ?? []).length === 0) {
          simResultHost.replaceChildren(callout('ok', t('未命中任何敏感信息规则')))
          return
        }
        simResultHost.replaceChildren(
          callout('warn', tf('命中 {n} 处敏感信息（最高动作：{action}）', { n: res.matches.length, action: res.highestAction ?? 'audit' })),
          table([
            { label: t('规则'), cell: m => `${m.ruleName} (${m.ruleId})` },
            { label: t('准确度'), cell: m => badge(m.confidence === 'high' ? t('高') : t('一般'), m.confidence === 'high' ? 'accent plain' : 'plain') },
            { label: t('动作'), cell: m => badge(m.action, m.action === 'block' ? 'bad plain' : m.action === 'redact' ? 'warn plain' : 'plain') },
            { label: t('脱敏占位符'), cell: m => h('span', { class: 'mono' }, m.placeholder) },
          ], res.matches),
          field(t('脱敏后文本预览'), h('textarea', { rows: 2, readonly: true, value: res.redactedText ?? '' })),
        )
      }),
    })

    const rotateBtn = canEdit && button(t('轮换脱敏指纹密钥'), {
      kind: 'small',
      iconName: 'key',
      onclick: async () => {
        const ok = await confirmAction({
          title: t('轮换租户脱敏指纹密钥？'),
          text: t('轮换后将生成全新的租户级加盐 HMAC 密钥，新请求的脱敏占位符指纹会发生变化，但不影响服务运行或全局 DSMATRIX_SERVER_SECRET。'),
          confirmLabel: t('确认轮换'),
          danger: true,
        })
        if (!ok) return
        await busy(rotateBtn, async () => {
          const res = await api('POST', '/admin/api/security/rotate-hmac-key', {})
          policy.hmacKeyRotatedAt = res.rotatedAt
          toast(t('脱敏指纹密钥已轮换'))
          drawGateway()
        })
      },
    })

    const overrides = policy.overrides ?? []
    const deptName = new Map(departments.map(d => [d.id, d.name]))
    const userName = new Map(users.map(u => [u.id, u.name]))

    gatewayHost.replaceChildren(panel({
      title: t('云端防泄漏（网关检测）'),
      description: t('经由公司网关的模型请求和远程 MCP 调用，将实时检测敏感信息并按规则记录、脱敏或拦截'),
      actions: [rotateBtn].filter(Boolean),
      body: [
        gatewayKind !== 'direct' && callout('warn', t('当前服务端未运行在 DSMATRIX_GATEWAY=direct 内置直连网关模式，云端防泄漏仅在直连网关转发路径生效。')),
        emergencyBypass && callout('bad', t('当前已启用应急旁路开关（DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS=1），云端防泄漏临时切换为仅记录不拦截。')),
        settingRow({
          title: t('启用云端防泄漏'),
          description: t('开启后所有经由公司网关的模型请求与远程 MCP 调用都将接受实时敏感信息检测'),
          control: switchControl({
            checked: gw.enabled === true,
            label: t('启用云端防泄漏'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { gw.enabled = next; set(next); markDirty(); drawGateway() },
          }),
        }),
        settingRow({
          title: t('默认处置方式'),
          description: t('建议先以「仅记录」观察 7 天命中统计，确认无业务误报后再切换至「自动脱敏」或「直接拦截」'),
          control: segmentedGroup(DLP_MODE_OPTIONS, gw.action ?? 'audit', !canEdit, (next) => {
            gw.action = next
            markDirty()
            drawGateway()
          }, t('默认处置方式')),
        }),
        settingRow({
          title: t('阻断历史对话中的既有敏感内容'),
          description: t('默认关闭：阻断模式下仅阻断本轮新增输入，历史上下文中的既有敏感片段自动就地脱敏放行，避免整段会话卡死'),
          control: switchControl({
            checked: gw.blockHistoricalMessages === true,
            label: t('阻断历史对话中的既有敏感内容'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { gw.blockHistoricalMessages = next; set(next); markDirty() },
          }),
        }),
        settingRow({
          title: t('排除公开文档示例与测试占位凭据'),
          description: t('自动跳过 AKIAIOSFODNN7EXAMPLE、jwt.io 示例与 sk-test-* 等公开示例值，降低开发文档误报'),
          control: switchControl({
            checked: gw.excludePublicExamples !== false,
            label: t('排除公开文档示例与测试占位凭据'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { gw.excludePublicExamples = next; set(next); markDirty() },
          }),
        }),
        h('div', { class: 'section-title' }, t('内置凭据检测规则')),
        table([
          { label: t('规则名称'), cell: r => h('div', {}, h('div', { class: 'cell-title' }, r.name), h('div', { class: 'cell-sub mono' }, r.id)) },
          { label: t('准确度'), cell: r => badge(r.confidence === 'high' ? t('高') : t('一般'), r.confidence === 'high' ? 'accent plain' : 'plain') },
          { label: t('启用'), cell: r => {
            const ov = gw.ruleOverrides?.[r.id]
            const on = ov?.enabled !== false
            return switchControl({
              checked: on,
              label: r.name,
              disabled: !canEdit,
              onchange: (next, _e, set) => {
                gw.ruleOverrides ??= {}
                gw.ruleOverrides[r.id] = { ...(gw.ruleOverrides[r.id] ?? {}), enabled: next }
                set(next)
                markDirty()
              },
            })
          } },
          { label: t('动作覆盖'), cell: r => {
            const ov = gw.ruleOverrides?.[r.id]
            const current = ov?.action ?? (r.confidence === 'low' ? 'audit' : gw.action ?? 'audit')
            const opts = r.allowedActions.map(a => [a, dlpActionLabel(a)])
            return canEdit
              ? select(opts, current, (v) => {
                  gw.ruleOverrides ??= {}
                  gw.ruleOverrides[r.id] = { ...(gw.ruleOverrides[r.id] ?? {}), action: v }
                  markDirty()
                }, r.name)
              : badge(dlpActionLabel(current), 'plain')
          } },
        ], builtinRules),
        h('div', { class: 'section-title title-line' },
          h('span', {}, t('企业自定义 DLP 规则')),
          canEdit && button(t('新增自定义规则'), { kind: 'small', iconName: 'plus', onclick: openAddCustomRuleDialog }),
        ),
        (gw.customRules ?? []).length === 0
          ? h('p', { class: 'help' }, t('暂未配置企业自定义正则规则。'))
          : table([
              { label: t('名称'), cell: r => `${r.name} (${r.id})` },
              { label: t('正则表达式'), cell: r => h('span', { class: 'mono' }, r.pattern) },
              { label: t('动作'), cell: r => badge(r.action, r.action === 'block' ? 'bad plain' : 'plain') },
              { label: '', className: 'right', cell: r => canEdit && button(t('移除'), {
                kind: 'small',
                onclick: () => {
                  gw.customRules = (gw.customRules ?? []).filter(item => item.id !== r.id)
                  markDirty()
                  drawGateway()
                },
              }) },
            ], gw.customRules ?? []),
        h('div', { class: 'section-title title-line' },
          h('span', {}, t('部门 / 成员分级覆盖')),
          canEdit && button(t('添加分级覆盖'), { kind: 'small', iconName: 'plus', onclick: openAddOverrideDialog }),
        ),
        overrides.length === 0
          ? h('p', { class: 'help' }, t('未配置分级覆盖，全员沿用租户默认网关策略。'))
          : table([
              { label: t('维度'), cell: ov => badge(ov.targetType === 'department' ? t('部门') : t('成员'), 'plain') },
              { label: t('目标'), cell: ov => ov.targetType === 'department' ? (deptName.get(ov.targetId) ?? ov.targetId) : (userName.get(ov.targetId) ?? ov.targetId) },
              { label: t('网关 DLP'), cell: ov => badge(ov.gatewayDlpEnabled === false ? t('关闭') : (ov.gatewayDlpAction ?? 'audit'), 'accent plain') },
              { label: '', className: 'right', cell: ov => canEdit && button(t('移除'), {
                kind: 'small',
                onclick: () => {
                  policy.overrides = (policy.overrides ?? []).filter(item => item.id !== ov.id)
                  markDirty()
                  drawGateway()
                },
              }) },
            ], overrides),
        h('div', { class: 'section-title' }, t('实时样本模拟测试器')),
        field(t('测试样本'), sampleInput),
        h('div', { class: 'actions' }, runSimBtn),
        simResultHost,
      ],
    }))
  }

  const applyProfilePresetToClientGuardrails = (cg, tier) => {
    cg.profile = tier
    const preset = profilePresets[tier]
    if (!preset) return
    if (preset.disallowDangerFullAccess !== undefined) cg.disallowDangerFullAccess = preset.disallowDangerFullAccess
    if (preset.disablePtcNodeApi !== undefined) cg.disablePtcNodeApi = preset.disablePtcNodeApi
    if (preset.files) {
      cg.files ??= {}
      if (preset.files.protectSensitiveRead !== undefined) cg.files.protectSensitiveRead = preset.files.protectSensitiveRead
      if (preset.files.protectEnvFiles !== undefined) cg.files.protectEnvFiles = preset.files.protectEnvFiles
    }
    if (preset.commands) {
      cg.commands ??= { enabled: true, categories: {}, optionalHardening: {} }
      if (preset.commands.enabled !== undefined) cg.commands.enabled = preset.commands.enabled
      if (preset.commands.categories) {
        cg.commands.categories = structuredClone(preset.commands.categories)
      }
      if (preset.commands.optionalHardening) {
        cg.commands.optionalHardening = {
          ...(cg.commands.optionalHardening ?? {}),
          ...structuredClone(preset.commands.optionalHardening),
        }
      }
    }
    if (preset.network?.egress) {
      cg.network ??= { egress: {} }
      cg.network.egress ??= {}
      if (preset.network.egress.allowIntranetHttp !== undefined) cg.network.egress.allowIntranetHttp = preset.network.egress.allowIntranetHttp
      if (preset.network.egress.remoteHttpEffect !== undefined) cg.network.egress.remoteHttpEffect = preset.network.egress.remoteHttpEffect
      if (preset.network.egress.onNonInteractive !== undefined) cg.network.egress.onNonInteractive = preset.network.egress.onNonInteractive
    }
    if (preset.dlp) {
      cg.dlp ??= { enabled: true, action: 'redact', excludePublicExamples: true, ignorePatterns: [] }
      if (preset.dlp.enabled !== undefined) cg.dlp.enabled = preset.dlp.enabled
      if (preset.dlp.action !== undefined) cg.dlp.action = preset.dlp.action
      if (preset.dlp.excludePublicExamples !== undefined) cg.dlp.excludePublicExamples = preset.dlp.excludePublicExamples
    }
  }

  const drawClient = () => {
    const cg = policy.clientGuardrails
    cg.files ??= {}
    cg.commands ??= { enabled: true, categories: {}, optionalHardening: {} }
    cg.commands.categories ??= {}
    cg.commands.optionalHardening ??= {}
    cg.network ??= { egress: {} }
    cg.network.egress ??= {}
    cg.dlp ??= { enabled: true, action: 'redact' }

    const allowDomainsInput = h('input', {
      value: (cg.network.egress.allowDomains ?? []).join(', '),
      disabled: !canEdit,
      placeholder: t('留空不限制；如 *.corp.example, docs.python.org'),
      oninput: (ev) => { cg.network.egress.allowDomains = splitCsvLines(ev.target.value); markDirty() },
    })
    const denyDomainsInput = h('input', {
      value: (cg.network.egress.denyDomains ?? []).join(', '),
      disabled: !canEdit,
      placeholder: t('显式拒绝域名，如 *.pastebin.com'),
      oninput: (ev) => { cg.network.egress.denyDomains = splitCsvLines(ev.target.value); markDirty() },
    })

    clientHost.replaceChildren(panel({
      title: t('客户端默认安全规则'),
      description: t('下发至员工桌面端自动生效，在读取敏感文件、执行高危命令或访问外部网页时自动拦截或提醒'),
      body: [
        settingRow({
          title: t('锁定客户端安全设置'),
          description: t('开启后员工桌面端安全设置改为只读；关闭时员工可在公司规则基础上进一步加严'),
          control: switchControl({
            checked: cg.locked === true,
            label: t('锁定客户端安全设置'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { cg.locked = next; set(next); markDirty() },
          }),
        }),
        settingRow({
          title: t('默认防护级别'),
          description: t('场景包未单独覆盖时使用的默认级别；切换后会同步重置下方对应默认规则（保留锁定状态与自定义域名清单）'),
          control: segmentedGroup(PROFILE_TIER_OPTIONS, cg.profile ?? 'standard', !canEdit, (next) => {
            applyProfilePresetToClientGuardrails(cg, next)
            markDirty()
            drawClient()
          }, t('默认防护级别')),
        }),
        settingRow({
          title: t('保护敏感文件与凭据目录'),
          description: t('保护 ~/.ssh、~/.gnupg、云账号凭据与包管理器密钥目录，防止读取或通过搜索工具泄漏'),
          control: switchControl({
            checked: cg.files.protectSensitiveRead !== false,
            label: t('保护敏感文件与凭据目录'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { cg.files.protectSensitiveRead = next; set(next); markDirty() },
          }),
        }),
        settingRow({
          title: t('工作区 .env 环境凭据读取确认'),
          description: t('读取 .env / .env.local 时提示确认，自动放行 .env.example / .env.sample 等示例模板'),
          control: switchControl({
            checked: cg.files.protectEnvFiles !== false,
            label: t('工作区 .env 环境凭据读取确认'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { cg.files.protectEnvFiles = next; set(next); markDirty() },
          }),
        }),
        settingRow({
          title: t('允许员工自行添加非托管 MCP 服务'),
          description: t('关闭后客户端自动清空并禁止添加企业 MCP 库之外的自定义 MCP 服务器'),
          control: switchControl({
            checked: policy.mcpAllowUserDefined !== false,
            label: t('允许员工自行添加非托管 MCP 服务'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { policy.mcpAllowUserDefined = next; set(next); markDirty() },
          }),
        }),
        settingRow({
          title: t('禁止跳过安全确认'),
          description: t('开启后桌面端无法切换至无审批的完全访问模式，强制保留工作区范围限制与执行前确认'),
          control: switchControl({
            checked: cg.disallowDangerFullAccess === true,
            label: t('禁止跳过安全确认'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { cg.disallowDangerFullAccess = next; set(next); markDirty() },
          }),
        }),
        settingRow({
          title: t('禁止脚本直接读写系统'),
          description: t('开启后限制代码执行工具直接访问本机文件系统与网络，强制通过受控工具调用'),
          control: switchControl({
            checked: cg.disablePtcNodeApi !== false,
            label: t('禁止脚本直接读写系统'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { cg.disablePtcNodeApi = next; set(next); markDirty() },
          }),
        }),
        h('div', { class: 'section-title' }, t('危险命令分类防护')),
        table([
          { label: t('风险类别'), cell: c => h('div', {}, h('div', { class: 'cell-title' }, c.label()), h('div', { class: 'cell-sub mono' }, `${c.id} · ${c.ref}`)) },
          { label: t('处置策略'), cell: c => {
            const cur = cg.commands.categories[c.id]?.effect ?? 'prompt'
            const opts = [
              ['allow', t('允许')],
              ['prompt', t('询问确认')],
              ['deny', t('直接拦截')],
            ]
            return canEdit
              ? select(opts, cur, (v) => {
                  cg.commands.categories[c.id] = { ...(cg.commands.categories[c.id] ?? {}), effect: v }
                  markDirty()
                }, c.label())
              : badge(cur, cur === 'deny' ? 'bad plain' : cur === 'prompt' ? 'warn plain' : 'plain')
          } },
        ], COMMAND_CATEGORIES),
        h('details', {},
          h('summary', { class: 'section-title' }, t('可选强化项（WSL / osascript）')),
          settingRow({
            title: t('拦截或确认 WSL 跨环境执行（wsl）'),
            control: switchControl({
              checked: cg.commands.optionalHardening.wsl === true,
              label: t('WSL 可选强化'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { cg.commands.optionalHardening.wsl = next; set(next); markDirty() },
            }),
          }),
          settingRow({
            title: t('拦截或确认 macOS AppleScript 执行（osascript）'),
            control: switchControl({
              checked: cg.commands.optionalHardening.osascript === true,
              label: t('osascript 可选强化'),
              disabled: !canEdit,
              onchange: (next, _e, set) => { cg.commands.optionalHardening.osascript = next; set(next); markDirty() },
            }),
          }),
        ),
        h('div', { class: 'section-title' }, t('网页访问规则')),
        settingRow({
          title: t('允许企业内网明文 HTTP（RFC 1918 与内部域名后缀）'),
          control: switchControl({
            checked: cg.network.egress.allowIntranetHttp !== false,
            label: t('允许内网明文 HTTP'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { cg.network.egress.allowIntranetHttp = next; set(next); markDirty() },
          }),
        }),
        settingRow({
          title: t('公网远程明文 HTTP 处置'),
          control: segmentedGroup([
            { id: 'allow', label: () => t('允许') },
            { id: 'prompt', label: () => t('确认') },
            { id: 'deny', label: () => t('拦截') },
          ], cg.network.egress.remoteHttpEffect ?? 'prompt', !canEdit, (next) => {
            cg.network.egress.remoteHttpEffect = next
            markDirty()
            drawClient()
          }, t('公网远程明文 HTTP 处置')),
        }),
        field(t('允许域名白名单'), allowDomainsInput, t('逗号或换行分隔，支持 *.domain.com 通配')),
        field(t('禁止域名黑名单'), denyDomainsInput, t('显式拒绝优先于白名单')),
        h('div', { class: 'section-title' }, t('客户端输出防泄漏')),
        settingRow({
          title: t('启用客户端输出与外发参数扫描'),
          description: t('在桌面端对文件读取、终端输出、代码日志及外发参数执行本地敏感凭据检测并自动隐藏密钥'),
          control: switchControl({
            checked: cg.dlp.enabled !== false,
            label: t('启用客户端输出防泄漏'),
            disabled: !canEdit,
            onchange: (next, _e, set) => { cg.dlp.enabled = next; set(next); markDirty(); drawClient() },
          }),
        }),
        settingRow({
          title: t('客户端输出处置方式'),
          description: t('“仅记录”只记录事件；“自动脱敏”在返回前隐藏明文凭据；“直接拦截”阻止包含凭据的输出或外发参数'),
          control: segmentedGroup(DLP_MODE_OPTIONS, cg.dlp.action ?? 'redact', !canEdit || cg.dlp.enabled === false, (next) => {
            cg.dlp.action = next
            markDirty()
            drawClient()
          }, t('客户端输出处置方式')),
        }),
      ],
    }))
  }

  const loadEffectiveForUser = async (userId) => {
    if (!userId) return
    const seq = ++inspectSeq
    inspectLoading = true
    drawInspector()
    try {
      const nextData = await api('GET', '/admin/api/security/effective/' + encodeURIComponent(userId), undefined, { signal: ctx.signal })
      if (seq !== inspectSeq || ctx.signal?.aborted) return
      inspectData = nextData
    } catch (error) {
      if (seq !== inspectSeq || ctx.signal?.aborted || error?.name === 'AbortError') return
      inspectData = { error: error.message }
    } finally {
      if (seq === inspectSeq && !ctx.signal?.aborted) {
        inspectLoading = false
        drawInspector()
      }
    }
  }

  const drawInspector = () => {
    const userOptions = users.map(u => [u.id, `${u.name} (${u.email ?? u.id})`])
    const picker = userOptions.length === 0
      ? h('p', { class: 'help' }, t('暂无成员'))
      : select(userOptions, selectedInspectUserId, (v) => {
          selectedInspectUserId = v
          void loadEffectiveForUser(v)
        }, t('查询成员生效规则'))
    const queryBtn = userOptions.length > 0 && button(t('查询生效规则'), {
      kind: 'small',
      onclick: () => void loadEffectiveForUser(selectedInspectUserId),
    })

    let resultNode = null
    if (inspectLoading) {
      resultNode = h('p', { class: 'muted' }, t('正在查询成员最终生效的安全规则…'))
    } else if (inspectData?.error) {
      resultNode = callout('bad', inspectData.error)
    } else if (inspectData) {
      resultNode = [
        h('div', { class: 'title-line' },
          badge(tf('云端防泄漏：{v}', { v: inspectData.gatewayDlp?.enabled ? dlpActionLabel(inspectData.gatewayDlp.action) : t('关闭') }), 'accent plain'),
          badge(tf('防护级别：{v}', { v: profileTierLabel(inspectData.security?.profile ?? 'standard') }), 'plain'),
          badge(tf('自定义 MCP：{v}', { v: inspectData.mcpPolicy?.allowUserDefined === false ? t('禁止') : t('允许') }), 'plain'),
        ),
        table([
          { label: t('策略项'), cell: s => h('span', { class: 'mono' }, s.field) },
          { label: t('生效来源层级'), cell: s => badge(s.layer, 'plain') },
          { label: t('合成结果'), cell: s => h('span', { class: 'mono' }, s.value) },
        ], inspectData.sources ?? []),
      ]
    }

    inspectHost.replaceChildren(panel({
      title: t('查询成员生效规则'),
      description: t('结合公司默认规则、部门或成员覆盖与场景包配置，查看指定成员最终生效的安全规则及来源'),
      body: [
        h('div', { class: 'title-line' }, picker, queryBtn),
        resultNode,
      ],
    }))
  }

  const drawAll = () => {
    drawSaveBar()
    drawStats()
    drawGateway()
    drawClient()
    drawInspector()
  }

  drawAll()

  const topSaveBtn = canEdit && button(t('保存安全策略'), {
    onclick: () => void persistPolicy(topSaveBtn),
  })

  ctx.render([{ label: t('安全防护') }], [
    pageHead({
      title: t('安全防护'),
      badges: !canEdit ? [badge(t('只读'), 'plain')] : [],
      actions: topSaveBtn ? [topSaveBtn] : [],
    }),
    !canEdit && callout('info', t('当前角色仅可只读查看安全策略与统计；修改策略或轮换密钥需由安全保密管理员执行。')),
    saveBarHost,
    statsHost,
    gatewayHost,
    clientHost,
    inspectHost,
  ])
}
