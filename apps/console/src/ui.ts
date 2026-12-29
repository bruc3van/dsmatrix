// Building blocks. Every node goes through h(): server data is never parsed as markup.
import { lang, t, tf } from './i18n.ts'
import { isAbortError } from './api.ts'
import type { AuditEventRecord } from './types.ts'

export type Child = Node | string | number | boolean | null | undefined | readonly Child[]

type EventHandler = ((event: Event) => void) | ((event: MouseEvent) => void) | ((event: KeyboardEvent) => void) | ((event: SubmitEvent) => void) | ((event: DragEvent) => void) | ((event: FocusEvent) => void) | ((event: ClipboardEvent) => void)

export interface ElementAttrs {
  [key: string]: string | number | boolean | null | undefined | EventHandler
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: ElementAttrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K]
export function h(tag: string, attrs?: ElementAttrs | null, ...children: Child[]): HTMLElement
export function h(tag: string, attrs: ElementAttrs | null = {}, ...children: Child[]): HTMLElement {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue
    if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2), value as EventListener)
    } else if (key === 'value' && ('value' in node)) {
      ;(node as HTMLInputElement).value = String(value)
    } else if (key === 'checked' && ('checked' in node)) {
      ;(node as HTMLInputElement).checked = Boolean(value)
    } else {
      node.setAttribute(key, value === true ? '' : String(value))
    }
  }
  append(node, children)
  return node
}

function tryParseUrl(raw: string): URL | null {
  try {
    return new URL(raw)
  } catch (_invalidUrl) {
    // Not a valid absolute URL.
    return null
  }
}

export function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!/^https?:\/\//i.test(trimmed)) return undefined
  const url = tryParseUrl(trimmed)
  if (url !== null && (url.protocol === 'http:' || url.protocol === 'https:')) return trimmed
  return undefined
}

function append(node: Element, children: readonly Child[]): void {
  for (const child of children) {
    if (Array.isArray(child)) {
      append(node, child)
      continue
    }
    if (child === null || child === undefined || child === false || child === true) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
}

// ---------- icons (24px grid, stroked) ----------
const PATHS: Record<string, readonly string[]> = {
  overview: ['M3 13h8V3H3z', 'M13 21h8V11h-8z', 'M3 21h8v-6H3z', 'M13 9h8V3h-8z'],
  people: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
  tree: ['M5 3v6', 'M5 9a2 2 0 1 0 0 0', 'M5 9v9h6', 'M5 13h6', 'M14 11h6v4h-6z', 'M14 16h6v4h-6z', 'M3 3h4v4H3z'],
  layers: ['M12 2 2 7l10 5 10-5-10-5z', 'm2 17 10 5 10-5', 'm2 12 10 5 10-5'],
  gateway: ['M4 7h16', 'M4 12h16', 'M4 17h16', 'M8 4v16', 'M16 4v16'],
  device: ['M3 5h18v11H3z', 'M8 20h8', 'M12 16v4'],
  shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 'm9 12 2 2 4-4'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3'],
  search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'm21 21-4.3-4.3'],
  plus: ['M12 5v14', 'M5 12h14'],
  x: ['M18 6 6 18', 'm6 6 12 12'],
  check: ['M20 6 9 17l-5-5'],
  checkCircle: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'm8.5 12.2 2.4 2.4 4.8-5'],
  xCircle: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'm9 9 6 6', 'm15 9-6 6'],
  warnCircle: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 8v4.5', 'M12 16h.01'],
  alert: ['M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z', 'M12 9v4', 'M12 17h.01'],
  info: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 16v-4', 'M12 8h.01'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm17 8-5-5-5 5', 'M12 3v12'],
  more: ['M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z', 'M19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z', 'M5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z'],
  chevron: ['m9 18 6-6-6-6'],
  down: ['m6 9 6 6 6-6'],
  history: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5', 'M12 7v5l4 2'],
  key: ['M21 2l-2 2', 'M15.5 7.5l3 3L22 7l-3-3', 'M11.4 12.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8z', 'm11.4 12.6 4.1-4.1'],
  logout: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'm16 17 5-5-5-5', 'M21 12H9'],
  copy: ['M9 9h11v11H9z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'],
  user: ['M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2', 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'],
  ban: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'm4.9 4.9 14.2 14.2'],
  refresh: ['M21 12a9 9 0 0 1-15 6.7L3 16', 'M3 21v-5h5', 'M3 12a9 9 0 0 1 15-6.7L21 8', 'M21 3v5h-5'],
  book: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'],
  chart: ['M3 3v18h18', 'M8 17v-4', 'M13 17V8', 'M18 17v-7'],
  cpu: ['M6 6h12v12H6z', 'M10 10h4v4h-4z', 'M9 2v4', 'M15 2v4', 'M9 18v4', 'M15 18v4', 'M2 9h4', 'M2 15h4', 'M18 9h4', 'M18 15h4'],
  store: ['M3 9l1.5-5h15L21 9', 'M3 9h18v2a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0z', 'M5 13v8h14v-8', 'M10 21v-5h4v5'],
  plug: ['M12 22v-5', 'M9 8V2', 'M15 8V2', 'M18 8v5a6 6 0 0 1-12 0V8z'],
  gauge: ['M3.5 18a10 10 0 1 1 17 0', 'm12 14 4-5', 'M12 14h.01'],
  building: ['M4 21h16', 'M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16', 'M10 9h4', 'M10 13h4', 'M10 17h4'],
  folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  folderOpen: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3z', 'M3 10h18l-1.5 8a2 2 0 0 1-2 1.6H6.5a2 2 0 0 1-2-1.6z'],
  file: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'],
  fileText: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h6'],
  image: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'm21 15-5-5L5 21'],
  code: ['m16 18 6-6-6-6', 'm8 6-6 6 6 6'],
  chevronsDown: ['m7 6 5 5 5-5', 'm7 13 5 5 5-5'],
  chevronsUp: ['m17 11-5-5-5 5', 'm17 18-5-5-5 5'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
  eyeOff: ['M17.94 17.94A10.94 10.94 0 0 1 12 19c-6.5 0-10-7-10-7a21.8 21.8 0 0 1 5.06-5.94', 'M9.9 4.24A10.94 10.94 0 0 1 12 5c6.5 0 10 7 10 7a21.8 21.8 0 0 1-3.16 4.19', 'M14.12 14.12a3 3 0 1 1-4.24-4.24', 'm2 2 20 20'],
  externalLink: ['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'M15 3h6v6', 'M10 14 21 3'],
  branding: ['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z', 'M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z'],
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
  sun: ['M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M12 2v2', 'M12 20v2', 'm4.93 4.93 1.41 1.41', 'm17.66 17.66 1.41 1.41', 'M2 12h2', 'M20 12h2', 'm6.34 17.66-1.41 1.41', 'm19.07 4.93-1.41 1.41'],
  moon: ['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'],
  bot: ['M12 8V4', 'M9 4h6', 'M5 10h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z', 'M9 14h.01', 'M15 14h.01', 'M9 17h6'],
  clock: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 6v6l4 2'],
  terminal: ['m4 17 6-6-6-6', 'M12 19h8'],
  play: ['m6 4 14 8-14 8V4z'],
  message: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
}

export function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('class', 'icon')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of PATHS[name] ?? []) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', d)
    path.setAttribute('vector-effect', 'non-scaling-stroke')
    svg.append(path)
  }
  return svg
}

