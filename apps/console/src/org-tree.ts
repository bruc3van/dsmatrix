// Expandable organization & member directory tree helpers and pickers.
import { t, tf } from './i18n.ts'
import { badge, button, h, hideTooltip, icon, initials, orgDisplayName, searchBox } from './ui.ts'
import type { ConsoleUserRecord, DepartmentRecord, TargetRef } from './types.ts'

const ROOT_KEY = '__root__'
const UNASSIGNED_KEY = '__unassigned__'
const MAX_INLINE_LEAVES = 50

export function targetKey(target: { type?: string; id?: string | null } | null | undefined): string {
  if (!target || !target.type) return ''
  if (target.type === 'tenant') return 'tenant:'
  return `${target.type}:${target.id ?? ''}`
}

export interface OrgTree {
  deptById: Map<string, DepartmentRecord>
  userById: Map<string, ConsoleUserRecord>
  childrenByParent: Map<string, DepartmentRecord[]>
  directUsersByDept: Map<string, ConsoleUserRecord[]>
  unassignedUsers: ConsoleUserRecord[]
  allUsers: ConsoleUserRecord[]
  deptPath: (deptId: string | null | undefined) => string
  ancestorIds: (deptId: string | null | undefined) => string[]
  descendantIds: (deptId: string | null | undefined) => Set<string>
  totalUserCount: (deptId: string, stack?: Set<string>) => number
  effectiveReach: (targets?: readonly TargetRef[]) => number
}

export function buildOrgTree(
  departments: readonly DepartmentRecord[] = [],
  users: readonly ConsoleUserRecord[] = [],
  { onlyActive = false }: { onlyActive?: boolean } = {},
): OrgTree {
  const deptById = new Map(departments.map(dep => [dep.id, dep]))
  const filteredUsers = onlyActive ? users.filter(user => user.status === 'active') : [...users]
  const userById = new Map(filteredUsers.map(user => [user.id, user]))

  const childrenByParent = new Map<string, DepartmentRecord[]>()
  for (const dep of departments) {
    const parentKey = dep.parent_id && dep.parent_id !== dep.id && deptById.has(dep.parent_id) ? dep.parent_id : ''
    const list = childrenByParent.get(parentKey) ?? []
    list.push(dep)
    childrenByParent.set(parentKey, list)
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  }

  const directUsersByDept = new Map<string, ConsoleUserRecord[]>()
  for (const user of filteredUsers) {
    const deptKey = user.department_id && deptById.has(user.department_id) ? user.department_id : ''
    const list = directUsersByDept.get(deptKey) ?? []
    list.push(user)
    directUsersByDept.set(deptKey, list)
  }
  for (const list of directUsersByDept.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  }

  const unassignedUsers = directUsersByDept.get('') ?? []

  const deptPath = (deptId: string | null | undefined): string => {
    if (!deptId || !deptById.has(deptId)) return ''
    const parts: string[] = []
    const seen = new Set<string>()
    let current = deptId
    while (current && deptById.has(current) && !seen.has(current) && parts.length < 50) {
      seen.add(current)
      const dep = deptById.get(current)
      if (!dep) break
      parts.unshift(dep.name)
      current = dep.parent_id && deptById.has(dep.parent_id) ? dep.parent_id : ''
    }
    return parts.join(' / ')
  }

  const ancestorIds = (deptId: string | null | undefined): string[] => {
    if (!deptId || !deptById.has(deptId)) return []
    const ancestors: string[] = []
    const seen = new Set([deptId])
    let current = deptById.get(deptId)?.parent_id ?? ''
    while (current && deptById.has(current) && !seen.has(current) && ancestors.length < 50) {
      seen.add(current)
      ancestors.unshift(current)
      current = deptById.get(current)?.parent_id ?? ''
    }
    return ancestors
  }

  const descendantIds = (deptId: string | null | undefined): Set<string> => {
    const out = new Set<string>()
    if (!deptId || !deptById.has(deptId)) return out
    const queue: string[] = [deptId]
    for (let index = 0; index < queue.length; index += 1) {
      const id = queue[index]
      if (!id || out.has(id)) continue
      out.add(id)
      for (const child of childrenByParent.get(id) ?? []) {
        if (!out.has(child.id)) queue.push(child.id)
      }
    }
    return out
  }

  const countMemo = new Map<string, number>()
  const totalUserCount = (deptId: string, stack = new Set<string>()): number => {
    const cached = countMemo.get(deptId)
    if (cached !== undefined) return cached
    if (stack.has(deptId)) return 0
    stack.add(deptId)
    let sum = (directUsersByDept.get(deptId) ?? []).filter(user => user.account_kind !== 'service').length
    for (const child of childrenByParent.get(deptId) ?? []) {
      sum += totalUserCount(child.id, stack)
    }
    stack.delete(deptId)
    countMemo.set(deptId, sum)
    return sum
  }

  const effectiveReach = (targets: readonly TargetRef[] = []): number => {
    const activeUsers = filteredUsers.filter(user => user.status === 'active' && user.account_kind !== 'service')
    if (targets.some(item => item.type === 'tenant')) return activeUsers.length
    const deptScope = new Set<string>()
    const userScope = new Set<string>()
    for (const item of targets) {
      if (item.type === 'department' && item.id) {
        for (const id of descendantIds(item.id)) deptScope.add(id)
      } else if (item.type === 'user' && item.id) {
        userScope.add(item.id)
      }
    }
    let count = 0
    for (const user of activeUsers) {
      if (userScope.has(user.id) || (user.department_id && deptScope.has(user.department_id))) {
        count += 1
      }
    }
    return count
  }

  return {
    deptById,
    userById,
    childrenByParent,
    directUsersByDept,
    unassignedUsers,
    allUsers: filteredUsers,
    deptPath,
    ancestorIds,
    descendantIds,
    totalUserCount,
    effectiveReach,
  }
}

