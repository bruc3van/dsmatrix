import { t, tf } from '../i18n.ts'
import { api, errorMessage, isApiError } from '../api.ts'
import { orgTreePicker, targetKey, type ExtraSelectedTarget } from '../org-tree.ts'
import { rolloutPanel } from '../rollout.ts'
import {
  badge, busy, button, callout, confirmAction, empty, field, h, icon, lineDiff, openDialog, orgDisplayName,
  panel, setFieldError, stableJson, table, timeCell, toast, type Child,
} from '../ui.ts'
import type { ProfileSpec } from '@dsmatrix/protocol/profile'
import type {
  BindingRecord,
  ConsoleDeviceRecord,
  ConsoleUserRecord,
  DepartmentRecord,
  ProfileRecord,
  TargetRef,
} from '../types.ts'
import {
  departmentChain,
  formatVersionNote,
  mergeServiceAccountUsers,
  sameMembers,
  targetLabel,
  TEMPLATES,
  type ProfileTemplate,
} from './resolver.ts'
import type {
  AssignTargetProfilesOptions,
  CreateProfileDialogOptions,
  ProfileDetailRecord,
  ProfileDraft,
  ProfilePageContext,
  ProfileVersionRecord,
  ServiceAccountSummary,
  } from './types.ts'

export async function createProfileDialog(ctx: ProfilePageContext, options: CreateProfileDialogOptions = {}): Promise<ProfileRecord | undefined> {
  const [departments, humanUsers, serviceAccounts] = await Promise.all([
    api<DepartmentRecord[]>('GET', '/admin/api/departments').catch(() => [] as DepartmentRecord[]),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users').catch(() => [] as ConsoleUserRecord[]),
    api<ServiceAccountSummary[]>('GET', '/admin/api/service-accounts').catch(() => []),
  ])
  const users = mergeServiceAccountUsers(humanUsers, serviceAccounts)
  const activeUsers = users.filter(user => user.status === 'active')
  const nameError = h('div', { class: 'error', role: 'alert' })
  const name = h('input', { value: options.initialName ?? '', autocomplete: 'off', placeholder: t('例如：通用办公、财务部'), oninput: () => { setFieldError(name, nameError, '') } })
  const description = h('input', { autocomplete: 'off', placeholder: t('一句话说明给谁用') })
  let template: ProfileTemplate = TEMPLATES[0]
  let assignMode: 'assign' | 'none' = options.initialTarget ? 'assign' : 'none'
  let assignTargets: TargetRef[] = options.initialTarget
    ? [{ type: options.initialTarget.type, id: options.initialTarget.type === 'tenant' ? '' : (options.initialTarget.id ?? '') }]
    : []
  const choices = h('div', { class: 'checks' })
  const drawChoices = () => {
    choices.replaceChildren(...TEMPLATES.map(item => h('label', { class: 'check' + (item === template ? ' on' : '') },
      h('input', { type: 'radio', name: 'template', checked: item === template, onchange: () => { template = item; drawChoices() } }),
      h('div', {}, h('div', { class: 'check-title title-line' }, item.label, item.id === 'doc-analysis-office' && badge(t('推荐'), 'plain')), h('div', { class: 'check-desc' }, item.desc)))))
  }
  drawChoices()
  let submitting = false
  return openDialog<ProfileRecord>({
    title: t('新建场景包'),
    wide: true,
    isDirty: () => name.value !== (options.initialName ?? '') || description.value !== '' || template !== TEMPLATES[0],
    build: (close) => {
      const save = button(assignMode === 'none' ? t('新建并编辑') : t('新建并分配'), { kind: 'primary', onclick: () => {
        if (submitting) return
        submitting = true
        void busy(save, async () => {
          const trimmedName = name.value.trim()
          if (setFieldError(name, nameError, trimmedName === '' ? t('请填写场景包名称') : '')) {
            name.focus()
            return
          }
          const spec = structuredClone(template.spec)
          if (typeof options.applyExtra === 'function') await options.applyExtra(spec)
          let created: ProfileRecord
          try {
            created = await api<ProfileRecord>('POST', '/admin/api/profiles', { name: trimmedName, description: description.value.trim(), spec })
          } catch (error) {
            if (isApiError(error) && error.code === 'profile_name_taken') {
              setFieldError(name, nameError, error.message)
              name.focus()
              return
            }
            throw error
          }
          if (assignMode === 'assign' && assignTargets.length > 0) {
            let boundCount = 0
            let bindError: unknown
            for (const target of assignTargets) {
              try {
                await api('POST', '/admin/api/bindings', {
                  profileId: created.id,
                  targetType: target.type,
                  targetId: target.type === 'tenant' ? '' : target.id,
                })
                boundCount += 1
              } catch (error) {
                bindError = error
                break
              }
            }
            if (bindError !== undefined) {
              toast(tf('场景包已创建，但部分分配失败（成功 {ok}/{total}）：{detail}', {
                ok: boundCount,
                total: assignTargets.length,
                detail: errorMessage(bindError),
              }), 'bad')
            } else {
              toast(assignTargets.length === 1 && assignTargets[0]?.type === 'tenant'
                ? t('已新建并分配给全员')
                : tf('已新建并分配给 {n} 个对象', { n: assignTargets.length }))
            }
          }
          close(created)
          if (options.stay) await ctx.refresh()
          else location.hash = '#/profiles/' + created.id
        }).finally(() => { submitting = false })
      } })
      const assignHost = h('div')
      const updateSave = () => {
        save.textContent = assignMode === 'none' ? t('新建并编辑') : t('新建并分配')
        save.disabled = assignMode === 'assign' && assignTargets.length === 0
      }
      const picker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsers,
        mode: 'multi',
        allowTenant: true,
        allowDepartment: true,
        allowUser: true,
        showSelectedPane: true,
        showInheritance: true,
        compact: true,
        selected: assignTargets,
        onChange: (items) => { assignTargets = items; updateSave() },
      })
      const drawAssign = () => {
        const modeOptions: readonly ['assign' | 'none', string, string][] = [
          ['assign', t('现在分配'), t('按组织架构选择全员、部门或成员')],
          ['none', t('暂不分配'), t('新建后在详情页补充配置再分配')],
        ]
        updateSave()
        assignHost.replaceChildren(...[
          h('div', { class: 'checks two' }, modeOptions.map(([value, label, desc]) => h('label', { class: 'check' + (assignMode === value ? ' on' : '') },
            h('input', { type: 'radio', name: 'create-assign', checked: assignMode === value, onchange: () => { assignMode = value; drawAssign() } }),
            h('div', {}, h('div', { class: 'check-title' }, label), h('div', { class: 'check-desc' }, desc))))),
          assignMode === 'assign' ? h('div', { class: 'org-picker-wrap' }, picker.element) : null,
        ].filter((node): node is HTMLDivElement => node !== null))
      }
      drawAssign()
      return {
        body: [
          options.extraSummary && callout('info', options.extraSummary),
          h('div', { class: 'field-row' }, field(t('名称'), name, null, nameError), field(t('说明'), description)),
          h('div', { class: 'field' }, h('div', { class: 'label' }, t('权限模式')), choices),
          h('div', { class: 'field' }, h('div', { class: 'label' }, t('分配范围')), assignHost),
        ].filter(Boolean),
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          save,
        ],
      }
    },
  })
}

