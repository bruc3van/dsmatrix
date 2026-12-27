// The rollout bar: how many devices hold what their person should have now.
import { t, tf } from './i18n.ts'
import { DEVICE_STATE, deviceState } from './api.ts'
import { h } from './ui.ts'
import type { ConsoleDeviceRecord, DeviceStateKey } from './types.ts'

const ORDER: readonly DeviceStateKey[] = ['current', 'pending', 'attention', 'offline']

export type RolloutCounts = Record<DeviceStateKey, number>

export function tally(devices: readonly ConsoleDeviceRecord[]): RolloutCounts {
  const counts: RolloutCounts = { current: 0, pending: 0, attention: 0, offline: 0, evicted: 0, revoked: 0, left: 0, personal: 0 }
  for (const device of devices) counts[deviceState(device)] += 1
  return counts
}

export function rolloutPanel(
  devicesOrCounts: readonly ConsoleDeviceRecord[] | Partial<RolloutCounts>,
  revision: number | string,
  { compact = false, caption }: { compact?: boolean; caption?: string } = {},
): HTMLDivElement {
  const counts: RolloutCounts = Array.isArray(devicesOrCounts)
    ? tally(devicesOrCounts)
    : { current: 0, pending: 0, attention: 0, offline: 0, evicted: 0, revoked: 0, left: 0, personal: 0, ...devicesOrCounts }
  const total = ORDER.reduce((sum, state) => sum + counts[state], 0)
  const percent = total === 0 ? 0 : Math.round(counts.current / total * 100)
  const bar = h('div', { class: 'rollout-bar', role: 'img', 'aria-label': tf('已生效 {n} 台，共 {total} 台', { n: counts.current, total }) },
    ORDER.filter(state => counts[state] > 0).map(state => h('span', {
      class: DEVICE_STATE[state].segment,
      'data-grow': String(counts[state]),
      'data-tooltip': tf('{label} {n} 台', { label: DEVICE_STATE[state].label, n: counts[state] }),
    })))
  for (const span of Array.from(bar.children)) {
    if (span instanceof HTMLElement && span.dataset.grow !== undefined) {
      span.style.flexGrow = span.dataset.grow
    }
  }
  const legendItems: DeviceStateKey[] = [
    ...ORDER,
    ...(counts.personal > 0 ? ['personal' as const] : []),
  ]
  const legend = h('div', { class: 'legend' }, legendItems.map(state => h('a', { href: '#/devices?state=' + state },
    h('span', { class: 'legend-dot ' + DEVICE_STATE[state].segment }), h('span', { class: 'legend-label' }, DEVICE_STATE[state].label), h('b', {}, counts[state]))))
  if (total === 0) {
    if (counts.personal > 0) {
      return h('div', { class: 'rollout' + (compact ? ' compact' : '') },
        h('div', { class: 'muted' }, tf('当前 {n} 台设备均处于个人模式，暂不应用组织配置', { n: counts.personal }), ' ', h('a', { href: '#/devices?state=personal' }, t('查看设备'))))
    }
    return h('div', { class: 'rollout' + (compact ? ' compact' : '') },
      h('div', { class: 'muted' }, t('暂无已接入设备'), ' ', h('a', { href: '#/distribution' }, t('配置员工接入'))))
  }
  return h('div', { class: 'rollout' + (compact ? ' compact' : '') },
    !compact && h('div', { class: 'rollout-top' },
      h('div', { class: 'rollout-figure' }, percent, h('small', {}, '%')),
      h('div', { class: 'rollout-caption' }, caption ?? tf('{n} / {total} 台设备已同步最新配置', { n: counts.current, total })),
      h('div', { class: 'rollout-revision', 'data-tooltip': 'r' + String(revision) }, h('span', {}, t('配置版本')), h('b', {}, 'r' + String(revision)))),
    compact && h('div', { class: 'muted' }, caption ?? tf('已同步 {n} / {total} 台', { n: counts.current, total })),
    bar, legend)
}
