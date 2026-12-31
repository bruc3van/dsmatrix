import { t, tf } from '../i18n.ts'
import { api, errorMessage, isAbortError } from '../api.ts'
import { renderEffectiveSecuritySummary, type EffectiveSecurityResponse } from '../page-security.ts'
import {
  badge, button, callout, copyButton, empty, h, icon, openDialog, select, skeletonList,
} from '../ui.ts'
import type { DesiredState } from '@dsmatrix/protocol/desired-state'
import type { BindingRecord, ConsoleUserRecord, DepartmentRecord } from '../types.ts'
import {
  affectedCliSkills,
  detectPermissionMode,
  permissionModeLabelKey,
  type ProfileChangeItem,
} from './policy-model.ts'
import { CAPABILITY_DOMAINS, createProfileResolver, toolLabel } from './resolver.ts'
import type { ProfileDetailRecord, ProfileListItem, ProfilePageContext } from './types.ts'

export interface MemberEffectivePreviewOptions {
  profile: ProfileDetailRecord
  allProfiles: readonly ProfileListItem[]
  bindings: readonly BindingRecord[]
  departments: readonly DepartmentRecord[]
  users: readonly ConsoleUserRecord[]
  serviceAccountIds: ReadonlySet<string>
  reach: ReadonlySet<string>
  hasUnsavedDraft: boolean
  browserPoolFeatureEnabled?: boolean
}

const CAP_LABEL_BY_ID = new Map<string, string>(CAPABILITY_DOMAINS.map(c => [c.id, c.label]))

interface ConflictCheckOptions {
  browserPoolFeatureEnabled: boolean
  anyLayerRequestsBrowserPool: boolean
}

function detectMergedConflicts(state: DesiredState, opts: ConflictCheckOptions): string[] {
  const warnings: string[] = []
  const deniedCaps = state.tools?.denyCapabilities ?? []
  const deniedTools = state.tools?.deny ?? []
  const hasBash = deniedTools.includes('bash')
  const hasPwsh = deniedTools.includes('pwsh')
  const shellBlocked = deniedCaps.includes('terminal') || hasBash || hasPwsh
  if (shellBlocked) {
    const cliSkills = affectedCliSkills({ skills: state.skills })
    if (cliSkills.length > 0) {
      warnings.push(tf('当前合并配置禁用了命令行，以下依赖 CLI 的技能将无法执行：{skills}', {
        skills: cliSkills.slice(0, 6).join(t('、')) + (cliSkills.length > 6 ? '…' : ''),
      }))
    }
    const officeSkills = (state.skills ?? [])
      .map(s => s.name)
      .filter(name => ['docx', 'xlsx', 'pptx', 'pdf'].includes(name))
    if (officeSkills.length > 0) {
      warnings.push(tf('当前合并配置禁用了命令行，依赖离线 Python 的办公技能（{skills}）将无法运行脚本', {
        skills: officeSkills.join(t('、')),
      }))
    }
  }
  if (
    opts.browserPoolFeatureEnabled
    && opts.anyLayerRequestsBrowserPool
    && state.workspace?.browserPoolEnabled === false
    && (deniedCaps.includes('network') || deniedTools.includes('dsmatrix_browser_navigate'))
  ) {
    warnings.push(t('当前合并配置禁用了联网工具，云端隔离浏览器已被自动停用'))
  }
  return warnings
}

interface SecurityEffectiveWithProfiles extends EffectiveSecurityResponse {
  profiles?: Array<{ id: string; name?: string; version?: number }>
}