/** Directly manage profile assignments for one department or one member from their page. */
export async function assignTargetProfilesDialog(
  ctx: ProfilePageContext,
  { targetType, targetId, targetName }: AssignTargetProfilesOptions,
): Promise<boolean | undefined> {
  const [profiles, bindings, departments] = await Promise.all([
    api<ProfileRecord[]>('GET', '/admin/api/profiles'),
    api<BindingRecord[]>('GET', '/admin/api/bindings'),
    api<DepartmentRecord[]>('GET', '/admin/api/departments'),
  ])
  if (profiles.length === 0) {
    return openDialog<boolean>({
      title: tf('为「{name}」分配场景包', { name: targetName }),
      compact: true,
      build: (close) => ({
        body: empty({ iconName: 'layers', title: t('暂无场景包'), text: t('请先新建场景包，新建时可直接分配给当前对象') }),
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          button(t('新建场景包'), { kind: 'primary', iconName: 'plus', onclick: () => {
            close()
            void createProfileDialog(ctx, {
              initialName: targetType === 'department' ? targetName : '',
              initialTarget: { type: targetType, id: targetId, label: targetName },
              stay: true,
            })
          } }),
        ],
      }),
    })
  }
  const directBindings = bindings.filter(binding => binding.target_type === targetType && binding.target_id === targetId)
  const deptById = new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))
  const inheritedFrom = new Map<string, string>()
  for (const binding of bindings) {
    if (binding.target_type === 'tenant' && !inheritedFrom.has(binding.profile_id)) {
      inheritedFrom.set(binding.profile_id, t('全员'))
    }
  }
  if (targetType === 'department') {
    const ancestors = departmentChain(targetId, deptById).slice(0, -1)
    for (const ancId of ancestors) {
      for (const binding of bindings) {
        if (binding.target_type === 'department' && binding.target_id === ancId && !inheritedFrom.has(binding.profile_id)) {
          inheritedFrom.set(binding.profile_id, deptById.get(ancId)?.name ?? ancId)
        }
      }
    }
  }
  const selected = new Set<string>(directBindings.map(binding => binding.profile_id))
  const initial = new Set<string>(selected)
  return openDialog<boolean>({
    title: tf('为「{name}」分配场景包', { name: targetName }),
    wide: true,
    isDirty: () => !sameMembers(selected, initial),
    build: (close) => {
      const save = button(t('保存分配'), { kind: 'primary', onclick: () => {
        void busy(save, async () => {
          await api('PUT', '/admin/api/bindings', {
            target: { type: targetType, id: targetId }, profileIds: [...selected], baseIds: directBindings.map(binding => binding.id),
          })
          toast(t('已更新分配，在线设备将自动同步'))
          close(true)
          await ctx.refresh()
        })
      } })
      return {
        body: [
          h('p', { class: 'muted' }, targetType === 'department'
            ? t('勾选直接分配给该部门的场景包（下级部门将自动继承）；已继承自全员或上级部门的场景包无需重复勾选')
            : t('勾选单独分配给该成员的场景包；全员与所属部门的场景包将自动生效')),
          h('div', { class: 'checks' }, profiles.map(profile => {
            const inh = inheritedFrom.get(profile.id)
            return h('label', { class: 'check' + (selected.has(profile.id) ? ' on' : '') },
              h('input', { type: 'checkbox', checked: selected.has(profile.id), onchange: (event: Event) => {
                const target = event.target as HTMLInputElement
                if (target.checked) selected.add(profile.id); else selected.delete(profile.id)
                target.closest('.check')?.classList.toggle('on', target.checked)
              } }),
              h('div', {},
                h('div', { class: 'check-title title-line' }, profile.name, inh && badge(tf('已继承：{src}', { src: inh }), 'plain')),
                h('div', { class: 'check-desc' }, profile.description || t('无说明'))))
          })),
        ],
        actions: [
          button(t('新建场景包'), { kind: 'ghost', iconName: 'plus', onclick: () => {
            close()
            void createProfileDialog(ctx, {
              initialName: targetType === 'department' ? targetName : '',
              initialTarget: { type: targetType, id: targetId, label: targetName },
              stay: true,
            })
          } }),
          h('span', { class: 'spacer' }),
          button(t('取消'), { onclick: () => { close() } }),
          save,
        ],
      }
    },
  })
}