export interface ExtraSelectedTarget extends TargetRef {
  label?: string
  sublabel?: string
  badge?: string
}

export interface OrgTreePickerOptions {
  orgName?: string
  departments?: readonly DepartmentRecord[]
  users?: readonly ConsoleUserRecord[]
  mode?: 'single' | 'multi'
  allowTenant?: boolean
  allowDepartment?: boolean
  allowUser?: boolean
  allowNone?: boolean
  noneLabel?: string
  selected?: readonly TargetRef[]
  extraSelected?: readonly ExtraSelectedTarget[]
  showSelectedPane?: boolean
  showInheritance?: boolean
  compact?: boolean
  searchPlaceholder?: string
  onChange?: (selected: TargetRef[]) => void
}

export interface OrgTreePickerHandle {
  element: HTMLDivElement
  getSelected: () => TargetRef[]
  setSelected: (items: readonly TargetRef[]) => void
}

export function orgTreePicker({
  orgName = '',
  departments = [],
  users = [],
  mode = 'multi',
  allowTenant = false,
  allowDepartment = true,
  allowUser = true,
  allowNone = false,
  noneLabel = t('未分配部门'),
  selected = [],
  extraSelected = [],
  showSelectedPane = false,
  showInheritance = false,
  compact = false,
  searchPlaceholder,
  onChange,
}: OrgTreePickerOptions = {}): OrgTreePickerHandle {
  const tree = buildOrgTree(departments, users, { onlyActive: false })
  const displayOrg = orgDisplayName(orgName)
  const hasUsers = users.length > 0

  const selectedMap = new Map<string, TargetRef>()
  const extraMap = new Map<string, ExtraSelectedTarget>()

  const normalizeItem = (item: TargetRef | null | undefined): TargetRef | null => {
    if (!item) return null
    if (item.type === 'tenant') return { type: 'tenant', id: '' }
    return { type: item.type, id: item.id }
  }

  for (const extra of extraSelected) {
    const key = targetKey(extra)
    if (key) extraMap.set(key, extra)
  }

  const applyInitialSelection = (items: readonly TargetRef[]) => {
    selectedMap.clear()
    for (const raw of items) {
      const item = normalizeItem(raw)
      if (!item) continue
      const key = targetKey(item)
      if (item.type === 'tenant' && allowTenant) selectedMap.set(key, item)
      else if (item.type === 'department' && (allowDepartment || extraMap.has(key))) selectedMap.set(key, item)
      else if (item.type === 'user' && (allowUser || extraMap.has(key))) selectedMap.set(key, item)
    }
  }
  applyInitialSelection(selected)

  const expanded = new Set<string>([ROOT_KEY])
  const expandAncestorsForSelection = () => {
    for (const item of selectedMap.values()) {
      if (item.type === 'department' && item.id) {
        for (const ancId of tree.ancestorIds(item.id)) expanded.add(ancId)
      } else if (item.type === 'user' && item.id) {
        const user = tree.userById.get(item.id)
        if (user) {
          if (user.department_id && tree.deptById.has(user.department_id)) {
            expanded.add(user.department_id)
            for (const ancId of tree.ancestorIds(user.department_id)) expanded.add(ancId)
          } else {
            expanded.add(UNASSIGNED_KEY)
          }
        }
      }
    }
    if (allowUser && tree.unassignedUsers.length > 0 && (departments.length === 0 || tree.allUsers.length <= 12)) {
      expanded.add(UNASSIGNED_KEY)
    }
  }
  expandAncestorsForSelection()

  let query = ''
  const treeHost = h('div', {
    class: 'org-picker-tree',
    role: 'tree',
    'aria-multiselectable': mode === 'multi' ? 'true' : 'false',
    onkeydown: (event: KeyboardEvent) => {
      if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return
      const items = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]')]
      const current = document.activeElement?.closest<HTMLElement>('[role="treeitem"]')
      if (!current) return
      const index = items.indexOf(current)
      if (index < 0) return
      event.preventDefault()
      if (event.key === 'ArrowDown' && index < items.length - 1) items[index + 1]?.focus()
      else if (event.key === 'ArrowUp' && index > 0) items[index - 1]?.focus()
      else if (event.key === 'ArrowRight') {
        if (current.getAttribute('aria-expanded') === 'false') current.querySelector<HTMLElement>('.org-picker-toggle')?.click()
        else if (index < items.length - 1) items[index + 1]?.focus()
      } else if (event.key === 'ArrowLeft') {
        if (current.getAttribute('aria-expanded') === 'true') current.querySelector<HTMLElement>('.org-picker-toggle')?.click()
      }
    },
  })
  const selectedPaneHost = showSelectedPane ? h('div', { class: 'org-picker-selected' }) : null

  const getSelectedList = (): TargetRef[] => {
    const order: Record<TargetRef['type'], number> = { tenant: 0, department: 1, user: 2 }
    return [...selectedMap.values()].sort((a, b) => order[a.type] - order[b.type])
  }

  const notify = () => {
    if (typeof onChange === 'function') onChange(getSelectedList())
  }

  const isSelected = (type: TargetRef['type'], id = ''): boolean => selectedMap.has(targetKey({ type, id }))

  const toggleItem = (type: TargetRef['type'] | 'none', id = '') => {
    if (type === 'none') {
      selectedMap.clear()
      render()
      notify()
      return
    }
    const key = targetKey({ type, id })
    if (mode === 'single') {
      selectedMap.clear()
      selectedMap.set(key, { type, id: type === 'tenant' ? '' : id })
    } else if (selectedMap.has(key)) {
      selectedMap.delete(key)
    } else {
      selectedMap.set(key, { type, id: type === 'tenant' ? '' : id })
    }
    render()
    notify()
  }

  const buildFilter = (q: string) => {
    if (q === '') return null
    const visibleDepts = new Set<string>()
    const visibleUsers = new Set<string>()
    const expandForMatch = new Set<string>([ROOT_KEY])

    const visitDept = (dep: DepartmentRecord, ancestors: string[]): boolean => {
      const deptMatch = dep.name.toLowerCase().includes(q)
      let childMatch = false
      for (const child of tree.childrenByParent.get(dep.id) ?? []) {
        if (visitDept(child, [...ancestors, dep.id])) childMatch = true
      }
      let userMatch = false
      if (allowUser) {
        for (const user of tree.directUsersByDept.get(dep.id) ?? []) {
          if (user.name.toLowerCase().includes(q) || (user.email ?? '').toLowerCase().includes(q)) {
            visibleUsers.add(user.id)
            userMatch = true
          }
        }
      }
      if (deptMatch || childMatch || userMatch) {
        visibleDepts.add(dep.id)
        for (const anc of ancestors) expandForMatch.add(anc)
        if (childMatch || userMatch) expandForMatch.add(dep.id)
        return true
      }
      return false
    }

    for (const rootDep of tree.childrenByParent.get('') ?? []) {
      visitDept(rootDep, [])
    }

    let showUnassigned = false
    if (allowUser) {
      for (const user of tree.unassignedUsers) {
        if (user.name.toLowerCase().includes(q) || (user.email ?? '').toLowerCase().includes(q)) {
          visibleUsers.add(user.id)
          showUnassigned = true
          expandForMatch.add(UNASSIGNED_KEY)
        }
      }
    }
    return { visibleDepts, visibleUsers, expandForMatch, showUnassigned }
  }

  const makeSpacer = (depth: number) => {
    const spacer = h('span', { class: 'org-picker-indent' })
    spacer.style.width = String(depth * 18) + 'px'
    return spacer
  }

  const makeToggle = (nodeKey: string, hasChildren: boolean, isExpanded: boolean) => {
    if (!hasChildren) return h('span', { class: 'org-picker-toggle-gap' })
    return h('button', {
      type: 'button',
      class: 'org-picker-toggle' + (isExpanded ? ' expanded' : ''),
      'aria-label': isExpanded ? t('收起') : t('展开'),
      onclick: (event: MouseEvent) => {
        event.stopPropagation()
        if (expanded.has(nodeKey)) expanded.delete(nodeKey); else expanded.add(nodeKey)
        renderTree()
      },
    }, icon('chevron'))
  }

  const makeIndicator = (checked: boolean) => {
    return h('span', { class: 'org-picker-check' + (mode === 'single' ? ' radio' : '') + (checked ? ' checked' : '') },
      checked && mode === 'multi' ? icon('check') : null)
  }

  const inheritedLabelForDept = (deptId: string, tenantChecked: boolean): string => {
    if (!showInheritance) return ''
    if (isSelected('department', deptId)) return ''
    if (tenantChecked) return t('随全员生效')
    for (const ancId of tree.ancestorIds(deptId)) {
      if (isSelected('department', ancId)) return t('继承自上级')
    }
    return ''
  }

  const inheritedLabelForUser = (user: ConsoleUserRecord, tenantChecked: boolean): string => {
    if (!showInheritance) return ''
    if (isSelected('user', user.id)) return ''
    if (tenantChecked) return t('随全员生效')
    if (user.department_id && tree.deptById.has(user.department_id)) {
      if (isSelected('department', user.department_id)) return t('随部门生效')
      for (const ancId of tree.ancestorIds(user.department_id)) {
        if (isSelected('department', ancId)) return t('继承自上级')
      }
    }
    return ''
  }

  const renderTree = () => {
    const q = query.trim().toLowerCase()
    const filter = buildFilter(q)
    const activeExpanded = filter ? filter.expandForMatch : expanded
    const tenantChecked = isSelected('tenant')
    const rows: HTMLElement[] = []

    if (allowNone && mode === 'single' && q === '') {
      const noneSelected = selectedMap.size === 0
      rows.push(h('div', {
        class: 'org-picker-row' + (noneSelected ? ' selected' : ''),
        role: 'treeitem',
        tabindex: '0',
        onclick: () => toggleItem('none'),
        onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleItem('none') } },
      },
      h('span', { class: 'org-picker-toggle-gap' }),
      makeIndicator(noneSelected),
      h('span', { class: 'org-picker-label muted' }, noneLabel)))
    }

    const renderUserRow = (user: ConsoleUserRecord, depth: number) => {
      if (filter && !filter.visibleUsers.has(user.id)) return
      const checked = isSelected('user', user.id)
      const inh = inheritedLabelForUser(user, tenantChecked)
      rows.push(h('div', {
        class: 'org-picker-row leaf' + (checked ? ' selected' : ''),
        role: 'treeitem',
        'aria-selected': checked ? 'true' : 'false',
        tabindex: '0',
        onclick: () => toggleItem('user', user.id),
        onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleItem('user', user.id) } },
      },
      makeSpacer(depth),
      h('span', { class: 'org-picker-toggle-gap' }),
      makeIndicator(checked),
      h('span', { class: 'avatar org-picker-avatar' }, initials(user.name)),
      h('span', { class: 'org-picker-label' }, user.name),
      user.email && h('span', { class: 'org-picker-sub' }, user.email),
      inh && h('span', { class: 'org-picker-tag' }, inh)))
    }

    const renderDeptRow = (dep: DepartmentRecord, depth: number) => {
      if (filter && !filter.visibleDepts.has(dep.id)) return
      const childDepts = (tree.childrenByParent.get(dep.id) ?? []).filter(child => !filter || filter.visibleDepts.has(child.id))
      const directUsers = allowUser ? (tree.directUsersByDept.get(dep.id) ?? []).filter(user => !filter || filter.visibleUsers.has(user.id)) : []
      const hasChildren = childDepts.length > 0 || directUsers.length > 0
      const isExpanded = activeExpanded.has(dep.id)
      const checked = isSelected('department', dep.id)
      const inh = inheritedLabelForDept(dep.id, tenantChecked)
      const count = hasUsers ? tree.totalUserCount(dep.id) : 0

      rows.push(h('div', {
        class: 'org-picker-row' + (checked ? ' selected' : '') + (!allowDepartment ? ' group-only' : ''),
        role: 'treeitem',
        'aria-expanded': hasChildren ? (isExpanded ? 'true' : 'false') : null,
        'aria-selected': allowDepartment ? (checked ? 'true' : 'false') : null,
        tabindex: '0',
        onclick: () => {
          if (allowDepartment) toggleItem('department', dep.id)
          else if (hasChildren) {
            if (expanded.has(dep.id)) expanded.delete(dep.id); else expanded.add(dep.id)
            renderTree()
          }
        },
        onkeydown: (event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            if (allowDepartment) toggleItem('department', dep.id)
            else if (hasChildren) {
              if (expanded.has(dep.id)) expanded.delete(dep.id); else expanded.add(dep.id)
              renderTree()
            }
          }
        },
      },
      makeSpacer(depth),
      makeToggle(dep.id, hasChildren, isExpanded),
      allowDepartment && makeIndicator(checked),
      icon('folder'),
      h('span', { class: 'org-picker-label' }, dep.name),
      inh && h('span', { class: 'org-picker-tag' }, inh),
      hasUsers && h('span', { class: 'org-picker-count' }, tf('{n} 人', { n: count }))))

      if (hasChildren && isExpanded) {
        for (const child of childDepts) renderDeptRow(child, depth + 1)
        const selectedUsers = directUsers.filter(u => isSelected('user', u.id))
        const unselectedUsers = directUsers.filter(u => !isSelected('user', u.id))
        const shownUsers = [...selectedUsers, ...unselectedUsers].slice(0, Math.max(MAX_INLINE_LEAVES, selectedUsers.length))
        for (const user of shownUsers) renderUserRow(user, depth + 1)
        if (directUsers.length > shownUsers.length) {
          rows.push(h('div', { class: 'org-picker-row group-only' },
            makeSpacer(depth + 1),
            h('span', { class: 'org-picker-label muted' }, tf('另有 {n} 人未展开，请输入更精确关键词', { n: directUsers.length - shownUsers.length }))))
        }
      }
    }

    const rootDepts = (tree.childrenByParent.get('') ?? []).filter(dep => !filter || filter.visibleDepts.has(dep.id))
    const unassignedVisible = allowUser ? tree.unassignedUsers.filter(user => !filter || filter.visibleUsers.has(user.id)) : []
    const humanTotalCount = tree.allUsers.filter(u => u.account_kind !== 'service').length
    const unassignedHumanCount = unassignedVisible.filter(u => u.account_kind !== 'service').length
    const rootHasChildren = rootDepts.length > 0 || unassignedVisible.length > 0
    const rootExpanded = activeExpanded.has(ROOT_KEY)

    if (allowTenant) {
      const tenantMatch = q === '' || t('全员').toLowerCase().includes(q) || displayOrg.toLowerCase().includes(q)
      if (tenantMatch || rootHasChildren) {
        rows.push(h('div', {
          class: 'org-picker-row root' + (tenantChecked ? ' selected' : ''),
          role: 'treeitem',
          'aria-expanded': rootHasChildren ? (rootExpanded ? 'true' : 'false') : null,
          'aria-selected': tenantChecked ? 'true' : 'false',
          tabindex: '0',
          onclick: () => toggleItem('tenant'),
          onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleItem('tenant') } },
        },
        makeToggle(ROOT_KEY, rootHasChildren, rootExpanded),
        makeIndicator(tenantChecked),
        icon('building'),
        h('span', { class: 'org-picker-label' }, t('全员')),
        h('span', { class: 'org-picker-sub' }, displayOrg),
        hasUsers && h('span', { class: 'org-picker-count' }, tf('{n} 人', { n: humanTotalCount }))))
      }
    } else if (q === '' || rootHasChildren) {
      rows.push(h('div', { class: 'org-picker-header' },
        icon('building'),
        h('span', { class: 'org-picker-header-title' }, displayOrg),
        hasUsers && h('span', { class: 'org-picker-count' }, tf('{n} 人', { n: humanTotalCount }))))
    }

    if (!allowTenant || rootExpanded) {
      const baseDepth = allowTenant ? 1 : 0
      for (const dep of rootDepts) renderDeptRow(dep, baseDepth)
      if (allowUser && unassignedVisible.length > 0 && (!filter || filter.showUnassigned)) {
        const isExpanded = activeExpanded.has(UNASSIGNED_KEY)
        rows.push(h('div', {
          class: 'org-picker-row group-only',
          role: 'treeitem',
          'aria-expanded': isExpanded ? 'true' : 'false',
          tabindex: '0',
          onclick: () => {
            if (expanded.has(UNASSIGNED_KEY)) expanded.delete(UNASSIGNED_KEY); else expanded.add(UNASSIGNED_KEY)
            renderTree()
          },
          onkeydown: (event: KeyboardEvent) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              if (expanded.has(UNASSIGNED_KEY)) expanded.delete(UNASSIGNED_KEY); else expanded.add(UNASSIGNED_KEY)
              renderTree()
            }
          },
        },
        makeSpacer(baseDepth),
        makeToggle(UNASSIGNED_KEY, true, isExpanded),
        icon('people'),
        h('span', { class: 'org-picker-label muted' }, t('未分配部门')),
        h('span', { class: 'org-picker-count' }, tf('{n} 人', { n: unassignedHumanCount }))))

        if (isExpanded) {
          const selectedUnassigned = unassignedVisible.filter(u => isSelected('user', u.id))
          const unselectedUnassigned = unassignedVisible.filter(u => !isSelected('user', u.id))
          const shownUnassigned = [...selectedUnassigned, ...unselectedUnassigned].slice(0, Math.max(MAX_INLINE_LEAVES, selectedUnassigned.length))
          for (const user of shownUnassigned) renderUserRow(user, baseDepth + 1)
          if (unassignedVisible.length > shownUnassigned.length) {
            rows.push(h('div', { class: 'org-picker-row group-only' },
              makeSpacer(baseDepth + 1),
              h('span', { class: 'org-picker-label muted' }, tf('另有 {n} 人未展开，请输入更精确关键词', { n: unassignedVisible.length - shownUnassigned.length }))))
          }
        }
      }
    }

    if (rows.length === 0) {
      treeHost.replaceChildren(h('div', { class: 'org-picker-empty' },
        allowUser ? t('没有匹配的部门或成员') : t('没有匹配的部门')))
      return
    }
    treeHost.replaceChildren(...rows)
  }

  const renderSelectedPane = () => {
    if (!selectedPaneHost) return
    const items = getSelectedList()
    const reach = tree.effectiveReach(items)

    const describeItem = (item: TargetRef) => {
      const key = targetKey(item)
      const extra = extraMap.get(key)
      if (item.type === 'tenant') {
        return { iconNode: icon('building'), label: t('全员'), sub: displayOrg, extraBadge: null as string | null }
      }
      if (item.type === 'department') {
        const dep = tree.deptById.get(item.id)
        if (!dep && extra) return { iconNode: icon('folder'), label: extra.label ?? item.id, sub: extra.sublabel ?? '', extraBadge: extra.badge ?? null }
        return { iconNode: icon('folder'), label: dep?.name ?? item.id, sub: tree.deptPath(item.id) || t('部门'), extraBadge: null }
      }
      const user = tree.userById.get(item.id)
      if (!user && extra) return { iconNode: icon('user'), label: extra.label ?? item.id, sub: extra.sublabel ?? '', extraBadge: extra.badge ?? null }
      const sub = user?.department_id && tree.deptById.has(user.department_id) ? tree.deptPath(user.department_id) : (user?.email ?? t('成员'))
      return {
        iconNode: h('span', { class: 'avatar org-picker-avatar' }, initials(user?.name ?? '?')),
        label: user?.name ?? item.id,
        sub,
        extraBadge: null,
      }
    }

    selectedPaneHost.replaceChildren(
      h('div', { class: 'org-picker-selected-head' },
        h('span', {}, tf('已选 {n} 项', { n: items.length })),
        items.length > 0 && button(t('清空'), {
          kind: 'ghost small',
          onclick: () => { selectedMap.clear(); render(); notify() },
        })),
      items.length === 0
        ? h('div', { class: 'org-picker-selected-empty' }, t('从左侧勾选全员、部门或具体成员'))
        : h('div', { class: 'org-picker-selected-list' }, items.map(item => {
          const info = describeItem(item)
          return h('div', { class: 'org-picker-selected-item' },
            info.iconNode,
            h('div', { class: 'org-picker-selected-meta' },
              h('div', { class: 'org-picker-selected-name' }, info.label, info.extraBadge && [' ', badge(info.extraBadge, 'warn plain')]),
              info.sub && h('div', { class: 'org-picker-selected-sub' }, info.sub)),
            button('', {
              kind: 'ghost icon-only small',
              iconName: 'x',
              title: t('移除'),
              onclick: () => { selectedMap.delete(targetKey(item)); render(); notify() },
            }))
        })),
      h('div', { class: 'org-picker-selected-foot' }, tf('预计覆盖 {n} 位在职成员', { n: reach })),
    )
  }

  const render = () => {
    renderTree()
    renderSelectedPane()
  }
  render()

  const searchPlaceholderText = searchPlaceholder ?? (allowUser ? t('搜索部门、成员姓名或邮箱') : t('搜索部门名称'))
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  const searchNode = h('div', { class: 'org-picker-search' },
    searchBox(searchPlaceholderText, (value) => {
      if (searchTimer !== null) clearTimeout(searchTimer)
      searchTimer = setTimeout(() => {
        searchTimer = null
        if (!treeHost.isConnected) return
        query = value
        renderTree()
      }, 200)
    }))

  const leftPane = h('div', { class: 'org-picker-pane' }, searchNode, treeHost)
  const rootClasses = ['org-picker', showSelectedPane ? 'split' : '', compact ? 'compact' : ''].filter(Boolean).join(' ')
  const element = h('div', { class: rootClasses }, leftPane, selectedPaneHost)

  return {
    element,
    getSelected: getSelectedList,
    setSelected: (items) => {
      applyInitialSelection(items)
      expandAncestorsForSelection()
      render()
    },
  }
}