// ---------- small pieces ----------
export function orgDisplayName(name: string | null | undefined): string {
  return lang === 'zh' && name === 'My Organisation' ? '我的组织' : (name || t('我的组织'))
}

export function badge(text: Child, tone = ''): HTMLSpanElement {
  return h('span', { class: 'badge ' + tone }, text)
}

export function initials(name: string | null | undefined): string {
  return (name ?? '?').trim().slice(0, 1).toUpperCase()
}

export interface ButtonOptions {
  kind?: string
  iconName?: string
  onclick?: (event: MouseEvent) => void
  disabled?: boolean
  title?: string
  type?: 'button' | 'submit' | 'reset'
  pressed?: boolean
  autofocus?: boolean
}

export function button(
  label: Child,
  { kind = '', iconName, onclick, disabled, title, type = 'button', pressed, autofocus = false }: ButtonOptions = {},
): HTMLButtonElement {
  return h('button', {
    class: 'btn ' + kind,
    type,
    onclick,
    disabled,
    ...(autofocus && { 'data-modal-autofocus': true }),
    ...(title && { 'aria-label': (typeof label === 'string' && label !== '' ? label : title), 'data-tooltip': title }),
    ...(pressed !== undefined && { 'aria-pressed': pressed ? 'true' : 'false' }),
  }, iconName ? icon(iconName) : null, label)
}

export interface SwitchControlOptions {
  checked?: boolean
  label?: string
  disabled?: boolean
  tooltip?: string
  onchange?: (next: boolean, event: MouseEvent, setState: (value: boolean) => void) => void
}

export function switchControl({ checked = false, label, disabled = false, tooltip, onchange }: SwitchControlOptions = {}): HTMLButtonElement {
  let state = Boolean(checked)
  const node = h('button', {
    type: 'button',
    role: 'switch',
    class: 'switch',
    'aria-checked': state ? 'true' : 'false',
    'aria-label': label,
    disabled,
    ...(tooltip && { 'data-tooltip': tooltip }),
    onclick: (event: MouseEvent) => {
      if (node.disabled || typeof onchange !== 'function') return
      onchange(!state, event, (next: boolean) => {
        state = Boolean(next)
        node.setAttribute('aria-checked', state ? 'true' : 'false')
      })
    },
  })
  return node
}

export interface SettingRowOptions {
  title?: Child
  description?: Child
  control?: Child
  controlText?: Child
  noDivider?: boolean
}

export function settingRow({ title, description, control, controlText, noDivider = false }: SettingRowOptions = {}): HTMLDivElement {
  return h('div', { class: 'setting-row' + (noDivider ? ' no-divider' : '') },
    h('div', { class: 'setting-row-main' },
      h('div', { class: 'setting-row-title' }, title),
      description && h('div', { class: 'setting-row-desc' }, description)),
    (control || controlText) && h('div', { class: 'setting-row-control' },
      controlText && h('span', { class: 'setting-row-state' }, controlText),
      control))
}

export interface CheckboxCardOptions {
  checked?: boolean
  title?: Child
  description?: Child
  disabled?: boolean
  onchange?: (checked: boolean, event: Event) => void
  name?: string
  value?: string
  type?: 'checkbox' | 'radio'
}

export function checkboxCard({ checked = false, title, description, disabled = false, onchange, name, value, type = 'checkbox' }: CheckboxCardOptions = {}): HTMLLabelElement {
  const input = h('input', {
    type,
    name,
    value,
    checked,
    disabled,
    onchange: (event: Event) => {
      const target = event.target as HTMLInputElement
      const card = target.closest('.check')
      if (type === 'radio' && name) {
        const scope = card?.closest('form, dialog, .checks, .panel, body') ?? document
        for (const el of scope.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${name}"]`)) {
          el.closest('.check')?.classList.toggle('on', el.checked)
        }
      } else {
        card?.classList.toggle('on', target.checked)
      }
      if (typeof onchange === 'function') onchange(target.checked, event)
    },
  })
  return h('label', { class: 'check' + (checked ? ' on' : '') },
    input,
    h('div', {},
      h('div', { class: 'check-title' }, title),
      description && h('div', { class: 'check-desc' }, description)))
}