export function renameDialog(draft: ProfileDraft, onUpdate: () => void): Promise<boolean | undefined> {
  const nameError = h('div', { class: 'error', role: 'alert' })
  const name = h('input', { value: draft.name, oninput: () => { setFieldError(name, nameError, '') } })
  const description = h('input', { value: draft.description, placeholder: t('一句话说明给谁用') })
  return openDialog<boolean>({
    title: t('编辑名称与说明'),
    compact: true,
    isDirty: () => name.value !== draft.name || description.value !== draft.description,
    build: (close) => {
      const apply = button(t('确定'), { kind: 'primary', onclick: () => {
        const trimmed = name.value.trim()
        if (setFieldError(name, nameError, trimmed === '' ? t('请填写场景包名称') : '')) {
          name.focus()
          return
        }
        draft.name = trimmed
        draft.description = description.value.trim()
        onUpdate()
        close(true)
        toast(t('名称已修改，保存后生效'))
      } })
      name.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); apply.click() } })
      return {
        body: [field(t('名称'), name, null, nameError), field(t('说明'), description)],
        actions: [button(t('取消'), { onclick: () => { close() } }), apply],
      }
    },
  })
}

export function copyProfileDialog(
  ctx: ProfilePageContext,
  source: Pick<ProfileRecord, 'id' | 'name' | 'description'>,
  options: { hasUnsavedDraft?: boolean; version?: number } = {},
): Promise<ProfileRecord | undefined> {
  const nameError = h('div', { class: 'error', role: 'alert' })
  const defaultName = tf('{name}（副本）', { name: source.name })
  const name = h('input', { value: defaultName, autocomplete: 'off', oninput: () => { setFieldError(name, nameError, '') } })
  const description = h('input', { value: source.description ?? '', autocomplete: 'off', placeholder: t('一句话说明给谁用') })
  const hasDraft = options.hasUnsavedDraft === true
  let submitting = false
  return openDialog<ProfileRecord>({
    title: tf('复制场景包「{name}」', { name: source.name }),
    compact: true,
    isDirty: () => name.value !== defaultName || description.value !== (source.description ?? ''),
    build: (close) => {
      const save = button(t('创建副本'), {
        kind: 'primary',
        onclick: () => {
          if (submitting) return
          submitting = true
          void busy(save, async () => {
            const trimmed = name.value.trim()
            if (setFieldError(name, nameError, trimmed === '' ? t('请填写场景包名称') : '')) {
              name.focus()
              return
            }
            let created: ProfileRecord
            try {
              created = await api<ProfileRecord>('POST', '/admin/api/profiles/' + encodeURIComponent(source.id) + '/clone', {
                name: trimmed,
                description: description.value.trim(),
              })
            } catch (error) {
              if (isApiError(error) && error.code === 'profile_name_taken') {
                setFieldError(name, nameError, error.message)
                name.focus()
                return
              }
              throw error
            }
            close(created)
            if (hasDraft) {
              toast(
                tf('已基于已保存版本创建副本「{name}」', { name: created.name }),
                '',
                { label: t('打开副本'), href: '#/profiles/' + created.id },
              )
            } else {
              toast(tf('已复制场景包「{name}」', { name: created.name }))
              location.hash = '#/profiles/' + created.id
            }
          }).finally(() => { submitting = false })
        },
      })
      name.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); save.click() } })
      return {
        body: [
          hasDraft && callout('info', tf('当前页面存在未保存草稿，副本将基于已保存版本 v{n} 创建', { n: options.version ?? 1 })),
          h('p', { class: 'muted' }, t('将完整复制当前场景包的模型、能力、权限与运维配置，不会复制已有分配关系')),
          field(t('新场景包名称'), name, null, nameError),
          field(t('说明'), description),
        ].filter(Boolean),
        actions: [button(t('取消'), { onclick: () => { close() } }), save],
      }
    },
  })
}