export function openMemberEffectivePreviewDrawer(
  ctx: ProfilePageContext,
  options: MemberEffectivePreviewOptions,
): Promise<undefined> {
  const {
    profile,
    allProfiles,
    bindings,
    departments,
    users,
    serviceAccountIds,
    reach,
    hasUnsavedDraft,
    browserPoolFeatureEnabled = false,
  } = options
  const activeUsers = users.filter(u => u.status === 'active')
  const coveredUsers = activeUsers.filter(u => reach.has(u.id))
  const candidates = coveredUsers.length > 0 ? coveredUsers : activeUsers
  const resolveProfiles = createProfileResolver(allProfiles, bindings, departments)
  let selectedUserId = candidates[0]?.id ?? ''
  let activeController: AbortController | undefined
  const onRouteAbort = () => { activeController?.abort() }

  const memberLinkInfo = (userId: string): { href: string; label: string } => {
    if (serviceAccountIds.has(userId)) {
      return { href: '#/service-accounts', label: t('前往服务账号 ↗') }
    }
    return { href: '#/members/' + encodeURIComponent(userId), label: t('查看成员详情 ↗') }
  }

  return openDialog<undefined>({
    title: tf('成员最终生效预览 · {name}', { name: profile.name }),
    drawer: true,
    wide: true,
    build: (close) => {
      const resultHost = h('div', {})
      const loadFor = async (userId: string): Promise<void> => {
        activeController?.abort()
        if (!userId) {
          resultHost.replaceChildren(empty({
            iconName: 'people',
            title: t('暂无在职成员'),
            text: t('添加成员后可在此预览多场景包合并后的最终生效配置'),
          }))
          return
        }
        const controller = new AbortController()
        activeController = controller
        resultHost.replaceChildren(skeletonList(4))
        const person = activeUsers.find(u => u.id === userId)
        try {
          const [desired, secEffective] = await Promise.all([
            api<DesiredState>('GET', '/admin/api/users/' + encodeURIComponent(userId) + '/desired-state', undefined, { signal: controller.signal }),
            api<SecurityEffectiveWithProfiles>('GET', '/admin/api/security/effective/' + encodeURIComponent(userId), undefined, { signal: controller.signal }).catch(() => null),
          ])
          if (controller.signal.aborted || !resultHost.isConnected) return
          const resolvedLayers = person ? resolveProfiles(person) : []
          const fallbackLayers = resolvedLayers.length > 0
            ? resolvedLayers.map(entry => ({
                id: entry.profile.id,
                label: `${entry.profile.name ?? entry.profile.id}（${entry.sourceType === 'tenant' ? t('全员') : entry.sourceType === 'user' ? t('个人') : entry.sourceName}）`,
              }))
            : (secEffective?.profiles ?? desired.source?.profiles ?? []).map(p => ({
                id: p.id,
                label: ('name' in p && p.name) ? p.name : p.id,
              }))
          const anyLayerRequestsBrowserPool = resolvedLayers.some(
            entry => entry.profile.spec?.workspace?.browserPoolMode === 'enabled',
          )
          const conflicts = detectMergedConflicts(desired, {
            browserPoolFeatureEnabled,
            anyLayerRequestsBrowserPool,
          })
          const modelNames = Object.values(desired.models?.providers ?? {}).flatMap(r => r.models.map(m => m.name ?? m.id))
          const defaultModel = desired.models?.default?.model
          const kbNames = (desired.knowledge?.spaces ?? []).map(s => s.name || s.slug)
          const skillNames = (desired.skills ?? []).map(s => s.name)
          const mcpNames = (desired.mcp ?? []).map(m => m.name)
          const pluginNames = (desired.plugins?.required ?? []).map(p => p.name)
          const modeInfo = detectPermissionMode(desired)
          const deniedCaps = desired.tools?.denyCapabilities ?? []
          const deniedTools = desired.tools?.deny ?? []
          const denyMcpCount = desired.tools?.denyMcp?.length ?? 0
          const restrictionChips: HTMLElement[] = [
            ...deniedCaps.map(cap => h('span', { class: 'state-chip warn', 'data-tooltip': cap }, CAP_LABEL_BY_ID.get(cap) ?? cap)),
            ...deniedTools.map(name => h('span', { class: 'state-chip warn', 'data-tooltip': name }, toolLabel(name))),
          ]
          if (desired.cua?.mode === 'approval-required') {
            restrictionChips.push(h('span', { class: 'state-chip warn' }, t('桌面操控：需审批')))
          } else if (
            (desired.cua?.disabled === true || desired.cua?.mode === 'disabled')
            && !deniedCaps.includes('desktop-automation')
          ) {
            restrictionChips.push(h('span', { class: 'state-chip warn' }, t('桌面操控：禁止')))
          }
          if (desired.schedule?.personalEnabled === false && !deniedCaps.includes('host-control')) {
            restrictionChips.push(h('span', { class: 'state-chip warn' }, t('个人定时任务：禁止')))
          }
          if (denyMcpCount > 0) {
            restrictionChips.push(h('span', { class: 'state-chip warn' }, tf('禁用 {n} 项 MCP 工具', { n: denyMcpCount })))
          }
          const rawJson = JSON.stringify(desired, null, 2)

          resultHost.replaceChildren(h('div', {},
            hasUnsavedDraft && callout('warn', tf('当前预览基于已保存版本 v{n}；未保存的草稿需先保存后才会反映在生效结果中', { n: profile.current_version })),
            ...conflicts.map(msg => callout('warn', msg)),
            h('div', { class: 'section-title' }, tf('生效场景包叠加顺序（共 {n} 个）', { n: fallbackLayers.length })),
            fallbackLayers.length === 0
              ? h('p', { class: 'muted' }, t('该成员尚未命中任何场景包'))
              : h('div', { class: 'state-chips' }, fallbackLayers.map((entry, idx) => h('span', {
                  class: 'state-chip' + (entry.id === profile.id ? ' on' : ''),
                }, `${idx + 1}. ${entry.label}`))),
            h('div', { class: 'state-grid' },
              h('section', { class: 'state-card' },
                h('div', { class: 'state-card-head' },
                  icon('cpu'),
                  h('span', {}, t('可用模型')),
                  defaultModel && badge(tf('默认：{m}', { m: defaultModel }), 'plain')),
                modelNames.length === 0
                  ? h('p', { class: 'muted' }, t('未指定（由员工自行配置）'))
                  : h('div', { class: 'state-chips' }, modelNames.map(name => h('span', { class: 'state-chip' }, name)))),
              h('section', { class: 'state-card' },
                h('div', { class: 'state-card-head' },
                  icon('shield'),
                  h('span', {}, t('合并后权限')),
                  badge(t(permissionModeLabelKey(modeInfo.mode)), modeInfo.mode === 'unrestricted' ? 'ok' : 'plain')),
                restrictionChips.length === 0
                  ? h('p', { class: 'muted' }, t('未限制工具调用'))
                  : h('div', { class: 'state-chips' }, restrictionChips)),
              h('section', { class: 'state-card wide' },
                h('div', { class: 'state-card-head' },
                  icon('folder'),
                  h('span', {}, t('知识库与能力资产'))),
                kbNames.length === 0 && skillNames.length === 0 && mcpNames.length === 0 && pluginNames.length === 0
                  ? h('p', { class: 'muted' }, t('未下发知识库、Skill、MCP 或插件'))
                  : h('div', { class: 'state-ext-rows' }, [
                      kbNames.length > 0 && h('div', { class: 'state-group' },
                        h('div', { class: 'state-group-label' }, t('知识库')),
                        h('div', { class: 'state-chips' }, kbNames.map(n => h('span', { class: 'state-chip' }, n)))),
                      skillNames.length > 0 && h('div', { class: 'state-group' },
                        h('div', { class: 'state-group-label' }, 'Skill'),
                        h('div', { class: 'state-chips' }, skillNames.map(n => h('span', { class: 'state-chip mono' }, n)))),
                      mcpNames.length > 0 && h('div', { class: 'state-group' },
                        h('div', { class: 'state-group-label' }, 'MCP'),
                        h('div', { class: 'state-chips' }, mcpNames.map(n => h('span', { class: 'state-chip mono' }, n)))),
                      pluginNames.length > 0 && h('div', { class: 'state-group' },
                        h('div', { class: 'state-group-label' }, t('插件')),
                        h('div', { class: 'state-chips' }, pluginNames.map(n => h('span', { class: 'state-chip mono' }, n)))),
                    ].filter(Boolean))),
            ),
            secEffective && [
              h('div', { class: 'section-title' }, t('安全防护合成来源')),
              renderEffectiveSecuritySummary(secEffective),
            ],
            h('details', { class: 'details-box state-tech' },
              h('summary', {}, h('span', {}, t('完整生效配置 JSON'))),
              h('div', { class: 'state-tech-head' }, h('span', { class: 'faint' }, 'JSON'), copyButton(rawJson)),
              h('pre', { class: 'code' }, rawJson))))
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted) return
          resultHost.replaceChildren(callout('bad', errorMessage(error)))
        }
      }

      const initialLink = memberLinkInfo(selectedUserId)
      const memberDetailLink = h('a', {
        class: 'btn small ghost',
        href: initialLink.href,
        onclick: () => { close(undefined) },
      }, initialLink.label)

      const memberSelect = select(
        candidates.map((u): [string, string] => [u.id, u.email ? `${u.name}（${u.email}）` : u.name]),
        selectedUserId,
        (nextId) => {
          selectedUserId = nextId
          const nextLink = memberLinkInfo(nextId)
          memberDetailLink.setAttribute('href', nextLink.href)
          memberDetailLink.textContent = nextLink.label
          void loadFor(nextId)
        },
        t('选择成员'),
      )

      return {
        body: [
          candidates.length > 0 && h('div', { class: 'title-line' },
            memberSelect,
            memberDetailLink,
            coveredUsers.length === 0 && badge(t('场景包暂未分配，显示全部成员'), 'warn plain')),
          resultHost,
        ].filter(Boolean),
        actions: [button(t('关闭'), { autofocus: true, onclick: () => { close(undefined) } })],
        onMount: () => {
          ctx.signal?.addEventListener('abort', onRouteAbort, { once: true })
          void loadFor(selectedUserId)
        },
      }
    },
  }).finally(() => {
    activeController?.abort()
    ctx.signal?.removeEventListener('abort', onRouteAbort)
  })
}

export function openChangesSummaryDialog(changes: readonly ProfileChangeItem[], nextVersion?: number): Promise<undefined> {
  return openDialog<undefined>({
    title: tf('未保存的变更（{n} 项）', { n: changes.length }),
    compact: true,
    build: (close) => ({
      body: changes.length === 0
        ? [h('p', { class: 'muted' }, t('当前没有待保存的修改'))]
        : [
            h('p', { class: 'muted' }, nextVersion !== undefined
              ? tf('点击保存栏「保存为 v{n}」后，以下改动将自动同步至在线设备：', { n: nextVersion })
              : t('点击保存栏保存后，以下改动将自动同步至在线设备：')),
            h('ul', { class: 'change-list' }, changes.map(item => h('li', { class: 'change-item' },
              badge(item.section, 'plain'),
              h('span', {}, item.detail)))),
          ],
      actions: [button(t('关闭'), { autofocus: true, onclick: () => { close(undefined) } })],
    }),
  })
}