export interface PillOptions {
  active?: boolean
  disabled?: boolean
  onclick?: (event: MouseEvent) => void
  title?: string
}

export function pill(label: Child, { active = false, disabled = false, onclick, title }: PillOptions = {}): HTMLButtonElement {
  return h('button', {
    type: 'button',
    class: 'pill' + (active ? ' active' : ''),
    'aria-pressed': active ? 'true' : 'false',
    disabled,
    ...(title && { 'data-tooltip': title }),
    onclick,
  }, label)
}

export function skeletonList(rows = 3): HTMLDivElement {
  return h('div', { class: 'skeleton-list', role: 'status', 'aria-label': t('正在加载') },
    Array.from({ length: rows }, () => h('div', { class: 'skeleton-row' },
      h('div', { class: 'skeleton-bar title' }),
      h('div', { class: 'skeleton-bar desc' }))))
}

export function spinner(label?: string): HTMLSpanElement {
  return h('span', { class: 'spinner', role: 'status', 'aria-label': label || t('正在加载') })
}

export function pageHead({ title, actions = [], badges = [] }: { title: Child; actions?: Child[]; badges?: Child[] }): HTMLDivElement {
  return h('div', { class: 'page-head' },
    h('div', {}, h('div', { class: 'title-line' }, h('h1', {}, title), badges)),
    actions.length > 0 && h('div', { class: 'actions' }, actions))
}

export function panel({
  title,
  description,
  actions = [],
  body,
  flush = false,
  bare = false,
  foot,
}: {
  title?: Child
  description?: Child
  actions?: Child[]
  body: Child
  flush?: boolean
  bare?: boolean
  foot?: Child
}): HTMLElement {
  const isGridBody = bare || (body instanceof HTMLElement && body.classList.contains('resource-grid'))
  return h('section', { class: 'panel' + (isGridBody ? ' panel-bare' : '') },
    title && h('header', { class: 'panel-head' }, h('div', {}, h('h2', {}, title), description && h('p', {}, description)), actions.length > 0 && h('div', { class: 'actions' }, actions)),
    h('div', { class: 'panel-body' + (flush ? ' flush' : '') }, body),
    foot && h('footer', { class: 'panel-foot' }, foot))
}

export function empty({ iconName = 'info', title, text, action }: { iconName?: string; title: Child; text?: Child; action?: Child }): HTMLDivElement {
  return h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, icon(iconName)), h('p', { class: 'empty-title' }, title), text && h('p', { class: 'empty-text' }, text), action)
}

export function readOnlyBanner(text: Child, action: Child = null): HTMLDivElement {
  return h('div', { class: 'callout info readonly-banner' },
    icon('info'),
    h('div', { class: 'readonly-banner-body' },
      h('span', {}, text),
      action))
}

export interface SegmentedItem {
  id: string
  label: Child
  count?: number
  href?: string
  disabled?: boolean
  onclick?: (id: string) => void
}

export function segmentedControl(
  items: readonly SegmentedItem[],
  active: string,
  { small = false, ariaLabel, onchange }: { small?: boolean; ariaLabel?: string; onchange?: (id: string) => void } = {},
): HTMLDivElement {
  return h('div', { class: 'segmented' + (small ? ' small' : ''), role: 'group', 'aria-label': ariaLabel || t('视图切换') },
    items.map(item => {
      const isActive = item.id === active
      const badgeNode = item.count !== undefined && Number(item.count) > 0
        ? h('span', { class: 'badge warn plain seg-count' }, String(item.count))
        : null
      if (item.href) {
        return h('a', {
          href: item.href,
          class: isActive ? 'active' : null,
          'aria-current': isActive ? 'page' : null,
        }, item.label, badgeNode)
      }
      return h('button', {
        type: 'button',
        class: isActive ? 'active' : null,
        'aria-pressed': isActive ? 'true' : 'false',
        disabled: item.disabled === true,
        onclick: () => {
          if (item.disabled === true || isActive) return
          if (typeof item.onclick === 'function') item.onclick(item.id)
          else if (typeof onchange === 'function') onchange(item.id)
        },
      }, item.label, badgeNode)
    }))
}

export function extensionNavTabs(active: string, counts: Record<string, number> = {}): HTMLElement {
  const pendingSkills = Number(counts.skillPendingSubmissions ?? 0)
  return tabs([
    { id: 'skills', label: t('Skill 库'), href: '#/skills', warnCount: pendingSkills },
    { id: 'mcps', label: t('MCP 库'), href: '#/mcps' },
    { id: 'market', label: t('插件市场'), href: '#/market' },
  ], active)
}

export function deviceNavTabs(active: 'devices' | 'workspaces' | 'distribution' | 'updates'): HTMLElement {
  return tabs([
    { id: 'devices', label: t('已接入设备'), href: '#/devices' },
    { id: 'workspaces', label: t('云端工作区'), href: '#/workspaces' },
    { id: 'distribution', label: t('员工接入'), href: '#/distribution' },
    { id: 'updates', label: t('客户端与运行时'), href: '#/updates' },
  ], active)
}

export function automationNavTabs(active: 'schedules' | 'runs' | 'approvals', counts: Record<string, number> = {}): HTMLElement {
  const pendingApprovals = Number(counts.pendingApprovals ?? 0)
  return tabs([
    { id: 'schedules', label: t('定时任务'), href: '#/schedules' },
    { id: 'runs', label: t('运行记录'), href: '#/runs' },
    { id: 'approvals', label: t('审批与接管'), href: '#/approvals', warnCount: pendingApprovals },
  ], active)
}