export function assignTab(
  ctx: ProfilePageContext,
  profile: ProfileDetailRecord,
  mine: readonly BindingRecord[],
  departments: readonly DepartmentRecord[],
  users: readonly ConsoleUserRecord[],
  serviceAccountIds: ReadonlySet<string>,
  devices: readonly ConsoleDeviceRecord[],
  reach: Set<string>,
  onPreview?: () => void,
): HTMLDivElement {
  const writable = ctx.canWrite() && !profile.archived_at
  const activeUsers = users.filter(user => user.status === 'active')
  const scoped = devices.filter(device => device.status === 'active' && device.user_id !== undefined && reach.has(device.user_id))
  const renderTarget = (binding: BindingRecord): Child => {
    const label = targetLabel(binding, departments, users)
    if (binding.target_type === 'department') return h('a', { href: '#/members?department=' + encodeURIComponent(binding.target_id ?? '') }, label)
    if (binding.target_type === 'user') {
      const targetId = binding.target_id ?? ''
      if (serviceAccountIds.has(targetId)) return h('a', { href: '#/service-accounts' }, label)
      return h('a', { href: '#/members/' + encodeURIComponent(targetId) }, label)
    }
    return label
  }
  const rawRevision = ctx.me.organization?.revision
  const revision: number | string = typeof rawRevision === 'number' || typeof rawRevision === 'string' ? rawRevision : 0
  return h('div', {},
    activeUsers.length === 0 && callout('info', h('span', {}, t('当前尚无在职成员，需先'), ' ', h('a', { href: '#/members' }, t('添加成员或接入企业通讯录')), t('后配置才会下发'))),
    panel({
      title: t('分配范围'),
      description: t('下级部门将自动继承上级部门的场景包；分配变更立即生效，不生成新配置版本'),
      actions: [
        onPreview && activeUsers.length > 0 && button(t('预览成员生效'), { kind: 'small', iconName: 'eye', onclick: onPreview }),
        writable && button(mine.length > 0 ? t('编辑分配') : t('添加分配'), { kind: 'primary small', iconName: 'plus', onclick: () => { void assignDialog(ctx, profile, departments, users, mine) } }),
      ].filter(Boolean),
      flush: true,
      body: table([
        { label: t('对象'), cell: binding => h('div', { class: 'title-line' }, icon(binding.target_type === 'tenant' ? 'overview' : binding.target_type === 'department' ? 'tree' : 'user'), renderTarget(binding)) },
        { label: t('类型'), cell: binding => ({ tenant: t('全员'), department: t('部门'), user: t('个人') })[binding.target_type] },
        { label: '', className: 'right', cell: binding => writable && button(t('移除'), { kind: 'small ghost', onclick: (event) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void (async () => {
            const target = targetLabel(binding, departments, users)
            if (!await confirmAction({
              title: tf('移除「{target}」的分配？', { target }),
              text: tf('移除后，「{target}」将不再收到场景包「{profile}」，在线设备将自动移除对应配置', { target, profile: profile.name }),
              confirmLabel: t('移除'),
            })) return
            await busy(btn, async () => {
              await api('DELETE', '/admin/api/bindings/' + binding.id)
              toast(t('已取消分配'))
              await ctx.refresh()
            })
          })()
        } }) },
      ], mine, { emptyState: empty({ iconName: 'layers', title: t('暂未分配'), text: t('分配给全员、部门或个人后生效') }) }),
    }),
    panel({
      title: t('生效情况'),
      description: tf('已覆盖 {n} 位在职成员名下的设备', { n: reach.size }),
      actions: reach.size > 0 && scoped.length === 0 ? [h('a', { class: 'btn small ghost', href: '#/distribution' }, t('邀请员工接入'))] : [],
      flush: true,
      body: rolloutPanel(scoped, revision, { compact: true }),
    }),
  )
}

