import { t, tf } from '../i18n.ts'
import { api, isApiError } from '../api.ts'
import { orgTreePicker, type ExtraSelectedTarget } from '../org-tree.ts'
import { bytes, full } from '../format.ts'
import {
  badge, busy, button, callout, confirmAction, field, h, orgDisplayName,
  panel, saveBar, segmentedControl, select, setFieldError, table, toast, type Child,
} from '../ui.ts'
import type {
  KbOrgPickerResponse,
  KbPermissionLevel,
  KbPermissionRule,
  KbQuotaInfo,
  KbSpaceDetail,
  KnowledgeRouteContext,
} from './types.ts'
import type { ConsoleUserRecord, DepartmentRecord, ProfileRecord, TargetRef } from '../types.ts'

export interface PermissionsOrSettingsParams {
  ctx: KnowledgeRouteContext
  space: KbSpaceDetail
  tab: 'permissions' | 'settings'
  departments: DepartmentRecord[]
  users: ConsoleUserRecord[]
  pickerServiceAccounts: NonNullable<KbOrgPickerResponse['serviceAccounts']>
  allProfiles: ProfileRecord[]
  orgPicker: KbOrgPickerResponse
  canEditPerms: boolean
  canDelegateManagers: boolean
  canArchiveRestore: boolean
  canEditContent: boolean
  quota?: KbQuotaInfo
}