export function executionResourcesNavTabs(active: 'runners' | 'service-accounts'): HTMLElement {
  return tabs([
    { id: 'runners', label: t('执行节点'), href: '#/runners' },
    { id: 'service-accounts', label: t('服务账号'), href: '#/service-accounts' },
  ], active)
}

export function usageNavTabs(active: 'usage' | 'mcp' | 'quotas', alertCount = 0): HTMLElement {
  return tabs([
    { id: 'usage', label: t('模型用量'), href: '#/usage' },
    { id: 'mcp', label: t('MCP 用量'), href: '#/usage/mcp' },
    { id: 'quotas', label: t('额度管控'), href: '#/quotas', warnCount: alertCount },
  ], active)
}

export function saveBar({
  message,
  noteInput,
  onDiscard,
  onSave,
  discardLabel,
  saveLabel,
  disabled = false,
}: {
  message?: string
  noteInput?: Child
  onDiscard?: () => void
  onSave?: (buttonEl: HTMLButtonElement) => void
  discardLabel?: string
  saveLabel?: string
  disabled?: boolean
}): HTMLDivElement {
  const saveBtn = button(saveLabel || t('保存更改'), {
    kind: 'primary',
    disabled,
    onclick: (event) => onSave?.(event.currentTarget as HTMLButtonElement),
  })
  const discardBtn = onDiscard ? button(discardLabel || t('放弃修改'), { onclick: () => onDiscard() }) : null
  return h('div', { class: 'savebar', role: 'region', 'aria-label': t('保存更改') },
    h('span', { class: 'savebar-dot', 'aria-hidden': 'true' }),
    h('span', { class: 'savebar-msg' }, message || t('有未保存的修改')),
    h('div', { class: 'spacer' }),
    noteInput,
    discardBtn,
    saveBtn)
}

export function auditEventDrawer(
  event: AuditEventRecord,
  { title, actor, targetLabel, sourceLabel, showAuditLink = false }: {
    title?: string
    actor?: string
    targetLabel?: string
    sourceLabel?: string
    showAuditLink?: boolean
  } = {},
): Promise<unknown> {
  return openDialog({
    title: title || event.action,
    drawer: true,
    build: (close) => ({
      body: [
        h('dl', { class: 'props' },
          h('dt', {}, t('时间')), h('dd', {}, absolute(event.at)),
          h('dt', {}, t('操作人')), h('dd', {}, actor || event.actorId || '—'),
          sourceLabel ? [h('dt', {}, t('来源')), h('dd', {}, sourceLabel)] : null,
          targetLabel ? [h('dt', {}, t('对象')), h('dd', {}, targetLabel)] : null,
          event.ip ? [h('dt', {}, t('IP 地址')), h('dd', { class: 'mono' }, event.ip)] : null,
          event.seq !== undefined ? [h('dt', {}, t('序号')), h('dd', { class: 'num' }, '#' + String(event.seq))] : null,
          event.hash ? [h('dt', {}, t('记录校验值')), h('dd', { class: 'mono' }, event.hash)] : null),
        event.detail !== undefined ? h('details', { class: 'details-box', open: true },
          h('summary', {}, t('变更详情')),
          h('pre', { class: 'code' }, JSON.stringify(event.detail, null, 2))) : null,
      ].filter(Boolean),
      actions: [
        showAuditLink ? h('a', { class: 'btn ghost', href: '#/audit', onclick: () => close(undefined) }, t('查看审计日志')) : null,
        button(t('关闭'), { autofocus: true, onclick: () => close(undefined) }),
      ].filter(Boolean),
    }),
  })
}

export function callout(tone: string, text: Child): HTMLDivElement {
  return h('div', { class: 'callout ' + tone }, icon(tone === 'bad' || tone === 'warn' ? 'alert' : tone === 'ok' ? 'check' : 'info'), h('div', {}, text))
}

let fieldSerial = 0
export function field(label: Child, control: Child, help?: Child, error?: Child): HTMLDivElement {
  let target: string | null = null
  if (control instanceof HTMLElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(control.tagName)) {
    if (control.id === '') control.id = 'field-' + String(fieldSerial += 1)
    target = control.id
  }
  const labelNode = target !== null ? h('label', { for: target }, label) : h('div', { class: 'label' }, label)
  const errorNode = error instanceof Node ? error : error ? h('div', { class: 'error', role: 'alert' }, error) : null
  return h('div', { class: 'field' }, labelNode, control, help && h('div', { class: 'help' }, help), errorNode)
}

export function setFieldError(control: Element | null | undefined, errorNode: Element | null | undefined, message: string): boolean {
  if (errorNode) errorNode.textContent = message || ''
  if (control instanceof HTMLElement) {
    if (message) control.setAttribute('aria-invalid', 'true')
    else control.removeAttribute('aria-invalid')
  }
  return Boolean(message)
}

export interface TabItem {
  id: string
  label: Child
  href: string
  count?: number | string
  warnCount?: number
  dirty?: boolean
}

export function tabs(items: readonly TabItem[], active: string): HTMLElement {
  return h('nav', { class: 'tabs', 'aria-label': t('分栏导航') },
    items.map(item => h('a', { href: item.href, class: item.id === active ? 'active' : null, 'aria-current': item.id === active ? 'page' : null },
      item.label,
      item.count !== undefined && h('span', { class: 'count' }, item.count),
      Number(item.warnCount ?? 0) > 0 && h('span', { class: 'badge warn plain tab-warn-count' }, String(item.warnCount)),
      item.dirty && h('span', { class: 'dot', 'data-tooltip': t('有未保存的修改') }))))
}

export interface TableColumn<T> {
  label: Child
  cell: (row: T) => Child
  className?: string
}