export function assignDialog(
  ctx: ProfilePageContext,
  profile: Pick<ProfileRecord, 'id' | 'name'>,
  departments: readonly DepartmentRecord[],
  users: readonly ConsoleUserRecord[],
  existingBindings: readonly BindingRecord[] = [],
): Promise<boolean | undefined> {
  const activeUsers = users.filter(user => user.status === 'active')
  const userById = new Map<string, ConsoleUserRecord>(users.map(user => [user.id, user]))
  const deptById = new Map<string, DepartmentRecord>(departments.map(dep => [dep.id, dep]))

  const initialItems: TargetRef[] = existingBindings.map(binding => ({
    type: binding.target_type,
    id: binding.target_type === 'tenant' ? '' : (binding.target_id ?? ''),
  }))
  const initialKeys = new Set<string>(initialItems.map(targetKey))

  const extraSelected: ExtraSelectedTarget[] = []
  for (const binding of existingBindings) {
    const targetId = binding.target_id ?? ''
    if (binding.target_type === 'department' && !deptById.has(targetId)) {
      extraSelected.push({ type: 'department', id: targetId, label: t('已删除的部门'), sublabel: targetId, badge: t('已删除') })
    } else if (binding.target_type === 'user') {
      const user = userById.get(targetId)
      if (!user) {
        extraSelected.push({ type: 'user', id: targetId, label: t('已删除的成员'), sublabel: targetId, badge: t('已删除') })
      } else if (user.status !== 'active') {
        extraSelected.push({ type: 'user', id: user.id, label: user.name, sublabel: user.email ?? t('成员'), badge: t('已停用') })
      }
    }
  }

  let selectedItems: TargetRef[] = [...initialItems]
  const dirty = () => !sameMembers(new Set(selectedItems.map(targetKey)), initialKeys)

  return openDialog<boolean>({
    title: tf('分配「{name}」', { name: profile.name }),
    wide: true,
    isDirty: dirty,
    build: (close) => {
      const save = button(existingBindings.length === 0 ? t('分配') : t('保存分配'), {
        kind: 'primary',
        disabled: true,
        onclick: () => {
          void busy(save, async () => {
            await api('PUT', '/admin/api/bindings', {
              profileId: profile.id, targets: selectedItems.map(({ type, id }) => ({ type, id })), baseIds: existingBindings.map(binding => binding.id),
            })
            toast(existingBindings.length === 0 ? t('已分配，在线设备将自动同步') : t('已更新分配，在线设备将自动同步'))
            close(true)
            await ctx.refresh()
          })
        },
      })
      const updateSave = () => {
        save.disabled = !dirty() || (existingBindings.length === 0 && selectedItems.length === 0)
      }
      const picker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsers,
        mode: 'multi',
        allowTenant: true,
        allowDepartment: true,
        allowUser: true,
        showSelectedPane: true,
        showInheritance: true,
        selected: selectedItems,
        extraSelected,
        onChange: (items) => {
          selectedItems = items
          updateSave()
        },
      })
      updateSave()
      return {
        body: [
          h('p', { class: 'muted' }, t('选择此场景包的生效对象；下级部门将自动继承上级部门的分配')),
          picker.element,
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          save,
        ],
      }
    },
  })
}

