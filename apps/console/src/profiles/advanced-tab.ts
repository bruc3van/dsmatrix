import { t, tf } from '../i18n.ts'
import { api, errorMessage, isAbortError } from '../api.ts'
import { badge, button, callout, field, h, panel, select, setFieldError, skeletonList, table, toast } from '../ui.ts'
import type { AgentRuntimePlatform } from '@dsmatrix/protocol/desired-state'
import { isAgentRuntimePythonMode } from './resolver.ts'
import type { ConsoleUserRecord } from '../types.ts'
import { historyTab, jsonTab } from './dialogs.ts'
import type { ProfileDetailRecord, ProfileDraft, ProfilePageContext, RuntimePacksResponse } from './types.ts'

function tryParseUrl(raw: string): URL | null {
  try {
    return new URL(raw)
  } catch (_invalidUrl) {
    // Non-URL input is validated separately by the server.
    return null
  }
}

export function advancedTab(
  ctx: ProfilePageContext,
  profile: ProfileDetailRecord,
  users: readonly ConsoleUserRecord[],
  draft: ProfileDraft,
  changed: () => void,
  writable: boolean,
  openJson = false,
  options: { hasUnsavedDraft?: () => boolean; onAfterRollback?: () => void } = {},
): HTMLDivElement {
  const computeUpdatesSummary = (): string => {
    const parts: string[] = []
    if (draft.spec.updates?.force) {
      parts.push(draft.spec.updates.minVersion ? tf('强制升级 ≥ {v}', { v: draft.spec.updates.minVersion }) : t('强制升级'))
    }
    if (draft.spec.updates?.feedUrl) parts.push(t('自定义更新源'))
    if (draft.spec.updates?.autoCheck === false) parts.push(t('关闭自动检查'))
    if (draft.spec.offline?.graceDays !== undefined) parts.push(tf('离线宽限 {d} 天', { d: draft.spec.offline.graceDays }))
    return parts.length > 0
      ? tf('客户端更新与离线策略（已覆盖：{detail}）', { detail: parts.join(' · ') })
      : t('客户端更新与离线策略（继承组织全局设置）')
  }

  const computeRuntimeSummary = (): string => {
    const ar = draft.spec.agentRuntime ?? {}
    const pkgCount = Object.keys(ar.packages ?? {}).length
    const parts: string[] = []
    if (ar.python === 'bundled') parts.push(t('强制内置运行时'))
    else if (ar.python === 'local-first') parts.push(t('自动（本机 Python 优先）'))
    if (pkgCount > 0) parts.push(tf('已固定 {n} 个平台包', { n: pkgCount }))
    return parts.length > 0
      ? tf('Python 运行环境（{detail}）', { detail: parts.join(' · ') })
      : t('Python 运行环境（默认：内置运行时优先）')
  }

  const computePlatformHashesSummary = (): string => {
    const pkgCount = Object.keys(draft.spec.agentRuntime?.packages ?? {}).length
    return pkgCount > 0
      ? tf('固定各平台运行时包哈希（已固定 {n} 个平台）', { n: pkgCount })
      : t('固定各平台运行时包哈希（4 平台，留空使用内置包）')
  }

  const updatesSummaryEl = h('summary', { class: 'schedule-advanced-summary' }, computeUpdatesSummary())
  const runtimeSummaryEl = h('summary', { class: 'schedule-advanced-summary' }, computeRuntimeSummary())
  const platformHashesSummaryEl = h('summary', { class: 'schedule-advanced-summary' }, computePlatformHashesSummary())
  const refreshUpdatesSummary = () => { updatesSummaryEl.textContent = computeUpdatesSummary() }
  const refreshRuntimeSummaries = () => {
    runtimeSummaryEl.textContent = computeRuntimeSummary()
    platformHashesSummaryEl.textContent = computePlatformHashesSummary()
  }

  const graceError = h('div', { class: 'error', role: 'alert' })
  const graceInput = h('input', {
    type: 'number', min: '0', max: '365', step: '1',
    value: draft.spec.offline?.graceDays ?? '', placeholder: '7', disabled: !writable,
    oninput: (event: Event) => {
      const target = event.target as HTMLInputElement
      const current = draft.spec
      const raw = target.value.trim()
      if (raw === '') {
        delete current.offline
        setFieldError(graceInput, graceError, '')
        refreshUpdatesSummary()
        changed()
        return
      }
      const n = Number(raw)
      if (!Number.isInteger(n) || n < 0 || n > 365) {
        setFieldError(graceInput, graceError, t('请输入 0–365 之间的整数'))
        return
      }
      setFieldError(graceInput, graceError, '')
      current.offline = { graceDays: n }
      refreshUpdatesSummary()
      changed()
    },
  })

  const buildUpdatesSection = (): HTMLElement => {
    const autoCheckSelect = select(
      [['', t('跟随组织 / 客户端默认')], ['on', t('开启')], ['off', t('关闭')]],
      draft.spec.updates?.autoCheck === undefined ? '' : draft.spec.updates.autoCheck ? 'on' : 'off',
      (value) => {
        const current = draft.spec
        current.updates ??= {}
        if (value === '') delete current.updates.autoCheck; else current.updates.autoCheck = value === 'on'
        if (Object.keys(current.updates).length === 0) delete current.updates
        refreshUpdatesSummary()
        changed()
      },
      t('自动检查更新'),
    )
    autoCheckSelect.disabled = !writable

    const forceSelect = select(
      [['', t('跟随组织默认')], ['on', t('开启')], ['off', t('关闭')]],
      draft.spec.updates?.force === undefined ? '' : draft.spec.updates.force ? 'on' : 'off',
      (value) => {
        const current = draft.spec
        current.updates ??= {}
        if (value === '') delete current.updates.force; else current.updates.force = value === 'on'
        if (Object.keys(current.updates).length === 0) delete current.updates
        refreshUpdatesSummary()
        changed()
      },
      t('强制升级'),
    )
    forceSelect.disabled = !writable

    const feedUrlNotice = h('div')
    const updateFeedUrlNotice = (raw: string) => {
      let insecureNonLoopback = false
      const trimmed = raw.trim()
      if (trimmed !== '') {
        const parsed = tryParseUrl(trimmed)
        if (parsed !== null) {
          const host = parsed.hostname.toLowerCase()
          const isLoopback = host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '::1'
            || (() => {
              const parts = host.split('.')
              return parts.length === 4 && Number(parts[0]) === 127 && parts.every(p => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)
            })()
          insecureNonLoopback = parsed.protocol === 'http:' && !isLoopback
        }
      }
      feedUrlNotice.replaceChildren(...(insecureNonLoopback
        ? [callout('warn', t('非托管第三方更新源须使用 https://；明文 HTTP 仅支持与管理服务端同源且带组织签名的托管清单'))]
        : []))
    }
    updateFeedUrlNotice(draft.spec.updates?.feedUrl ?? '')

    const hasUpdatesOverride = Boolean(draft.spec.updates || draft.spec.offline)

    return panel({
      title: t('终端运维覆盖'),
      description: t('留空时继承组织全局设置；仅在需要为特定部门灰度升级、调整离线宽限或固定 Python 运行环境时展开配置'),
      actions: [h('a', { class: 'btn small ghost', href: '#/updates' }, t('前往组织更新设置'))],
      body: [
        h('details', { class: 'schedule-advanced', ...(hasUpdatesOverride ? { open: '' } : {}) },
          updatesSummaryEl,
          h('div', { class: 'schedule-advanced-body' },
            h('div', { class: 'field-row' },
              field(t('客户端更新源'), h('input', { value: draft.spec.updates?.feedUrl ?? '', disabled: !writable, placeholder: t('留空则继承组织设置'), oninput: (event: Event) => {
                const target = event.target as HTMLInputElement
                const current = draft.spec
                current.updates ??= {}
                if (target.value === '') delete current.updates.feedUrl; else current.updates.feedUrl = target.value
                if (Object.keys(current.updates).length === 0) delete current.updates
                updateFeedUrlNotice(target.value)
                refreshUpdatesSummary()
                changed()
              } }), t('内网更新镜像的 dsmatrix-latest.json 地址')),
              field(t('自动检查更新'), autoCheckSelect, t('关闭后客户端不再自动提示更新，由 IT 统一升级')),
              field(t('离线宽限（天）'), graceInput, t('无法连接服务端时，允许继续使用本地缓存配置的天数'), graceError)),
            feedUrlNotice,
            h('div', { class: 'field-row' },
              field(t('强制升级'), forceSelect, t('开启后，低于目标版本的客户端必须升级后才能继续使用')),
              field(t('最低要求版本（可选）'), h('input', { value: draft.spec.updates?.minVersion ?? '', disabled: !writable, placeholder: t('例如：0.11.0（留空跟随组织或更新源）'), oninput: (event: Event) => {
                const target = event.target as HTMLInputElement
                const current = draft.spec
                current.updates ??= {}
                const cleaned = target.value.trim().replace(/^v/i, '')
                if (cleaned === '') delete current.updates.minVersion; else current.updates.minVersion = cleaned
                if (Object.keys(current.updates).length === 0) delete current.updates
                refreshUpdatesSummary()
                changed()
              } }), t('配合强制升级使用，仅对低于该版本的设备强制要求更新'))))),
        buildRuntimeDetails(),
      ],
    })
  }

  const buildRuntimeDetails = (): HTMLDetailsElement => {
    const ar = draft.spec.agentRuntime ?? {}
    const pkgCount = Object.keys(ar.packages ?? {}).length
    const hasRuntimeOverride = Boolean(ar.python || pkgCount > 0)
    const pkgSetters: Partial<Record<AgentRuntimePlatform, (sha: string, url: string) => void>> = {}
    let platformHashesDetails: HTMLDetailsElement | null = null

    const pkgField = (platformKey: AgentRuntimePlatform, label: string) => {
      const existing = ar.packages?.[platformKey]
      const shaError = h('div', { class: 'error', role: 'alert' })
      const urlError = h('div', { class: 'error', role: 'alert' })
      const shaInput = h('input', {
        class: 'mono',
        value: existing?.sha256 ?? '',
        disabled: !writable,
        placeholder: t('64 位十六进制 SHA-256（留空则使用客户端内置包）'),
      })
      const urlInput = h('input', {
        class: 'mono',
        value: existing?.url ?? '',
        disabled: !writable,
        placeholder: t('可选，例如 https://intranet.example.com/runtime.zip'),
      })
      const syncPackage = () => {
        const sha = shaInput.value.trim().toLowerCase()
        const url = urlInput.value.trim()
        setFieldError(shaInput, shaError, '')
        setFieldError(urlInput, urlError, '')
        if (sha === '' && url === '') {
          if (draft.spec.agentRuntime?.packages) {
            Reflect.deleteProperty(draft.spec.agentRuntime.packages, platformKey)
            if (Object.keys(draft.spec.agentRuntime.packages).length === 0) delete draft.spec.agentRuntime.packages
            if (Object.keys(draft.spec.agentRuntime).length === 0) delete draft.spec.agentRuntime
          }
          refreshRuntimeSummaries()
          changed()
          return
        }
        if (!/^[0-9a-f]{64}$/.test(sha)) {
          setFieldError(shaInput, shaError, t('SHA-256 必须是 64 位十六进制字符'))
        }
        if (url !== '' && !/^https?:\/\/[^\s#]+$/i.test(url)) {
          setFieldError(urlInput, urlError, t('请填写以 http:// 或 https:// 开头的完整地址'))
        }
        draft.spec.agentRuntime ??= {}
        draft.spec.agentRuntime.packages ??= {}
        draft.spec.agentRuntime.packages[platformKey] = { sha256: sha, ...(url !== '' ? { url } : {}) }
        refreshRuntimeSummaries()
        changed()
      }
      shaInput.addEventListener('input', syncPackage)
      urlInput.addEventListener('input', syncPackage)
      pkgSetters[platformKey] = (sha, url) => {
        if (platformHashesDetails) platformHashesDetails.open = true
        shaInput.value = sha
        urlInput.value = url
        syncPackage()
      }
      return h('div', { class: 'subsection' },
        h('div', { class: 'section-title' }, label),
        h('div', { class: 'field-row' },
          field('SHA-256', shaInput, t('固定运行时包 zip 的校验哈希；固定哈希后即使没有官方发布签名也可导入企业自建包'), shaError),
          field(t('内网下载地址（可选）'), urlInput, t('客户端本地无匹配包时从该地址下载，支持 HTTP/HTTPS'), urlError),
        ),
      )
    }

    const hostedHost = h('div', {}, skeletonList(2))
    const formatMb = (bytes: number) => (Number(bytes) / (1024 * 1024)).toFixed(1) + ' MB'
    let loadedHosted = false
    const loadHostedIfNeeded = () => {
      if (loadedHosted) return
      loadedHosted = true
      void (async () => {
        try {
          const res = await api<RuntimePacksResponse | null>('GET', '/admin/api/runtime-packs', undefined, ctx.signal ? { signal: ctx.signal } : undefined)
          if (ctx.signal?.aborted) return
          const list = res?.packages ?? []
          if (list.length === 0) {
            hostedHost.replaceChildren(h('div', { class: 'help' }, t('暂无已上传的运行时包；可前往「终端与工作区 → 版本与升级」上传官方或企业构建的运行时 zip 后在此一键填入')))
            return
          }
          const rendered = table([
            { label: t('平台与版本'), cell: p => h('div', {},
              h('div', { class: 'cell-title' }, `${p.platform} · ${p.runtimeVersion}`),
              h('div', { class: 'cell-sub' }, `Python ${p.pythonVersion} · ${formatMb(p.sizeBytes)}`)) },
            { label: t('来源与校验'), cell: p => h('div', {},
              badge(p.signed ? t('官方签名') : t('企业自建（需固定哈希）'), p.signed ? 'ok' : 'plain'),
              !p.filePresent && ' ',
              !p.filePresent && badge(t('文件缺失'), 'bad'),
              h('div', { class: 'cell-sub mono', 'data-tooltip': p.sha256 }, p.sha256.slice(0, 12) + '…')) },
            { label: '', className: 'right', cell: p => {
              const fillBtn = writable ? button(t('填入当前策略'), {
                kind: 'small',
                disabled: !p.filePresent,
                onclick: () => {
                  pkgSetters[p.platform]?.(p.sha256, p.downloadUrl)
                  toast(t('已填入策略草稿，保存后下发给设备'))
                },
              }) : null
              return h('div', { class: 'row-actions' }, fillBtn)
            } },
          ], list)
          if (rendered instanceof Node) hostedHost.replaceChildren(rendered)
        } catch (err) {
          if (ctx.signal?.aborted || isAbortError(err)) return
          loadedHosted = false
          hostedHost.replaceChildren(h('div', { class: 'error', role: 'alert' }, errorMessage(err)))
        }
      })()
    }

    const pythonRuntimeSelect = select(
      [
        ['', t('跟随默认（内置运行时优先，环境一致）')],
        ['bundled', t('强制使用内置运行时（全链路锁定内置 Python 与办公库）')],
        ['local-first', t('自动（终端优先本机 Python 3.10+，办公任务使用内置运行时）')],
      ],
      ar.python ?? '',
      (value) => {
        if (value === '') {
          if (draft.spec.agentRuntime) {
            delete draft.spec.agentRuntime.python
            if (Object.keys(draft.spec.agentRuntime).length === 0) delete draft.spec.agentRuntime
          }
        } else if (isAgentRuntimePythonMode(value)) {
          draft.spec.agentRuntime ??= {}
          draft.spec.agentRuntime.python = value
        }
        refreshRuntimeSummaries()
        changed()
      },
      t('Python 运行时策略'),
    )
    pythonRuntimeSelect.disabled = !writable

    platformHashesDetails = h('details', { class: 'schedule-advanced', ...(pkgCount > 0 ? { open: '' } : {}) },
      platformHashesSummaryEl,
      h('div', { class: 'schedule-advanced-body' },
        pkgField('win-x64', 'Windows x64'),
        pkgField('mac-arm64', 'macOS Apple Silicon (arm64)'),
        pkgField('mac-x64', 'macOS Intel (x64)'),
        pkgField('linux-x64', 'Linux x64')))

    const runtimeDetails = h('details', {
      class: 'schedule-advanced',
      ...(hasRuntimeOverride ? { open: '' } : {}),
      ontoggle: (ev: Event) => {
        if ((ev.currentTarget as HTMLDetailsElement).open) loadHostedIfNeeded()
      },
    },
    runtimeSummaryEl,
    h('div', { class: 'schedule-advanced-body' },
      field(
        t('Python 运行时策略'),
        pythonRuntimeSelect,
        t('若场景包同时禁用了命令行工具，Python 脚本将无法执行'),
      ),
      h('div', { class: 'subsection' },
        h('div', { class: 'toolbar' },
          h('div', { class: 'section-title' }, t('从已托管运行时包选用')),
          h('span', { class: 'spacer' }),
          h('a', { class: 'btn small ghost', href: '#/updates?view=runtime' }, t('管理全局运行时包')),
        ),
        hostedHost,
      ),
      platformHashesDetails))

    if (hasRuntimeOverride) loadHostedIfNeeded()
    return runtimeDetails
  }

  let syncJsonEditor: (() => void) | undefined
  const jsonEditorNode = jsonTab(draft, changed, writable, ctx.signal, (syncFn) => {
    syncJsonEditor = syncFn
  })

  return h('div', {},
    historyTab(ctx, profile, users, options),
    buildUpdatesSection(),
    panel({
      title: 'JSON',
      body: h('details', {
        class: 'details-box',
        open: openJson ? true : null,
        ontoggle: (ev: Event) => {
          if ((ev.currentTarget as HTMLDetailsElement).open) syncJsonEditor?.()
        },
      },
      h('summary', {}, t('展开编辑原始 JSON')),
      jsonEditorNode),
    }),
  )
}