export function tableRow<T>(columns: readonly TableColumn<T>[], row: T, { onRow }: { onRow?: (row: T) => void } = {}): HTMLTableRowElement {
  return h('tr', {
    class: onRow ? 'clickable' : null,
    tabindex: onRow ? '0' : null,
    onclick: onRow ? (event: MouseEvent) => { if (!(event.target as Element | null)?.closest('button, a, select, input')) onRow(row) } : null,
    onkeydown: onRow ? (event: KeyboardEvent) => { if (event.key === 'Enter' && !(event.target as Element | null)?.closest('button, a, select, input')) onRow(row) } : null,
  }, columns.map(column => h('td', { class: column.className ?? null }, column.cell(row))))
}

export function table<T>(
  columns: readonly TableColumn<T>[],
  rows: readonly T[],
  { onRow, emptyState }: { onRow?: (row: T) => void; emptyState?: Child } = {},
): Child {
  if (rows.length === 0 && emptyState) return emptyState
  return h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
    h('thead', {}, h('tr', {}, columns.map(column => h('th', { class: column.className ?? null }, column.label)))),
    h('tbody', {}, rows.map(row => tableRow(columns, row, { onRow })))))
}

export function cardGrid<T>(rows: readonly T[], renderCard: (row: T) => Child, { emptyState }: { emptyState?: Child } = {}): Child {
  if (rows.length === 0 && emptyState) return emptyState
  return h('div', { class: 'resource-grid' }, rows.map(renderCard))
}

export interface ResourceCardMetaItem {
  label: Child
  value: Child
  wide?: boolean
  mono?: boolean
}

export function resourceCard({
  leading,
  title,
  titleExtras = [],
  subtitle,
  description,
  meta = [],
  actions = [],
  onclick,
}: {
  leading?: Child
  title: Child
  titleExtras?: Child[]
  subtitle?: Child
  description?: Child
  meta?: readonly ResourceCardMetaItem[]
  actions?: readonly Child[]
  onclick?: () => void
}): HTMLElement {
  const clickable = typeof onclick === 'function'
  const ignoreAction = (event: MouseEvent) => (event.target as Element | null)?.closest('button, a, select, input')
  const titleNode = clickable
    ? h('button', { type: 'button', class: 'resource-card-title-btn', onclick: () => onclick() }, title)
    : h('span', { class: 'resource-card-title' }, title)
  return h('article', {
    class: 'resource-card' + (clickable ? ' clickable' : ''),
    onclick: clickable ? (event: MouseEvent) => { if (!ignoreAction(event)) onclick() } : null,
  },
  h('div', { class: 'resource-card-head' },
    leading,
    h('div', { class: 'resource-card-heading' },
      h('div', { class: 'resource-card-title-line' }, titleNode, titleExtras),
      subtitle && h('div', { class: 'resource-card-subtitle' }, subtitle)),
    clickable && h('span', { class: 'resource-card-open', 'aria-hidden': 'true' }, icon('chevron'))),
  description && h('div', { class: 'resource-card-desc' }, description),
  meta.length > 0 && h('dl', { class: 'resource-card-meta' }, meta.map(item => h('div', { class: 'resource-meta' + (item.wide ? ' wide' : '') },
    h('dt', {}, item.label),
    h('dd', { class: item.mono ? 'mono' : null }, item.value)))),
  actions.length > 0 && h('div', { class: 'resource-card-foot' }, h('div', { class: 'row-actions' }, actions)))
}

export function searchBox(placeholder: string, oninput: (value: string) => void, value = ''): HTMLDivElement {
  return h('div', { class: 'search' }, icon('search'), h('input', {
    type: 'search',
    placeholder,
    value,
    oninput: (event: Event) => oninput((event.target as HTMLInputElement).value),
    'aria-label': placeholder,
  }))
}

export function passwordInputWrap(input: HTMLInputElement): HTMLDivElement {
  let visible = false
  const toggle = h('button', {
    type: 'button',
    class: 'password-toggle',
    'aria-label': t('显示密码'),
    'aria-pressed': 'false',
    onclick: () => {
      visible = !visible
      input.type = visible ? 'text' : 'password'
      toggle.setAttribute('aria-pressed', visible ? 'true' : 'false')
      toggle.setAttribute('aria-label', visible ? t('隐藏密码') : t('显示密码'))
      toggle.replaceChildren(icon(visible ? 'eyeOff' : 'eye'))
    },
  }, icon('eye'))
  return h('div', { class: 'password-field' }, input, toggle)
}

export function select(
  options: readonly [string, string][],
  value: string,
  onchange: (value: string) => void,
  label?: string,
  className?: string,
): HTMLSelectElement {
  return h('select', { class: className || null, onchange: (event: Event) => onchange((event.target as HTMLSelectElement).value), 'aria-label': label },
    h('button', {}, h('selectedcontent')),
    options.map(([optionValue, text]) => h('option', { value: optionValue, selected: optionValue === value ? true : null }, text)))
}

// ---------- time ----------
const dateLocale = () => (lang === 'en' ? 'en-US' : 'zh-CN')
const dateFormatters = new Map<string, Intl.DateTimeFormat>()
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>()
const timestampFormatters = new Map<string, Intl.DateTimeFormat>()

function getDateFormatter(locale: string): Intl.DateTimeFormat {
  let fmt = dateFormatters.get(locale)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat(locale)
    dateFormatters.set(locale, fmt)
  }
  return fmt
}

function getDateTimeFormatter(locale: string): Intl.DateTimeFormat {
  let fmt = dateTimeFormatters.get(locale)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    dateTimeFormatters.set(locale, fmt)
  }
  return fmt
}

function getTimestampFormatter(timeZone?: string): Intl.DateTimeFormat {
  const key = timeZone || ''
  let fmt = timestampFormatters.get(key)
  if (fmt !== undefined) return fmt
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }
  try {
    fmt = new Intl.DateTimeFormat('en-US', key ? { ...options, timeZone: key } : options)
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', options)
  }
  timestampFormatters.set(key, fmt)
  return fmt
}