export function renderPermissionsOrSettingsTab(params: PermissionsOrSettingsParams): Child {
  const {
    ctx, space, tab, departments, users, pickerServiceAccounts, allProfiles,
    orgPicker, canEditPerms, canDelegateManagers, canArchiveRestore, canEditContent, quota, } = params
  const writable = canEditContent
  let body: Child
  if (tab === 'permissions') {
    const activeUsers = users.filter(u => u.status === 'active')
    const serviceAccountIds = new Set(pickerServiceAccounts.map(sa => sa.id))
    const activeServiceUsers: ConsoleUserRecord[] = pickerServiceAccounts
      .filter(sa => sa.status === 'active')
      .map(sa => ({
        id: sa.id,
        name: tf('{name}（服务账号）', { name: sa.name }),
        department_id: sa.department_id,
        status: sa.status,
        account_kind: 'service' as const,
      }))
    const activeUsersWithServices: ConsoleUserRecord[] = [...activeUsers, ...activeServiceUsers]
    const userById = new Map<string, ConsoleUserRecord>([
      ...users.map((u): [string, ConsoleUserRecord] => [u.id, u]),
      ...activeServiceUsers.map((sa): [string, ConsoleUserRecord] => [sa.id, sa]),
    ])
    const depById = new Map(departments.map(d => [d.id, d]))
    const isProjectSpace = space.spaceType === 'project'
    const allowTenant = !isProjectSpace && orgPicker.allowTenant !== false
    const allowDept = !isProjectSpace
    const crossDeptRestricted = orgPicker.crossDeptAllowed === false
    const inPickerScope = (rule: KbPermissionRule): boolean => {
      if (rule.targetType === 'tenant') return allowTenant
      if (rule.targetType === 'department') return depById.has(rule.targetId)
      return userById.has(rule.targetId) || !crossDeptRestricted
    }
    const existing = space.permissions ?? []
    const rootRules = existing.filter(rule => (rule.pathPrefix ?? '') === '')
    const subRules = existing.filter(rule => (rule.pathPrefix ?? '') !== '')
    const preservedOutOfScopeRoot = crossDeptRestricted
      ? rootRules.filter(rule => rule.permission !== 'manage' && !inPickerScope(rule))
      : []
    const extraSeen = new Set<string>()
    const extraSelected: ExtraSelectedTarget[] = []
    if (!crossDeptRestricted) {
      for (const p of existing) {
        if (p.targetType !== 'user' || extraSeen.has(p.targetId)) continue
        const u = userById.get(p.targetId)
        const isDisabled = u !== undefined ? u.status !== 'active' : p.targetStatus === 'disabled'
        if (!isDisabled) continue
        extraSeen.add(p.targetId)
        const labelBase = u ? u.name + (u.email ? ` (${u.email})` : '') : (p.targetName ?? p.targetId)
        extraSelected.push({ type: 'user', id: p.targetId, label: u ? labelBase : labelBase + t('（已停用）') })
      }
    }
    const manageSelected: TargetRef[] = rootRules
      .filter(p => p.permission === 'manage')
      .map(p => ({ type: p.targetType, id: p.targetType === 'tenant' ? '' : p.targetId }))
    const maintainSelected: TargetRef[] = rootRules
      .filter(p => p.permission === 'maintain' && (!crossDeptRestricted || inPickerScope(p)))
      .map(p => ({ type: p.targetType, id: p.targetType === 'tenant' ? '' : p.targetId }))
    const readSelected: TargetRef[] = rootRules
      .filter(p => p.permission === 'read' && (!crossDeptRestricted || inPickerScope(p)))
      .map(p => ({ type: p.targetType, id: p.targetType === 'tenant' ? '' : p.targetId }))
    const linkedProfiles = (space.profileIds ?? []).map(pid => allProfiles.find(p => p.id === pid)?.name ?? pid)
    const permBadge = (permission: KbPermissionLevel) => {
      if (permission === 'manage') return badge(t('知识库管理员'), 'accent')
      if (permission === 'maintain') return badge(t('维护权限'), 'accent plain')
      return badge(t('访问权限'), 'plain')
    }

    const formatRuleLabel = (rule: KbPermissionRule): string => {
      if (rule.targetType === 'tenant') return t('全员')
      if (rule.targetType === 'department') return `${t('部门')}: ${depById.get(rule.targetId)?.name ?? rule.targetName ?? rule.targetId}`
      if (rule.targetAccountKind === 'service' || serviceAccountIds.has(rule.targetId)) {
        const sa = pickerServiceAccounts.find(item => item.id === rule.targetId)
        const disabledSuffix = (sa ? sa.status !== 'active' : rule.targetStatus === 'disabled') ? t('（已停用）') : ''
        return `${t('服务账号')}: ${sa?.name ?? rule.targetName ?? rule.targetId}${disabledSuffix}`
      }
      const u = userById.get(rule.targetId)
      if (u) return `${t('成员')}: ${u.name}${u.status !== 'active' ? t('（已停用）') : ''}`
      return `${t('成员')}: ${rule.targetName ?? rule.targetId}${rule.targetStatus === 'disabled' ? t('（已停用）') : ''}`
    }

    if (!canEditPerms) {
      body = [
        callout('info', tf('已授予有效触达总人数：{n} 人', { n: full(space.reachCount ?? 0) })),
        linkedProfiles.length > 0 && callout('info', tf('该知识库同时被以下场景包关联（命中成员自动获得访问与自动同步权限）：{names}', { names: linkedProfiles.join('、') })),
        panel({
          title: t('访问与维护权限'),
          body: existing.length === 0
            ? h('p', { class: 'muted' }, t('尚未配置任何授权规则'))
            : table([
              { label: t('作用域'), cell: (rule) => rule.pathPrefix ? h('span', { class: 'mono' }, rule.pathPrefix) : t('整个知识库') },
              { label: t('授权对象'), cell: (rule) => formatRuleLabel(rule) },
              { label: t('权限级别'), cell: (rule) => permBadge(rule.permission) },
            ], existing),
        }),
      ].filter(Boolean)
    } else {
      const permSaveHost = h('div')
      const permTabHost = h('div')
      const permSwitchHost = h('div', { class: 'filters' })
      let activePermRole = canDelegateManagers ? 'manage' : 'maintain'

      const serializeSel = (items: readonly TargetRef[]) => JSON.stringify([...items].map(i => `${i.type}:${i.id}`).sort())
      const initManageSig = serializeSel(manageSelected)
      const initMaintainSig = serializeSel(maintainSelected)
      const initReadSig = serializeSel(readSelected)

      const updatePermDirty = () => {
        const nextDirty = (managePicker !== null && serializeSel(managePicker.getSelected()) !== initManageSig)
          || serializeSel(maintainPicker.getSelected()) !== initMaintainSig
          || serializeSel(readPicker.getSelected()) !== initReadSig
        ctx.setDirty(nextDirty)
        if (!nextDirty) {
          permSaveHost.replaceChildren()
          return
        }
        permSaveHost.replaceChildren(saveBar({
          message: t('知识库权限配置有未保存的更改'),
          saveLabel: t('保存权限设置'),
          onDiscard: () => { ctx.setDirty(false); void ctx.refresh() },
          onSave: (btn) => {
            void busy(btn, async () => {
              const rules = [
                ...(managePicker !== null ? managePicker.getSelected().map(item => ({ targetType: item.type, targetId: item.id, permission: 'manage' })) : []),
                ...maintainPicker.getSelected().map(item => ({ targetType: item.type, targetId: item.id, permission: 'maintain' })),
                ...readPicker.getSelected().map(item => ({ targetType: item.type, targetId: item.id, permission: 'read' })),
              ]
              await api('PUT', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/permissions', { pathPrefix: '', permissions: rules })
              ctx.setDirty(false)
              toast(t('已保存权限设置，在线设备将自动同步'))
              void ctx.refresh()
            })
          },
        }))
      }

      const managePicker = canDelegateManagers ? orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsers,
        extraSelected,
        mode: 'multi',
        allowTenant: false,
        allowDepartment: allowDept,
        allowUser: true,
        selected: manageSelected,
        showSelectedPane: true,
        showInheritance: allowDept,
        onChange: () => { updatePermDirty(); drawPermRoleSwitch() },
      }) : null
      const maintainPicker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsersWithServices,
        extraSelected,
        mode: 'multi',
        allowTenant: false,
        allowDepartment: allowDept,
        allowUser: true,
        selected: maintainSelected,
        showSelectedPane: true,
        showInheritance: allowDept,
        onChange: () => { updatePermDirty(); drawPermRoleSwitch() },
      })
      const readPicker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsersWithServices,
        extraSelected,
        mode: 'multi',
        allowTenant,
        allowDepartment: allowDept,
        allowUser: true,
        selected: readSelected,
        showSelectedPane: true,
        showInheritance: allowDept,
        onChange: () => { updatePermDirty(); drawPermRoleSwitch() },
      })

      const managePanelNode = managePicker !== null
        ? panel({
          title: isProjectSpace ? t('知识库管理员（成员）') : t('知识库管理员（部门 / 成员）'),
          description: t('获委派的知识库管理员可在桌面客户端新建文件夹、管理文档并从知识库成员中指定文件夹分享人'),
          body: managePicker.element,
        })
        : panel({
          title: isProjectSpace ? t('知识库管理员（成员）') : t('知识库管理员（部门 / 成员）'),
          description: t('仅安全保密管理员或全局管理员可调整知识库管理员'),
          body: manageSelected.length > 0
            ? h('div', { class: 'title-line' }, rootRules.filter(p => p.permission === 'manage').map(r => badge(formatRuleLabel(r), 'accent plain')))
            : h('p', { class: 'muted' }, t('暂未委派知识库管理员')),
        })
      const maintainPanelNode = panel({
        title: isProjectSpace ? t('整库维护成员') : t('维护权限（部门 / 成员）'),
        description: t('可上传、覆盖、移动、删除本知识库文档，并审核提交至本知识库的员工共享投稿'),
        body: maintainPicker.element,
      })
      const readPanelNode = panel({
        title: isProjectSpace ? t('项目知识库成员') : t('访问权限（全员 / 部门 / 成员）'),
        description: t('可同步、预览与在对话中引用本知识库文档；开启投稿时可提交共享审核'),
        body: readPicker.element,
      })

      const drawPermRoleSwitch = () => {
        const manageCount = managePicker !== null ? managePicker.getSelected().length : manageSelected.length
        const maintainCount = maintainPicker.getSelected().length
        const readCount = readPicker.getSelected().length
        permSwitchHost.replaceChildren(segmentedControl([
          { id: 'manage', label: tf('知识库管理员 ({n})', { n: manageCount }) },
          { id: 'maintain', label: tf('维护权限 ({n})', { n: maintainCount }) },
          { id: 'read', label: tf('访问权限 ({n})', { n: readCount }) },
        ], activePermRole, {
          ariaLabel: t('知识库权限角色'),
          onchange: (next) => { activePermRole = next; drawPermRoleSwitch(); drawPermRolePanel() },
        }))
      }
      const drawPermRolePanel = () => {
        permTabHost.replaceChildren(
          activePermRole === 'manage' ? managePanelNode : activePermRole === 'maintain' ? maintainPanelNode : readPanelNode,
        )
      }
      drawPermRoleSwitch()
      drawPermRolePanel()

      body = [
        callout('info', tf('已授予有效触达总人数：{n} 人', { n: full(space.reachCount ?? 0) })),
        isProjectSpace && callout('info', t('项目知识库仅支持显式成员池授权，不支持全员或部门动态继承，也不参与场景包关联；文件夹分区与分享人授权由知识库管理员在桌面客户端管理')),
        !isProjectSpace && callout('info', t('管理后台仅维护知识库级授权；文件夹分区与文件夹分享人由知识库管理员在桌面客户端管理')),
        orgPicker.crossDeptAllowed === false && callout('info', t('当前策略仅允许授权给本部门及子部门成员，跨部门或全员授权需联系安全保密管理员')),
        preservedOutOfScopeRoot.length > 0 && panel({
          title: t('其他范围授权（只读）'),
          description: t('以下由安全保密管理员配置的其他范围授权将保持不变'),
          body: h('div', { class: 'title-line' }, preservedOutOfScopeRoot.map(r => badge(`${formatRuleLabel(r)} · ${r.permission === 'maintain' ? t('维护权限') : t('访问权限')}`, 'plain'))),
        }),
        !isProjectSpace && linkedProfiles.length > 0 && callout('info', tf('该知识库同时被以下场景包关联（命中成员自动获得访问与自动同步权限）：{names}', { names: linkedProfiles.join('、') })),
        permSwitchHost,
        permTabHost,
        panel({
          title: t('文件夹分享人授权（只读）'),
          description: t('由知识库管理员在桌面客户端按文件夹指定，此处仅用于查账核对'),
          body: subRules.length === 0
            ? h('p', { class: 'muted' }, t('暂未在客户端配置文件夹级分享人'))
            : table([
              { label: t('文件夹路径'), cell: rule => h('span', { class: 'mono' }, rule.pathPrefix ?? '') },
              { label: t('分享人'), cell: rule => formatRuleLabel(rule) },
              { label: t('权限级别'), cell: rule => permBadge(rule.permission) },
            ], subRules),
        }),
        permSaveHost,
      ].filter(Boolean)
    }
  } else {
    const initialQuotaMb = space.quotaBytes ? String(Math.max(1, Math.round(space.quotaBytes / (1024 ** 2)))) : ''
    const initialRetention = space.retentionDays ? String(space.retentionDays) : ''
    const initialAutoSyncMb = space.autoSyncMaxFileBytes ? String(Math.max(1, Math.round(space.autoSyncMaxFileBytes / (1024 ** 2)))) : ''
    let autoSyncDirty = false
    const quotaError = h('div', { class: 'error', role: 'alert' })
    const retentionError = h('div', { class: 'error', role: 'alert' })
    const autoSyncError = h('div', { class: 'error', role: 'alert' })
    const settingsSaveHost = h('div')
    const checkSettingsDirty = () => {
      if (!writable) return
      const isDirty = nameInput.value !== space.name
        || descInput.value !== (space.description ?? '')
        || syncSel.value !== space.syncPolicy
        || contribCheck.checked !== Boolean(space.allowContributions)
        || quotaMbInput.value !== initialQuotaMb
        || retentionDaysInput.value !== initialRetention
        || autoSyncMbInput.value !== initialAutoSyncMb
      ctx.setDirty(isDirty)
      if (!isDirty) {
        settingsSaveHost.replaceChildren()
        return
      }
      settingsSaveHost.replaceChildren(saveBar({
        message: t('知识库设置有未保存的更改'),
        saveLabel: t('保存设置'),
        onDiscard: () => { ctx.setDirty(false); void ctx.refresh() },
        onSave: (btn) => {
          void busy(btn, async () => {
            setFieldError(quotaMbInput, quotaError, '')
            setFieldError(retentionDaysInput, retentionError, '')
            setFieldError(autoSyncMbInput, autoSyncError, '')
            const quotaMbRaw = quotaMbInput.value.trim()
            const quotaBytes = quotaMbRaw === '' ? null : Math.round(Number(quotaMbRaw)) * 1024 * 1024
            if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1024 * 1024)) {
              setFieldError(quotaMbInput, quotaError, t('单库容量上限至少为 1 MB'))
              quotaMbInput.focus()
              return
            }
            const retRaw = retentionDaysInput.value.trim()
            const retentionDays = retRaw === '' ? null : Math.round(Number(retRaw))
            if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)) {
              setFieldError(retentionDaysInput, retentionError, t('文档自动过期天数须在 1–3650 之间'))
              retentionDaysInput.focus()
              return
            }
            let autoSyncMaxFileBytes: number | null
            if (!autoSyncDirty && autoSyncMbInput.value === initialAutoSyncMb) {
              autoSyncMaxFileBytes = space.autoSyncMaxFileBytes ?? null
            } else {
              const autoSyncRaw = autoSyncMbInput.value.trim()
              if (autoSyncRaw === '') {
                autoSyncMaxFileBytes = null
              } else {
                const autoSyncMbVal = Number(autoSyncRaw)
                if (!Number.isInteger(autoSyncMbVal) || autoSyncMbVal < 1 || autoSyncMbVal > 500) {
                  setFieldError(autoSyncMbInput, autoSyncError, t('自动同步单文件上限须在 1–500 MB 之间'))
                  autoSyncMbInput.focus()
                  return
                }
                autoSyncMaxFileBytes = autoSyncMbVal * 1024 * 1024
                if (quota !== undefined && autoSyncMaxFileBytes > quota.maxFileBytes) {
                  setFieldError(
                    autoSyncMbInput,
                    autoSyncError,
                    tf('超过单文件上限（当前 {actual}，上限 {limit}）', {
                      actual: bytes(autoSyncMaxFileBytes),
                      limit: bytes(quota.maxFileBytes),
                    }),
                  )
                  autoSyncMbInput.focus()
                  return
                }
              }
            }
            await api('PATCH', '/admin/api/kb/spaces/' + encodeURIComponent(space.id), {
              name: nameInput.value.trim(),
              description: descInput.value.trim(),
              syncPolicy: syncSel.value,
              allowContributions: contribCheck.checked,
              quotaBytes,
              retentionDays,
              autoSyncMaxFileBytes,
            })
            ctx.setDirty(false)
            toast(t('已保存知识库设置'))
            void ctx.refresh()
          })
        },
      }))
    }
    const nameInput = h('input', { value: space.name, disabled: !writable, maxlength: 120, oninput: checkSettingsDirty })
    const descInput = h('textarea', { value: space.description ?? '', disabled: !writable, rows: 3, maxlength: 500, oninput: checkSettingsDirty })
    const syncSel = select([
      ['auto', t('自动同步')],
      ['optional', t('员工自选')],
    ], space.syncPolicy, checkSettingsDirty, t('默认同步策略'))
    if (!writable) syncSel.disabled = true
    const contribCheck = h('input', {
      type: 'checkbox',
      checked: Boolean(space.allowContributions),
      disabled: !writable,
      onchange: (event: Event) => {
        const target = event.target as HTMLInputElement
        target.closest('.check')?.classList.toggle('on', target.checked)
        checkSettingsDirty()
      },
    })
    const quotaMbInput = h('input', {
      type: 'number', min: 1, max: 1000000, disabled: !writable,
      value: initialQuotaMb,
      placeholder: t('留空表示不限制'),
      oninput: () => { setFieldError(quotaMbInput, quotaError, ''); checkSettingsDirty() },
    })
    const retentionDaysInput = h('input', {
      type: 'number', min: 1, max: 3650, disabled: !writable,
      value: initialRetention,
      placeholder: t('留空表示永久保留'),
      oninput: () => { setFieldError(retentionDaysInput, retentionError, ''); checkSettingsDirty() },
    })
    const globalAutoSyncBytes = quota !== undefined ? (quota.autoSyncMaxFileBytes ?? quota.maxFileBytes) : undefined
    const autoSyncMaxMb = quota !== undefined ? Math.min(500, Math.max(1, Math.floor(quota.maxFileBytes / (1024 ** 2)))) : 500
    const autoSyncPlaceholder = globalAutoSyncBytes !== undefined
      ? `${t('留空继承全局设置')} · ${tf('默认 {n}', { n: bytes(globalAutoSyncBytes) })}`
      : t('留空继承全局设置')
    const autoSyncHelp = quota !== undefined
      ? `${t('留空继承租户全局设置；超过该阈值的文件在自动同步知识库中按需拉取')} · ${tf('单文件上限 {size}', { size: bytes(quota.maxFileBytes) })}`
      : t('留空继承租户全局设置；超过该阈值的文件在自动同步知识库中按需拉取')
    const autoSyncMbInput = h('input', {
      type: 'number', min: 1, max: autoSyncMaxMb, step: 1, disabled: !writable,
      value: initialAutoSyncMb,
      placeholder: autoSyncPlaceholder,
      oninput: () => {
        autoSyncDirty = true
        setFieldError(autoSyncMbInput, autoSyncError, '')
        checkSettingsDirty()
      },
    })
    body = [
      panel({
        title: t('基础设置'),
        body: [
          field(
            t('知识库类型'),
            h('div', { class: 'title-line' },
              badge(space.spaceType === 'project' ? t('项目知识库') : t('部门知识库'), space.spaceType === 'project' ? 'accent plain' : 'plain'),
              h('span', { class: 'muted' }, space.spaceType === 'project'
                ? t('按显式项目成员池授权，不随部门组织变更扩张，不参与场景包关联')
                : t('按部门/成员/全员只读授权，支持通过场景包按岗位自动分发'))),
            t('创建后不可更改知识库类型'),
          ),
          field(t('知识库名称'), nameInput),
          field(t('知识库标识'), h('div', { class: 'mono muted' }, space.slug)),
          field(t('简介'), descInput),
          field(t('默认同步策略'), syncSel, t('切换为自动同步将清理该知识库的员工自选订阅记录')),
          field(t('单库容量上限（MB，选填）'), quotaMbInput, tf('当前活跃文档逻辑大小：{used}', { used: bytes(space.logicalBytes ?? 0) }), quotaError),
          field(t('自动同步单文件上限（MB，选填）'), autoSyncMbInput, autoSyncHelp, autoSyncError),
          field(t('文档自动过期天数（选填）'), retentionDaysInput, t('超过指定天数未更新的文档将自动进入软删除保留期'), retentionError),
          h('label', { class: 'check' + (space.allowContributions ? ' on' : '') }, contribCheck, h('div', {}, h('div', { class: 'check-title' }, t('允许获授权成员提交文档共享审核')))),
        ],
      }),
      canArchiveRestore && panel({
        title: space.archivedAt === null ? t('归档知识库') : t('恢复知识库'),
        description: space.archivedAt === null
          ? t('归档后知识库停止分发但保留历史记录；若被活跃场景包引用需先解除关联')
          : t('恢复后该知识库将重新参与权限分发与客户端同步'),
        body: space.archivedAt === null
          ? button(t('归档知识库'), {
            kind: 'danger-outline',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                if (!await confirmAction({ title: tf('归档「{name}」？', { name: space.name }), text: t('归档后客户端下次同步将移除该知识库本地副本'), confirmLabel: t('归档') })) return
                try {
                  await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/archive', {})
                  toast(t('已归档知识库'))
                  void ctx.refresh()
                } catch (error) {
                  if (isApiError(error) && error.code === 'kb_space_in_use' && Array.isArray(error.profiles) && error.profiles.length > 0) {
                    const names = error.profiles.map((p) => {
                      if (typeof p === 'object' && p !== null) {
                        const rec = p as { name?: unknown; id?: unknown }
                        if (typeof rec.name === 'string') return rec.name
                        if (typeof rec.id === 'string') return rec.id
                      }
                      return String(p)
                    })
                    toast(tf('无法归档：仍被场景包引用（{profiles}）', { profiles: names.join(', ') }), 'bad')
                    return
                  }
                  throw error
                }
              })
            },
          })
          : button(t('恢复知识库'), {
            kind: 'primary',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/restore', {})
                toast(t('已恢复知识库'))
                void ctx.refresh()
              })
            },
          }),
      }),
      settingsSaveHost,
    ]
  }
  return body
}