let closeActiveFloatingMenu: (() => void) | null = null
const activeOrgPopovers = new Set<(restoreFocus?: boolean) => void>()

export function closeFloatingOverlays(): void {
  hideTooltip()
  if (closeActiveFloatingMenu) {
    closeActiveFloatingMenu()
    closeActiveFloatingMenu = null
  }
  for (const closePopover of [...activeOrgPopovers]) {
    closePopover(false)
  }
}

export type FloatingMenuItem =
  | 'divider'
  | { label: string; iconName?: string; danger?: boolean; onclick: () => void }

export function openFloatingMenu(anchorEl: HTMLElement, items: readonly FloatingMenuItem[]): () => void {
  if (closeActiveFloatingMenu) {
    closeActiveFloatingMenu()
    closeActiveFloatingMenu = null
  }

  const menu = h('div', { class: 'org-floating-menu', role: 'menu', popover: 'manual' }, items.map(item => {
    if (item === 'divider') return h('div', { class: 'org-floating-divider' })
    return h('button', {
      type: 'button',
      role: 'menuitem',
      class: item.danger ? 'danger' : null,
      onclick: () => { close(); item.onclick() },
    }, item.iconName ? icon(item.iconName) : null, item.label)
  }))

  document.body.append(menu)
  if (typeof menu.showPopover === 'function') menu.showPopover()
  const rect = anchorEl.getBoundingClientRect()
  const menuRect = menu.getBoundingClientRect()
  const left = Math.min(Math.max(8, rect.right - menuRect.width), window.innerWidth - menuRect.width - 8)
  const fitsBelow = rect.bottom + 4 + menuRect.height <= window.innerHeight - 8
  const top = fitsBelow ? rect.bottom + 4 : Math.max(8, rect.top - menuRect.height - 4)
  menu.style.left = String(left) + 'px'
  menu.style.top = String(top) + 'px'

  const close = () => {
    if (closeActiveFloatingMenu === close) closeActiveFloatingMenu = null
    if (typeof menu.hidePopover === 'function' && menu.matches(':popover-open')) menu.hidePopover()
    menu.remove()
    document.removeEventListener('pointerdown', onOutside, true)
    document.removeEventListener('keydown', onKey)
    window.removeEventListener('scroll', close, true)
    window.removeEventListener('resize', close)
  }
  const onOutside = (event: Event) => {
    const target = event.target instanceof Node ? event.target : null
    if (!menu.contains(target) && !anchorEl.contains(target)) close()
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') { close(); anchorEl.focus(); return }
    const menuItems = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    if (menuItems.length === 0) return
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const index = active ? menuItems.indexOf(active) : -1
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      menuItems[(index + 1) % menuItems.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      menuItems[(index <= 0 ? menuItems.length : index) - 1]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      menuItems[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      menuItems[menuItems.length - 1]?.focus()
    }
  }
  document.addEventListener('pointerdown', onOutside, true)
  document.addEventListener('keydown', onKey)
  window.addEventListener('scroll', close, true)
  window.addEventListener('resize', close)
  closeActiveFloatingMenu = close
  menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  return close
}

export interface OrgTreePopoverOptions {
  orgName?: string
  departments?: readonly DepartmentRecord[]
  users?: readonly ConsoleUserRecord[]
  value?: TargetRef | null
  onSelect: (picked: TargetRef | null) => void
  allowTenant?: boolean
  allowDepartment?: boolean
  allowUser?: boolean
  placeholder?: string
}

export function orgTreePopover({
  orgName,
  departments,
  users,
  value,
  onSelect,
  allowTenant = true,
  allowDepartment = true,
  allowUser = true,
  placeholder,
}: OrgTreePopoverOptions): HTMLButtonElement {
  const tree = buildOrgTree(departments, users, { onlyActive: false })
  let activeValue: TargetRef | null = value ?? (allowTenant ? { type: 'tenant', id: '' } : null)

  const resolveDisplay = (val: TargetRef | null) => {
    if (val?.type === 'department' && val.id) {
      return { label: tree.deptById.get(val.id)?.name ?? val.id, iconName: 'folder' }
    }
    if (val?.type === 'user' && val.id) {
      return { label: tree.userById.get(val.id)?.name ?? val.id, iconName: 'user' }
    }
    return { label: placeholder || t('全部组织'), iconName: allowTenant ? 'building' : 'user' }
  }
  const initial = resolveDisplay(activeValue)
  const labelNode = h('span', { class: 'org-filter-label' }, initial.label)
  const iconHost = h('span', { class: 'org-filter-icon' }, icon(initial.iconName))

  let popoverEl: HTMLDivElement | null = null
  let cleanup: (() => void) | null = null

  const close = (restoreFocus = false) => {
    activeOrgPopovers.delete(close)
    if (cleanup) { cleanup(); cleanup = null }
    if (popoverEl) {
      if (typeof popoverEl.hidePopover === 'function' && popoverEl.matches(':popover-open')) popoverEl.hidePopover()
      popoverEl.remove()
      popoverEl = null
    }
    trigger.setAttribute('aria-expanded', 'false')
    if (restoreFocus) trigger.focus()
  }

  const trigger = h('button', {
    type: 'button',
    class: 'btn org-filter-trigger',
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    onclick: () => {
      if (popoverEl) { close(false); return }
      closeFloatingOverlays()
      const picker = orgTreePicker({
        orgName,
        departments,
        users,
        mode: 'single',
        allowTenant,
        allowDepartment,
        allowUser,
        compact: true,
        selected: activeValue ? [activeValue] : [],
        onChange: (items) => {
          const picked = items[0] ?? (allowTenant ? { type: 'tenant', id: '' } : null)
          activeValue = picked
          const next = resolveDisplay(picked)
          labelNode.textContent = next.label
          iconHost.replaceChildren(icon(next.iconName))
          close(false)
          onSelect(picked)
        },
      })
      popoverEl = h('div', { class: 'org-popover', role: 'dialog', popover: 'manual', 'aria-label': t('按组织架构筛选') }, picker.element)
      document.body.append(popoverEl)
      if (typeof popoverEl.showPopover === 'function') popoverEl.showPopover()
      trigger.setAttribute('aria-expanded', 'true')
      activeOrgPopovers.add(close)

      const rect = trigger.getBoundingClientRect()
      const popRect = popoverEl.getBoundingClientRect()
      const left = Math.min(Math.max(8, rect.left), window.innerWidth - popRect.width - 8)
      const fitsBelow = rect.bottom + 6 + popRect.height <= window.innerHeight - 8
      const top = fitsBelow ? rect.bottom + 6 : Math.max(8, rect.top - popRect.height - 6)
      popoverEl.style.left = String(left) + 'px'
      popoverEl.style.top = String(top) + 'px'
      popoverEl.querySelector<HTMLInputElement>('input[type="search"]')?.focus()

      const onOutside = (event: Event) => {
        const target = event.target instanceof Node ? event.target : null
        if (popoverEl && !popoverEl.contains(target) && !trigger.contains(target)) close(false)
      }
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close(true)
        }
      }
      const onResize = () => close(false)
      document.addEventListener('pointerdown', onOutside, true)
      document.addEventListener('keydown', onKey)
      window.addEventListener('resize', onResize)
      cleanup = () => {
        document.removeEventListener('pointerdown', onOutside, true)
        document.removeEventListener('keydown', onKey)
        window.removeEventListener('resize', onResize)
      }
    },
  }, iconHost, labelNode)

  return trigger
}