// ---------- history tab ----------

export function historyTab(
  ctx: ProfilePageContext,
  profile: ProfileDetailRecord,
  users: readonly ConsoleUserRecord[],
  options: { hasUnsavedDraft?: () => boolean; onAfterRollback?: () => void } = {},
): HTMLElement {
  const writable = ctx.canWrite() && !profile.archived_at
  const names = new Map<string, string>(users.map(user => [user.id, user.name]))
  const versions = profile.versions
  return panel({
    title: t('版本历史'),
    description: t('每次保存都会生成新版本；回滚会基于所选历史版本创建新版本'),
    flush: true,
    body: table([
      { label: t('版本'), cell: version => h('div', { class: 'title-line' }, h('span', { class: 'num cell-title' }, 'v' + String(version.version)), version.version === profile.current_version && badge(t('当前'), 'ok')) },
      { label: t('说明'), className: 'wrap', cell: version => formatVersionNote(version.note) || h('span', { class: 'faint' }, '—') },
      { label: t('保存人'), cell: version => (version.created_by === 'bootstrap' ? t('初始管理员') : (version.created_by ? names.get(version.created_by) ?? version.created_by : '—')) },
      { label: t('时间'), cell: version => timeCell(version.created_at) },
      { label: '', className: 'right', cell: version => h('div', { class: 'row-actions' },
        button(t('对比'), { kind: 'small', onclick: () => { void compareDialog(versions, version) } }),
        writable && version.version !== profile.current_version && button(t('回滚到此版本'), { kind: 'small', onclick: (event) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void (async () => {
            const nextVersion = profile.current_version + 1
            const dirtyNow = options.hasUnsavedDraft?.() === true
            if (!await confirmAction({
              title: tf('回滚至 v{n}？', { n: version.version }),
              text: dirtyNow
                ? tf('将基于 v{from} 的内容保存为新版本 v{to}，并放弃当前未保存的草稿，在线设备将自动同步', { from: version.version, to: nextVersion })
                : tf('将基于 v{from} 的内容保存为新版本 v{to}，在线设备将自动同步', { from: version.version, to: nextVersion }),
              confirmLabel: t('回滚'),
            })) return
            await busy(btn, async () => {
              await api('POST', '/admin/api/profiles/' + profile.id + '/rollback', { version: version.version })
              options.onAfterRollback?.()
              toast(tf('已回滚至 v{from}（生成 v{to}）', { from: version.version, to: nextVersion }))
              await ctx.refresh()
            })
          })()
        } })) },
    ], versions),
  })
}