export function relative(ms: number | null | undefined): string {
  if (!ms) return t('从未')
  const seconds = Math.round((Date.now() - ms) / 1000)
  if (seconds < 60) return t('刚刚')
  if (seconds < 3600) return tf('{n} 分钟前', { n: Math.floor(seconds / 60) })
  if (seconds < 86_400) return tf('{n} 小时前', { n: Math.floor(seconds / 3600) })
  if (seconds < 86_400 * 30) return tf('{n} 天前', { n: Math.floor(seconds / 86_400) })
  return getDateFormatter(dateLocale()).format(new Date(ms))
}

export function absolute(ms: number | null | undefined): string {
  return ms ? getDateTimeFormatter(dateLocale()).format(new Date(ms)) : '—'
}

function toEpochMs(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'string' && !/^\d+$/u.test(value.trim())) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : null
}

export function timestamp(ms: number | string | null | undefined, timeZone?: string): string {
  const num = toEpochMs(ms)
  if (num === null) return '—'
  const date = new Date(num)
  if (Number.isNaN(date.getTime())) return '—'
  const parts = getTimestampFormatter(timeZone).formatToParts(date)
  const byType = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${byType.year ?? ''}-${byType.month ?? ''}-${byType.day ?? ''} ${byType.hour ?? ''}:${byType.minute ?? ''}:${byType.second ?? ''}`
}

export function timeCell(ms: number | null | undefined): HTMLSpanElement {
  return h('span', { 'data-tooltip': absolute(ms) }, relative(ms))
}

export function timestampCell(ms: number | string | null | undefined, timeZone?: string): HTMLElement {
  const num = toEpochMs(ms)
  if (num === null) return h('span', { class: 'faint' }, '—')
  const date = new Date(num)
  if (Number.isNaN(date.getTime())) return h('span', { class: 'faint' }, '—')
  const exact = timestamp(num, timeZone)
  const tip = date.toISOString() + (timeZone ? ' (' + timeZone + ')' : '')
  return h('div', { 'data-tooltip': tip },
    h('div', { class: 'cell-title num' }, exact),
    h('div', { class: 'cell-sub' }, relative(num)))
}

// ---------- toast ----------
const TOAST_TONES: Record<string, { className: string; icon: string; role: string }> = {
  ok: { className: 'ok', icon: 'checkCircle', role: 'status' },
  bad: { className: 'bad', icon: 'xCircle', role: 'alert' },
  warn: { className: 'warn', icon: 'warnCircle', role: 'status' },
  info: { className: 'info', icon: 'info', role: 'status' },
}

export interface ToastAction {
  label: string
  href?: string
  onclick?: () => void
}

let toastHost: HTMLDivElement | undefined
export function toast(message: string, tone = '', action: ToastAction | null = null): void {
  toastHost ??= document.body.appendChild(h('div', { class: 'toasts', 'aria-live': 'polite', popover: 'manual' }))
  const meta = TOAST_TONES[tone] ?? TOAST_TONES.ok
  let node: HTMLDivElement | null = null
  const dismiss = () => {
    if (!node) return
    clearTimeout(timer)
    node.remove()
    node = null
    if (toastHost && toastHost.childElementCount === 0 && typeof toastHost.hidePopover === 'function' && toastHost.matches(':popover-open')) {
      toastHost.hidePopover()
    }
  }
  const actionNode = action
    ? (action.href
      ? h('a', { class: 'toast-action', href: action.href, onclick: dismiss }, action.label)
      : h('button', { type: 'button', class: 'toast-action', onclick: () => { dismiss(); action.onclick?.() } }, action.label))
    : null
  node = h('div', { class: 'toast ' + (meta?.className ?? 'ok'), role: meta?.role ?? 'status' },
    h('span', { class: 'toast-icon' }, icon(meta?.icon ?? 'checkCircle')),
    h('div', { class: 'toast-body' },
      h('div', { class: 'toast-msg' }, message),
      actionNode && h('div', { class: 'toast-actions' }, actionNode)),
    h('button', { type: 'button', class: 'toast-close', 'aria-label': t('关闭'), onclick: dismiss }, icon('x')))
  toastHost.append(node)
  raiseToasts()
  const timer = setTimeout(dismiss, tone === 'bad' ? 7000 : action ? 6000 : 4000)
}

function raiseToasts(): void {
  if (toastHost === undefined || toastHost.childElementCount === 0 || typeof toastHost.showPopover !== 'function') return
  if (toastHost.matches(':popover-open')) toastHost.hidePopover()
  toastHost.showPopover()
}

// ---------- dialogs ----------
interface DialogEntry {
  keepOnRoute: boolean
  close: (value?: unknown) => void
}

const openDialogs = new Set<DialogEntry>()

export function hasOpenDialog(): boolean {
  return openDialogs.size > 0
}

export function closeAllDialogs({ includeLeaveGuard = false }: { includeLeaveGuard?: boolean } = {}): void {
  for (const entry of [...openDialogs]) {
    if (!includeLeaveGuard && entry.keepOnRoute) continue
    entry.close(undefined)
  }
}

export interface DialogBuildResult {
  body: Child
  actions?: Child[]
  onMount?: () => void
}

export interface OpenDialogOptions<T = unknown> {
  title: string
  compact?: boolean
  wide?: boolean
  drawer?: boolean
  tone?: string
  keepOnRoute?: boolean
  isDirty?: () => boolean
  build: (close: (value?: T) => void) => DialogBuildResult
}

export function openDialog<T = unknown>({
  title,
  compact = false,
  wide = false,
  drawer = false,
  tone,
  keepOnRoute = false,
  isDirty,
  build,
}: OpenDialogOptions<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const classes = [compact ? 'compact' : '', wide ? 'wide' : '', drawer ? 'drawer' : ''].filter(Boolean).join(' ')
    const dialog = h('dialog', { class: classes || null, 'aria-label': title })
    let dialogState: 'open' | 'confirming-dismiss' | 'closed' = 'open'
    const close = (value?: T) => {
      if (dialogState === 'closed') return
      dialogState = 'closed'
      openDialogs.delete(entry)
      hideTooltip()
      dialog.close()
      dialog.remove()
      if (opener && opener.isConnected && document.activeElement === document.body) {
        opener.focus()
      }
      resolve(value)
    }
    const entry: DialogEntry = {
      keepOnRoute,
      close: (val) => close(val as T | undefined),
    }
    openDialogs.add(entry)
    const dismiss = () => {
      if (dialogState !== 'open') return
      let dirty = false
      try { dirty = typeof isDirty === 'function' && Boolean(isDirty()) } catch { dirty = false }
      if (!dirty) { close(undefined); return }
      dialogState = 'confirming-dismiss'
      void confirmAction({
        title: t('放弃未保存的修改？'),
        text: t('当前内容尚未保存，关闭后修改将会丢失'),
        confirmLabel: t('放弃修改'),
      }).then((confirmed) => {
        if (dialogState !== 'confirming-dismiss') return
        if (confirmed) {
          close(undefined)
        } else {
          dialogState = 'open'
        }
      })
    }
    const { body, actions = [], onMount } = build(close)
    const headTitle = tone === 'warning'
      ? h('h2', { class: 'dialog-title-warn' }, h('span', { class: 'dialog-warn-icon', 'aria-hidden': 'true' }, icon('alert')), h('span', {}, title))
      : h('h2', {}, title)
    append(dialog, [
      h('header', { class: 'dialog-head' }, headTitle, button('', { kind: 'ghost icon-only', iconName: 'x', title: t('关闭'), onclick: dismiss })),
      h('div', { class: 'dialog-body' }, body),
      actions.length > 0 && h('footer', { class: 'dialog-foot' }, actions),
    ])
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); dismiss() })
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dismiss() })
    document.body.append(dialog)
    dialog.showModal()
    const focusTarget = dialog.querySelector<HTMLElement>('[data-modal-autofocus]')
      ?? dialog.querySelector<HTMLElement>('.dialog-body input:not([type=hidden]):not([type=checkbox]):not([type=radio]), .dialog-body textarea, .dialog-body select:not(:disabled)')
    focusTarget?.focus()
    raiseToasts()
    if (typeof onMount === 'function') onMount()
  })
}

export function confirmAction({
  title,
  text,
  confirmLabel,
  typeToConfirm,
  danger = true,
  keepOnRoute = false,
}: {
  title: string
  text: Child
  confirmLabel: string
  typeToConfirm?: string
  danger?: boolean
  keepOnRoute?: boolean
}): Promise<boolean> {
  return openDialog<boolean>({
    title,
    compact: true,
    tone: danger ? 'warning' : undefined,
    keepOnRoute,
    build: (close) => {
      const confirmButton = button(confirmLabel, {
        kind: danger ? 'danger-outline' : 'primary',
        disabled: typeToConfirm !== undefined,
        onclick: () => close(true),
      })
      const input = typeToConfirm === undefined ? null : h('input', {
        autocomplete: 'off',
        'data-modal-autofocus': true,
        'aria-label': tf('输入 {text} 确认', { text: typeToConfirm }),
        oninput: (event: Event) => { confirmButton.disabled = (event.target as HTMLInputElement).value.trim() !== typeToConfirm },
        onkeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' && !confirmButton.disabled) { event.preventDefault(); close(true) } },
      })
      return {
        body: [h('p', { class: 'muted' }, text), input && field(tf('输入「{text}」确认', { text: typeToConfirm }), input)],
        actions: [button(t('取消'), { autofocus: input === null, onclick: () => close(false) }), confirmButton],
      }
    },
  }).then(Boolean)
}

// ---------- global tooltip ----------
let tooltipEl: HTMLDivElement | undefined
let tooltipAnchor: Element | null = null
let tooltipBound = false

export function hideTooltip(): void {
  tooltipAnchor = null
  if (!tooltipEl) return
  if (typeof tooltipEl.hidePopover === 'function' && tooltipEl.matches(':popover-open')) tooltipEl.hidePopover()
  tooltipEl.classList.remove('open')
}

function showTooltip(anchor: Element | null): void {
  if (!anchor?.isConnected) { hideTooltip(); return }
  const text = anchor.getAttribute('data-tooltip')
  if (!text) { hideTooltip(); return }
  if (anchor === tooltipAnchor && tooltipEl?.classList.contains('open')) return
  tooltipEl ??= document.body.appendChild(h('div', { class: 'tooltip', role: 'tooltip', popover: 'manual' }))
  tooltipAnchor = anchor
  tooltipEl.textContent = text
  tooltipEl.style.left = '0px'
  tooltipEl.style.top = '0px'
  if (typeof tooltipEl.showPopover === 'function') {
    if (tooltipEl.matches(':popover-open')) tooltipEl.hidePopover()
    tooltipEl.showPopover()
  }
  tooltipEl.classList.add('open')
  const rect = anchor.getBoundingClientRect()
  const tipRect = tooltipEl.getBoundingClientRect()
  const margin = 12
  const left = Math.min(Math.max(margin, rect.left + (rect.width - tipRect.width) / 2), window.innerWidth - tipRect.width - margin)
  const above = rect.top - tipRect.height - 6
  const top = above >= margin ? above : Math.min(window.innerHeight - tipRect.height - margin, rect.bottom + 6)
  tooltipEl.style.left = String(Math.round(left)) + 'px'
  tooltipEl.style.top = String(Math.round(Math.max(margin, top))) + 'px'
}

function initTooltips(): void {
  if (tooltipBound || typeof document === 'undefined' || typeof window === 'undefined') return
  tooltipBound = true
  const canHover = () => typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover)').matches
  document.addEventListener('pointerover', (event) => {
    if (!canHover() || event.pointerType === 'touch') return
    const target = event.target instanceof Element ? event.target.closest('[data-tooltip]') : null
    if (target) showTooltip(target)
  })
  document.addEventListener('pointerout', (event) => {
    if (!tooltipAnchor) return
    const target = event.target instanceof Element ? event.target.closest('[data-tooltip]') : null
    const related = event.relatedTarget instanceof Node ? event.relatedTarget : null
    if (target && target === tooltipAnchor && !target.contains(related)) hideTooltip()
  })
  document.addEventListener('focusin', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-tooltip]') : null
    if (target && target.matches(':focus-visible')) showTooltip(target)
  })
  document.addEventListener('focusout', () => hideTooltip())
  document.addEventListener('pointerdown', () => hideTooltip(), true)
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') hideTooltip()
  })
  window.addEventListener('scroll', () => hideTooltip(), true)
  window.addEventListener('resize', () => hideTooltip())
}

initTooltips()

export async function busy<T>(buttonNode: HTMLButtonElement | null | undefined, run: () => Promise<T>): Promise<T | undefined> {
  if (buttonNode) { hideTooltip(); buttonNode.disabled = true; buttonNode.classList.add('busy') }
  try {
    return await run()
  } catch (error) {
    if (isAbortError(error)) return undefined
    toast(error instanceof Error ? error.message : String(error), 'bad')
    return undefined
  } finally {
    if (buttonNode) { buttonNode.disabled = false; buttonNode.classList.remove('busy') }
  }
}

export function copyButton(text: string, opts: { iconOnly?: boolean } = {}): HTMLButtonElement {
  const iconOnly = opts.iconOnly === true
  const config = iconOnly
    ? { kind: 'small ghost icon-only', iconName: 'copy', title: t('复制') }
    : { kind: 'small', iconName: 'copy' }
  return button(iconOnly ? '' : t('复制'), {
    ...config,
    onclick: () => {
      void (async () => {
        try {
          if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('clipboard unavailable')
          await navigator.clipboard.writeText(text)
          toast(t('已复制'))
        } catch {
          toast(t('无法自动复制，请手动选中文本后复制'), 'bad')
        }
      })()
    },
  })
}

export type DiffOp = ['same' | 'del' | 'add', string]

export function diffLines(before: string, after: string): DiffOp[] {
  const a = before.split('\n')
  const b = after.split('\n')
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
  let endA = a.length
  let endB = b.length
  while (endA > prefix && endB > prefix && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1 }

  const middleA = a.slice(prefix, endA)
  const middleB = b.slice(prefix, endB)
  const changed: DiffOp[] = []
  const width = middleB.length + 1
  const cells = (middleA.length + 1) * width
  if (cells <= 4_000_000) {
    const dp = new Int32Array(cells)
    for (let i = middleA.length - 1; i >= 0; i -= 1) {
      for (let j = middleB.length - 1; j >= 0; j -= 1) {
        dp[i * width + j] = middleA[i] === middleB[j]
          ? (dp[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(dp[(i + 1) * width + j] ?? 0, dp[i * width + j + 1] ?? 0)
      }
    }
    let i = 0
    let j = 0
    while (i < middleA.length && j < middleB.length) {
      const lineA = middleA[i] ?? ''
      const lineB = middleB[j] ?? ''
      if (lineA === lineB) { changed.push(['same', lineA]); i += 1; j += 1 }
      else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + j + 1] ?? 0)) { changed.push(['del', lineA]); i += 1 }
      else { changed.push(['add', lineB]); j += 1 }
    }
    while (i < middleA.length) { changed.push(['del', middleA[i] ?? '']); i += 1 }
    while (j < middleB.length) { changed.push(['add', middleB[j] ?? '']); j += 1 }
  } else {
    for (const line of middleA) changed.push(['del', line])
    for (const line of middleB) changed.push(['add', line])
  }

  return [
    ...a.slice(0, prefix).map((line): DiffOp => ['same', line]),
    ...changed,
    ...a.slice(endA).map((line): DiffOp => ['same', line]),
  ]
}

export function lineDiff(before: string, after: string): HTMLElement {
  const out = diffLines(before, after)
  const near = out.map((_, index) => out.slice(Math.max(0, index - 3), index + 4).some(([kind]) => kind !== 'same'))
  const rows: HTMLElement[] = []
  let folded = 0
  out.forEach(([kind, line], index) => {
    if (near[index]) {
      if (folded > 0) rows.push(h('div', { class: 'fold' }, tf('⋯ 省略 {n} 行未变化内容', { n: folded })))
      folded = 0
      rows.push(h('div', { class: kind }, (kind === 'add' ? '+ ' : kind === 'del' ? '- ' : '  ') + line))
    } else folded += 1
  })
  if (folded > 0) rows.push(h('div', { class: 'fold' }, tf('⋯ 省略 {n} 行未变化内容', { n: folded })))
  if (!out.some(([kind]) => kind !== 'same')) return h('p', { class: 'muted' }, t('两个版本内容完全一致'))
  return h('div', { class: 'diff' }, rows)
}

export function stableJson(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort)
    if (item !== null && typeof item === 'object') {
      const record = item as Record<string, unknown>
      return Object.fromEntries(Object.keys(record).sort().map(key => [key, sort(record[key])]))
    }
    return item
  }
  return JSON.stringify(sort(value), null, 2)
}