export function compareDialog(versions: readonly ProfileVersionRecord[], version: ProfileVersionRecord): Promise<undefined> {
  const index = versions.indexOf(version)
  const previous = versions[index + 1]
  return openDialog<undefined>({
    title: previous ? tf('v{from} 到 v{to} 的变化', { from: previous.version, to: version.version }) : tf('v{n}（第一个版本）', { n: version.version }),
    drawer: true,
    wide: true,
    build: (close) => ({
      body: lineDiff(stableJson(previous?.spec ?? {}), stableJson(version.spec)),
      actions: [button(t('关闭'), { onclick: () => { close() } })],
    }),
  })
}

// ---------- json tab ----------

const MAX_JSON_EDITOR_CHARS = 2 * 1024 * 1024

export function jsonTab(
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  signal: AbortSignal | undefined,
  registerSync?: (syncFn: () => void) => void,
): HTMLDivElement {
  const editor = h('textarea', { class: 'code', spellcheck: 'false', disabled: !writable, 'aria-label': t('场景包 JSON') })
  const syncEditor = () => {
    editor.value = JSON.stringify(draft.spec, null, 2)
  }
  syncEditor()
  registerSync?.(syncEditor)
  const status = h('div', { class: 'help' }, t('模型与权限配置请在「能力配置」或「权限与安全」页签中编辑；此处可用于调整其余高级字段'))
  let timer: ReturnType<typeof setTimeout> | null = null
  if (signal) {
    signal.addEventListener('abort', () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }, { once: true })
  }
  editor.addEventListener('input', () => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (!editor.isConnected || signal?.aborted) return
      if (editor.value.length > MAX_JSON_EDITOR_CHARS) {
        status.className = 'error'
        status.textContent = t('JSON 文本超过 2 MB 上限，无法实时解析')
        return
      }
      try {
        const next: unknown = JSON.parse(editor.value)
        if (next === null || typeof next !== 'object' || Array.isArray(next)) throw new Error(t('JSON 顶层必须是对象'))
        const nextSpec = next as ProfileSpec
        if (stableJson(nextSpec.models) !== stableJson(draft.spec.models) || stableJson(nextSpec.tools) !== stableJson(draft.spec.tools)) {
          status.className = 'error'
          status.textContent = t('请在「能力配置」或「权限与安全」页签中修改对应配置')
          return
        }
        draft.spec = nextSpec
        status.className = 'help'
        status.textContent = t('JSON 格式有效')
        changed()
      } catch (error) {
        status.className = 'error'
        status.textContent = tf('JSON 格式错误：{message}', { message: errorMessage(error) })
      }
    }, 200)
  })
  return h('div', { class: 'field' }, editor, status)
}
