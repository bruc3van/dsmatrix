// MCP library: company MCP servers synced to employees' DSH mcp-manager (official presets + mcpServers JSON smart paste).
import { lang, t, tf } from './i18n.js'
import { api } from './api.js'
import { loc } from './localized.js'
import { mcpJsonErrorText, parseMcpJsonDetailed } from './mcp-json.js'
import { full } from './format.js'
import { openAssetProfilesDialog } from './asset-profiles.js'
import { badge, busy, button, callout, cardGrid, checkboxCard, confirmAction, empty, extensionNavTabs, field, h, icon, openDialog, pageHead, panel, pill, readOnlyBanner, resourceCard, searchBox, select, setFieldError, timeCell, toast } from './ui.js'

const MCP_ID = /^[A-Za-z0-9_-]{1,32}$/

const DISTRIBUTION = {
  profile: { label: t('按场景包下发'), help: t('保存在 MCP 库中，仅下发给引用它的场景包，修改后自动同步') },
  everyone: { label: t('全员下发'), help: t('自动同步到所有员工的客户端并立即生效') },
  optional: { label: t('员工自选'), help: t('展示在企业 MCP 库中，由员工按需开启') },
}

const TRANSPORT_LABEL = { 'streamable-http': 'Streamable HTTP', stdio: 'Stdio' }

export const MCP_PRESETS = [
  {
    id: 'context7',
    title: 'Context7',
    description: { zh: '实时获取最新开源库与框架官方文档', en: 'Fetch up-to-date library and framework documentation' },
    config: { transport: 'streamable-http', url: 'https://mcp.context7.com/mcp' },
  },
  {
    id: 'github',
    title: 'GitHub MCP',
    description: { zh: '查询仓库、Issue、PR 与代码评审', en: 'Access GitHub repositories, issues, and pull requests' },
    config: { transport: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer <YOUR_GITHUB_PAT>' } },
  },
  {
    id: 'playwright',
    title: 'Playwright',
    description: { zh: '浏览器自动化、页面调试与截图验证', en: 'Browser automation, inspection, and screenshots' },
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@0.0.86'] },
  },
  {
    id: 'filesystem',
    title: 'Filesystem',
    description: { zh: '安全读写指定本地目录的文件', en: 'Read and edit files inside allowed local directories' },
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.1', '.'] },
  },
  {
    id: 'fetch',
    title: 'Fetch',
    description: { zh: '抓取网页并转换为 Markdown 供模型阅读', en: 'Fetch web pages and convert them to Markdown' },
    config: { transport: 'stdio', command: 'uvx', args: ['mcp-server-fetch==2026.11.27'] },
  },
  {
    id: 'postgres',
    title: 'PostgreSQL',
    description: { zh: '只读查询数据库表结构与业务数据', en: 'Read-only schema inspection and SQL queries' },
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres@0.6.2', 'postgres://user:pass@host:5432/db'] },
  },
  {
    id: 'sequential-thinking',
    title: 'Sequential Thinking',
    description: { zh: '结构化分步推理与复杂问题拆解', en: 'Structured step-by-step reasoning and decomposition' },
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking@2.2.0'] },
  },
]

function endpointSummary(config) {
  if (config.transport === 'streamable-http') return config.url ?? ''
  return [config.command, ...(config.args ?? [])].filter(Boolean).join(' ')
}

function kvToText(obj) {
  return Object.entries(obj ?? {}).map(([k, v]) => k + '=' + v).join('\n')
}

function textToKv(text) {
  const out = {}
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const sep = line.indexOf('=') >= 0 ? '=' : line.indexOf(':') >= 0 ? ':' : ''
    if (!sep) continue
    const idx = line.indexOf(sep)
    const k = line.slice(0, idx).trim()
    const v = line.slice(idx + 1).trim()
    if (k) out[k] = v
  }
  return out
}

export async function render(ctx) {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [list, profiles, attributeKeys, secPolicy] = await Promise.all([
    api('GET', '/admin/api/mcps', undefined, reqOpts),
    api('GET', '/admin/api/profiles', undefined, reqOpts),
    api('GET', '/admin/api/attribute-keys', undefined, reqOpts).catch(() => []),
    api('GET', '/admin/api/security/policy', undefined, reqOpts).catch(() => null),
  ])
  const existingIds = new Set(list.map(item => item.id))
  const writable = ctx.canWrite()
  const usedIn = new Map()
  for (const profile of profiles) {
    const ids = new Set([...(profile.spec?.mcpLibrary ?? []), ...(profile.spec?.mcp ?? []).map(server => server.name)])
    for (const id of ids) {
      if (!usedIn.has(id)) usedIn.set(id, [])
      usedIn.get(id).push(profile)
    }
  }
  const remove = (item) => busy(null, async () => {
    const copies = (await api('GET', '/admin/api/profiles')).filter(profile => (profile.spec?.mcp ?? []).some(server => server.name === item.id))
    const text = copies.length > 0
      ? tf('删除后，以下场景包中的内嵌配置仍会继续下发，如需彻底停用请单独移除：{profiles}', { profiles: copies.map(profile => profile.name).join('、') })
      : t('删除后，员工客户端将在下次同步时移除该 MCP 服务')
    if (!await confirmAction({ title: tf('删除 MCP「{name}」？', { name: item.title }), text, confirmLabel: t('删除') })) return
    await api('DELETE', '/admin/api/mcps/' + encodeURIComponent(item.id))
    toast(t('已删除 MCP 服务'))
    ctx.refresh()
  })

  let searchQuery = ''
  let distFilter = 'all'
  let transportFilter = 'all'
  const listHost = h('div')
  const countHost = h('span', { class: 'result' })

  const drawList = () => {
    const q = searchQuery.trim().toLowerCase()
    const filtered = list.filter(item => {
      if (distFilter !== 'all' && item.distribution !== distFilter) return false
      if (transportFilter !== 'all' && item.config.transport !== transportFilter) return false
      if (q === '') return true
      return item.title.toLowerCase().includes(q)
        || item.id.toLowerCase().includes(q)
        || (item.description ?? '').toLowerCase().includes(q)
        || endpointSummary(item.config).toLowerCase().includes(q)
    })
    countHost.textContent = tf('{n} 个', { n: filtered.length })
    listHost.replaceChildren(cardGrid(filtered, item => {
      const refs = usedIn.get(item.id) ?? []
      return resourceCard({
        leading: h('span', { class: 'plugin-icon letter' }, icon('plug')),
        title: item.title,
        titleExtras: [
          badge(TRANSPORT_LABEL[item.config.transport] ?? item.config.transport, 'plain'),
          item.config.enabled === false && badge(t('已停用'), 'warn'),
          item.proxy && badge(t('服务端代理'), 'ok'),
        ].filter(Boolean),
        subtitle: h('span', { class: 'mono' }, item.id),
        description: item.description,
        meta: [
          { label: t('服务地址 / 命令'), value: endpointSummary(item.config), wide: true, mono: true },
          item.proxy && { label: t('代理地址'), value: (ctx.me.mcpGatewayUrl ?? '/mcp') + '/' + encodeURIComponent(item.id), wide: true, mono: true },
          item.proxy && (item.identityHeaders?.length ?? 0) > 0 && { label: t('身份头透传'), value: item.identityHeaders.map(rule => rule.header).join('、'), mono: true },
          { label: t('下发方式'), value: badge(DISTRIBUTION[item.distribution].label, 'plain') },
          { label: t('启用范围'), value: item.distribution === 'everyone' ? t('全员') : item.distribution === 'profile' ? t('按场景包') : tf('{n} 人', { n: full(item.subscribers) }) },
          { label: t('场景包'), value: refs.length === 0
            ? '—'
            : refs.map((profile, index) => [index > 0 && '、', h('a', { href: '#/profiles/' + profile.id }, profile.name)]) },
          { label: t('更新时间'), value: [h('span', { class: 'num' }, 'v' + String(item.version)), lang === 'en' ? ', ' : '，', timeCell(item.updatedAt)] },
        ].filter(Boolean),
        actions: writable ? [
          button(refs.length > 0 ? tf('关联场景包 ({n})', { n: refs.length }) : t('关联场景包'), {
            kind: 'small ghost',
            iconName: 'layers',
            onclick: () => openAssetProfilesDialog(ctx, { kind: 'mcp', asset: item, profiles }),
          }),
          button(t('编辑'), { kind: 'small ghost', onclick: () => mcpDialog(ctx, { item }, attributeKeys) }),
          button(t('删除'), { kind: 'small danger ghost', onclick: () => remove(item) }),
        ] : [],
        onclick: writable ? () => mcpDialog(ctx, { item }, attributeKeys) : undefined,
      })
    }, {
      emptyState: q !== '' || distFilter !== 'all' || transportFilter !== 'all'
        ? empty({ iconName: 'search', title: t('没有匹配的 MCP 服务'), text: t('尝试调整搜索关键词或筛选条件') })
        : empty({
          iconName: 'plug',
          title: t('暂无 MCP 服务'),
          text: t('选择内置官方 MCP 预设，或粘贴 mcpServers JSON 一键导入'),
          action: writable && h('div', { class: 'title-line' },
            button(t('粘贴 JSON 导入'), { iconName: 'copy', onclick: () => pasteImportDialog(ctx, existingIds, attributeKeys) }),
            button(t('添加 MCP'), { kind: 'primary', iconName: 'plus', onclick: () => mcpPickerDialog(ctx, existingIds, attributeKeys) })),
        }),
    }))
  }
  drawList()

  const mcpUserDefinedBlocked = secPolicy?.policy?.mcpAllowUserDefined === false

  ctx.render([{ label: t('能力中心') }], [
    pageHead({
      title: t('能力中心'),
      actions: writable && list.length > 0 ? [
        button(t('粘贴 JSON 导入'), { iconName: 'copy', onclick: () => pasteImportDialog(ctx, existingIds, attributeKeys) }),
        button(t('添加 MCP'), { kind: 'primary', iconName: 'plus', onclick: () => mcpPickerDialog(ctx, existingIds, attributeKeys) }),
      ] : [],
    }),
    extensionNavTabs('mcps', ctx.counts),
    !writable && readOnlyBanner(t('MCP 库由系统管理员维护，当前为只读视图')),
    mcpUserDefinedBlocked && callout('info', h('div', { class: 'title-line' },
      h('span', {}, t('当前全局安全规则已禁止员工自行添加企业 MCP 库之外的自定义服务')),
      h('a', { class: 'btn small ghost', href: '#/security/client' }, t('查看安全规则')))),
    list.length > 0 && h('div', { class: 'filters' },
      searchBox(t('搜索 MCP 名称、ID 或服务地址'), (v) => { searchQuery = v; drawList() }),
      select([
        ['all', t('全部分发方式')],
        ['everyone', t('全员下发')],
        ['profile', t('按场景包下发')],
        ['optional', t('员工自选')],
      ], distFilter, (v) => { distFilter = v; drawList() }, t('分发方式筛选')),
      select([
        ['all', t('全部协议')],
        ['streamable-http', 'Streamable HTTP'],
        ['stdio', 'Stdio'],
      ], transportFilter, (v) => { transportFilter = v; drawList() }, t('协议筛选')),
      h('span', { class: 'spacer' }),
      countHost),
    panel({ bare: true, body: listHost }),
  ].filter(Boolean))
}

function mcpPickerDialog(ctx, existingIds, attributeKeys = []) {
  let query = ''
  const host = h('div')
  return openDialog({
    title: t('添加 MCP 服务'),
    wide: true,
    build: (close) => {
      const search = searchBox(t('搜索预设，或直接粘贴 mcpServers JSON'), (value) => { query = value; draw() })
      search.querySelector('input').addEventListener('paste', (event) => {
        const result = parseMcpJsonDetailed(event.clipboardData?.getData('text') ?? '')
        if (!result.ok) {
          if (result.code === 'unsupported-transport') {
            event.preventDefault()
            toast(mcpJsonErrorText(result), 'warn')
          }
          return
        }
        event.preventDefault()
        close()
        if (result.entries.length === 1) {
          void mcpDialog(ctx, { pasted: result.entries[0], pastedUnsupported: result.unsupported.length > 0, existingIds }, attributeKeys)
        } else {
          void batchPasteSaveDialog(ctx, result.entries, existingIds)
        }
      })
      const draw = () => {
        const q = query.trim().toLowerCase()
        const matched = MCP_PRESETS.filter(p => q === '' || p.id.includes(q) || p.title.toLowerCase().includes(q) || loc(p.description).toLowerCase().includes(q))
        host.replaceChildren(h('div', { class: 'preset-grid' }, matched.map(preset => h('button', {
          type: 'button', class: 'preset-tile', onclick: () => { close(); void mcpDialog(ctx, { preset, existingIds }, attributeKeys) },
        },
        h('span', { class: 'preset-tile-name' }, preset.title),
        h('span', { class: 'preset-tile-note' }, loc(preset.description))))))
      }
      draw()
      return {
        body: [
          h('div', { class: 'paste-bar' },
            search,
            button(t('粘贴 JSON'), { iconName: 'copy', onclick: () => { close(); void pasteImportDialog(ctx, existingIds, attributeKeys) } }),
            button(t('自定义 MCP'), { iconName: 'plus', onclick: () => { close(); void mcpDialog(ctx, { existingIds }, attributeKeys) } })),
          h('div', { class: 'preset-group-title' }, t('常用官方 MCP 预设')),
          host,
        ],
        actions: [button(t('取消'), { onclick: () => close() })],
      }
    },
  })
}

function pasteImportDialog(ctx, existingIds, attributeKeys = []) {
  const input = h('textarea', {
    class: 'paste-area mono',
    rows: 8,
    spellcheck: false,
    placeholder: '{\n  "mcpServers": {\n    "context7": { "url": "https://mcp.context7.com/mcp" }\n  }\n}',
  })
  const feedback = h('div')
  let parsed = null
  return openDialog({
    title: t('粘贴 mcpServers JSON 导入'),
    wide: true,
    isDirty: () => input.value.trim() !== '',
    build: (close) => {
      const next = button(t('识别并导入'), { kind: 'primary', disabled: true, onclick: () => {
        if (!parsed) return
        close()
        if (parsed.entries.length === 1) {
          void mcpDialog(ctx, { pasted: parsed.entries[0], pastedUnsupported: parsed.unsupported.length > 0, existingIds }, attributeKeys)
        } else {
          void batchPasteSaveDialog(ctx, parsed.entries, existingIds)
        }
      } })
      input.addEventListener('input', () => {
        if (input.value.trim() === '') { parsed = null; next.disabled = true; feedback.replaceChildren(); return }
        const result = parseMcpJsonDetailed(input.value)
        if (!result.ok) {
          parsed = null
          next.disabled = true
          feedback.replaceChildren(callout('warn', mcpJsonErrorText(result)))
          return
        }
        parsed = result
        next.disabled = false
        feedback.replaceChildren(...[
          callout('ok', tf('已识别 {n} 个 MCP 服务：{names}', { n: result.entries.length, names: result.entries.map(x => x.name).join('、') })),
          result.unsupported.length > 0 && callout('warn', t('已跳过不支持的传输方式（例如旧版 SSE）')),
        ].filter(Boolean))
      })
      return {
        body: [field(t('MCP 配置 JSON'), input, t('兼容 Claude Desktop、Cursor、Windsurf 与 DSH 标准 mcpServers 格式，支持一次粘贴多个'), null), feedback],
        actions: [button(t('取消'), { onclick: () => close() }), next],
      }
    },
  })
}

function batchPasteSaveDialog(ctx, entries, existingIds) {
  let distribution = 'profile'
  const conflicts = new Set(entries.filter(entry => existingIds.has(entry.name)).map(entry => entry.name))
  const selected = new Set(entries.filter(entry => !conflicts.has(entry.name)).map(entry => entry.name))
  const initialCount = selected.size
  return openDialog({
    title: tf('批量导入 {n} 个 MCP 服务', { n: entries.length }),
    wide: true,
    isDirty: () => selected.size !== initialCount,
    build: (close) => {
      const distHost = h('div')
      const drawDist = () => distHost.replaceChildren(h('div', { class: 'checks three' }, Object.entries(DISTRIBUTION).map(([value, info]) => h('label', { class: 'check' + (distribution === value ? ' on' : '') },
        h('input', { type: 'radio', name: 'mcp-batch-dist', checked: distribution === value, onchange: () => { distribution = value; drawDist() } }),
        h('div', {}, h('div', { class: 'check-title' }, info.label), h('div', { class: 'check-desc' }, info.help))))))
      drawDist()
      const save = button(tf('导入 {n} 个 MCP', { n: selected.size }), { kind: 'primary', disabled: selected.size === 0, onclick: () => busy(save, async () => {
        const chosen = entries.filter(e => selected.has(e.name))
        let importedCount = 0
        const skippedConflicts = []
        for (const entry of chosen) {
          const allowOverwrite = conflicts.has(entry.name)
          try {
            await api('PUT', '/admin/api/mcps/' + encodeURIComponent(entry.name), {
              title: entry.title,
              description: entry.description,
              distribution,
              config: entry.config,
              ...!allowOverwrite && { createOnly: true },
            })
            importedCount += 1
          } catch (error) {
            if (!allowOverwrite && error?.status === 409 && error?.code === 'mcp_already_exists') {
              skippedConflicts.push(entry.name)
              continue
            }
            throw error
          }
        }
        if (skippedConflicts.length > 0) {
          toast(tf('已导入 {n} 个 MCP 服务，{skipped} 个因 ID 已存在被跳过：{names}', {
            n: importedCount,
            skipped: skippedConflicts.length,
            names: skippedConflicts.join('、'),
          }))
        } else {
          toast(tf('已导入 {n} 个 MCP 服务', { n: importedCount }))
        }
        close(true)
        ctx.refresh()
      }) })
      return {
        body: [
          conflicts.size > 0 && callout('warn', tf('{n} 个 MCP ID 已存在，默认未勾选；勾选后将覆盖现有配置', { n: conflicts.size })),
          h('div', { class: 'import-list' }, entries.map(entry => h('label', { class: 'import-item' + (selected.has(entry.name) ? ' on' : '') },
            h('input', { type: 'checkbox', checked: selected.has(entry.name), onchange: (event) => {
              if (event.target.checked) selected.add(entry.name); else selected.delete(entry.name)
              event.target.closest('.import-item').classList.toggle('on', event.target.checked)
              save.disabled = selected.size === 0
              save.textContent = tf('导入 {n} 个 MCP', { n: selected.size })
            } }),
            h('div', { class: 'import-item-main' },
              h('div', { class: 'title-line' }, h('span', { class: 'cell-title mono' }, entry.name), badge(TRANSPORT_LABEL[entry.config.transport], 'plain'), conflicts.has(entry.name) && badge(t('覆盖已有配置'), 'warn')),
              h('div', { class: 'cell-sub mono' }, endpointSummary(entry.config)))))),
          field(t('下发方式'), distHost),
        ],
        actions: [button(t('取消'), { onclick: () => close() }), save],
      }
    },
  })
}

function mcpDialog(ctx, { item, preset, pasted, pastedUnsupported = false, existingIds } = {}, attributeKeys = []) {
  const srcConfig = item?.config ?? pasted?.config ?? preset?.config ?? { transport: 'streamable-http', url: '' }
  const creating = item === undefined
  const showInlineJsonImport = creating && !preset && !pasted
  const draft = {
    id: item?.id ?? pasted?.name ?? preset?.id ?? '',
    title: item?.title ?? pasted?.title ?? preset?.title ?? '',
    description: item?.description ?? pasted?.description ?? loc(preset?.description) ?? '',
    distribution: item?.distribution ?? 'profile',
    transport: srcConfig.transport ?? 'streamable-http',
    url: srcConfig.url ?? '',
    headersText: kvToText(srcConfig.headers),
    command: srcConfig.command ?? '',
    argsText: (srcConfig.args ?? []).join('\n'),
    envText: kvToText(srcConfig.env),
    cwd: srcConfig.cwd ?? '',
    enabled: srcConfig.enabled !== false,
    proxy: item?.proxy === true,
    identityHeaders: (item?.identityHeaders ?? []).map(rule => ({
      header: rule.header ?? '',
      value: rule.value ?? '',
      required: rule.required === true,
    })),
  }
  const pristine = JSON.stringify(draft)
  let jsonText = ''
  let jsonError = ''
  let jsonNotice = ''
  let jsonUnsupported = Boolean(pastedUnsupported)
  let jsonIgnored = Array.isArray(pasted?.ignored) ? [...pasted.ignored] : []
  let jsonEntries = []
  let activeJsonIndex = 0

  return openDialog({
    title: creating ? (preset ? tf('添加 {name}', { name: preset.title }) : t('添加 MCP 服务')) : tf('编辑 MCP：{name}', { name: item.title }),
    wide: true,
    isDirty: () => JSON.stringify(draft) !== pristine || jsonText.trim() !== '',
    build: (close) => {
      const host = h('div')
      const jsonFeedbackHost = h('div')
      const idError = h('div', { class: 'error', role: 'alert' })
      const urlError = h('div', { class: 'error', role: 'alert' })
      const cmdError = h('div', { class: 'error', role: 'alert' })
      const identityError = h('div', { class: 'error', role: 'alert' })
      let idInput = null
      let urlInput = null
      let cmdInput = null
      let lastTemplateInput = null
      let jsonInputEl = null
      let jsonApplyBtn = null
      const attrVars = (attributeKeys.length > 0 ? attributeKeys : ['employee_id']).map(key => '{{user.attr.' + key + '}}')
      const templateVars = [...attrVars, '{{user.email}}', '{{user.id}}', '{{user.name}}', '{{user.department}}']
      const applyJsonEntry = (entry, index) => {
        const cfg = entry.config
        draft.id = entry.name
        draft.title = entry.title || entry.rawName || entry.name
        draft.description = entry.description || ''
        draft.transport = cfg.transport
        draft.url = cfg.transport === 'streamable-http' ? (cfg.url ?? '') : ''
        draft.headersText = cfg.transport === 'streamable-http' ? kvToText(cfg.headers) : ''
        draft.command = cfg.transport === 'stdio' ? (cfg.command ?? '') : ''
        draft.argsText = cfg.transport === 'stdio' ? (cfg.args ?? []).join('\n') : ''
        draft.envText = cfg.transport === 'stdio' ? kvToText(cfg.env) : ''
        draft.cwd = cfg.transport === 'stdio' ? (cfg.cwd ?? '') : ''
        draft.enabled = cfg.enabled !== false
        if (cfg.transport === 'stdio') draft.proxy = false
        activeJsonIndex = index
        jsonIgnored = entry.ignored ?? []
        jsonNotice = tf('已从 JSON 填入「{name}」，请检查下方字段', { name: entry.rawName || entry.name })
        jsonError = ''
        setFieldError(idInput, idError, '')
        setFieldError(urlInput, urlError, '')
        setFieldError(cmdInput, cmdError, '')
        draw()
      }
      const drawJsonFeedback = () => {
        jsonFeedbackHost.replaceChildren(...[
          jsonError !== '' && h('div', { class: 'error', role: 'alert' }, jsonError),
          jsonNotice !== '' && h('div', { class: 'help' }, jsonNotice),
          jsonUnsupported && callout('warn', t('已跳过不支持的传输方式（例如旧版 SSE）')),
          jsonIgnored.length > 0 && callout('info', tf('以下字段未完整导入：{fields}', { fields: jsonIgnored.join(', ') })),
          jsonEntries.length > 1 && h('div', { class: 'mcp-json-pick' },
            h('div', { class: 'mcp-json-pick-head' },
              h('span', { class: 'help' }, tf('检测到 {count} 台服务器，点击名称切换填入：', { count: jsonEntries.length })),
              button(tf('批量导入全部 ({count})', { count: jsonEntries.length }), {
                kind: 'small',
                onclick: () => { close(); void batchPasteSaveDialog(ctx, jsonEntries, existingIds) },
              })),
            h('div', { class: 'mcp-json-pills' }, jsonEntries.map((entry, index) => pill(entry.rawName || entry.name, {
              active: index === activeJsonIndex,
              onclick: () => applyJsonEntry(entry, index),
            })))),
        ].filter(Boolean))
      }
      const applyJsonImport = () => {
        const result = parseMcpJsonDetailed(jsonText)
        if (!result.ok) {
          jsonError = mcpJsonErrorText(result)
          jsonNotice = ''
          jsonUnsupported = result.unsupported.length > 0 && result.code !== 'unsupported-transport'
          jsonIgnored = []
          jsonEntries = []
          drawJsonFeedback()
          return
        }
        jsonUnsupported = result.unsupported.length > 0
        jsonEntries = result.entries
        jsonText = ''
        applyJsonEntry(result.entries[0], 0)
      }
      const save = button(creating ? t('添加') : t('保存'), { kind: 'primary', onclick: () => busy(save, async () => {
        const id = draft.id.trim()
        let firstInvalid = null
        if (setFieldError(idInput, idError, !MCP_ID.test(id) ? t('MCP ID 仅支持字母、数字、下划线和连字符（1–32 位）') : '')) firstInvalid ??= idInput
        if (draft.transport === 'streamable-http') {
          if (setFieldError(urlInput, urlError, !/^https?:\/\/[^\s#]+$/i.test(draft.url.trim()) ? t('请填写以 http:// 或 https:// 开头的服务地址') : '')) firstInvalid ??= urlInput
        } else if (setFieldError(cmdInput, cmdError, draft.command.trim() === '' ? t('请填写启动命令') : '')) {
          firstInvalid ??= cmdInput
        }
        const identityHeaders = []
        if (draft.transport === 'streamable-http' && draft.proxy) {
          let ruleErr = ''
          for (const rule of draft.identityHeaders) {
            const header = rule.header.trim()
            const value = rule.value.trim()
            if (header === '' && value === '') continue
            if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(header) || value === '') {
              ruleErr = t('请填写有效的 Header 名称（字母开头，仅含字母、数字和连字符）与值模板')
              break
            }
            identityHeaders.push({ header, value, ...rule.required && { required: true } })
          }
          identityError.textContent = ruleErr
          if (ruleErr !== '') firstInvalid ??= identityError
        }
        if (firstInvalid) { firstInvalid.focus?.(); return }
        if (creating && existingIds?.has(id)) {
          setFieldError(idInput, idError, tf('MCP ID「{id}」已存在，请换一个 ID 或在列表编辑', { id }))
          idInput?.focus()
          return
        }
        const headers = textToKv(draft.headersText)
        const env = textToKv(draft.envText)
        const args = draft.argsText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        const config = draft.transport === 'streamable-http'
          ? { name: id, transport: 'streamable-http', url: draft.url.trim(), ...Object.keys(headers).length > 0 && { headers }, enabled: draft.enabled }
          : { name: id, transport: 'stdio', command: draft.command.trim(), ...args.length > 0 && { args }, ...Object.keys(env).length > 0 && { env }, ...draft.cwd.trim() && { cwd: draft.cwd.trim() }, enabled: draft.enabled }
        const proxy = draft.transport === 'streamable-http' && draft.proxy
        try {
          await api('PUT', '/admin/api/mcps/' + encodeURIComponent(id), {
            title: draft.title.trim() || id,
            description: draft.description,
            distribution: draft.distribution,
            proxy,
            identityHeaders: proxy ? identityHeaders : [],
            config,
            ...creating && { createOnly: true },
          })
        } catch (error) {
          if (creating && error?.status === 409 && error?.code === 'mcp_already_exists') {
            setFieldError(idInput, idError, tf('MCP ID「{id}」已存在，请换一个 ID 或在列表编辑', { id }))
            idInput?.focus()
            return
          }
          throw error
        }
        toast(creating
          ? (draft.distribution === 'everyone'
            ? t('已添加 MCP，在线设备将自动同步')
            : draft.distribution === 'profile'
              ? t('已添加 MCP，可在场景包的「插件、Skill 与 MCP」页签中引用下发')
              : t('已添加 MCP 服务'))
          : t('已保存 MCP 服务'))
        close(true)
        ctx.refresh()
      }) })

      const draw = () => {
        idInput = h('input', { value: draft.id, class: 'mono', disabled: !creating, placeholder: 'context7', oninput: (e) => { draft.id = e.target.value; setFieldError(idInput, idError, '') } })
        urlInput = h('input', { value: draft.url, class: 'mono', placeholder: 'https://mcp.example.com/mcp', oninput: (e) => { draft.url = e.target.value; setFieldError(urlInput, urlError, '') } })
        cmdInput = h('input', { value: draft.command, class: 'mono', placeholder: 'npx', oninput: (e) => { draft.command = e.target.value; setFieldError(cmdInput, cmdError, '') } })
        const insertVar = (token) => {
          identityError.textContent = ''
          if (draft.identityHeaders.length === 0) {
            const suggestedHeader = token === '{{user.attr.employee_id}}' ? 'X-Employee-Id'
              : token === '{{user.email}}' ? 'X-User-Email'
                : token === '{{user.id}}' ? 'X-User-Id'
                  : 'X-User-Attr'
            draft.identityHeaders.push({ header: suggestedHeader, value: token, required: token.startsWith('{{user.attr.') })
            draw()
            return
          }
          const idx = lastTemplateInput !== null && lastTemplateInput < draft.identityHeaders.length ? lastTemplateInput : draft.identityHeaders.length - 1
          const currentVal = draft.identityHeaders[idx].value
          draft.identityHeaders[idx].value = currentVal === '' ? token : currentVal + token
          draw()
        }
        if (showInlineJsonImport && !jsonInputEl) {
          jsonInputEl = h('textarea', {
            class: 'mono paste-area',
            rows: 4,
            spellcheck: false,
            value: jsonText,
            placeholder: '{"mcpServers":{"my-server":{"type":"streamableHttp","url":"https://...","headers":{"Authorization":"Bearer ..."}}}}',
            oninput: (e) => {
              jsonText = e.target.value
              if (jsonApplyBtn) jsonApplyBtn.disabled = jsonText.trim() === ''
              if (jsonError !== '') { jsonError = ''; drawJsonFeedback() }
            },
          })
          jsonApplyBtn = button(t('解析并填入'), {
            kind: 'small',
            disabled: jsonText.trim() === '',
            onclick: applyJsonImport,
          })
        } else if (showInlineJsonImport && jsonInputEl) {
          jsonInputEl.value = jsonText
          if (jsonApplyBtn) jsonApplyBtn.disabled = jsonText.trim() === ''
        }
        drawJsonFeedback()
        const showTopFeedback = !showInlineJsonImport && (jsonUnsupported || jsonIgnored.length > 0)
        host.replaceChildren(...[
          showInlineJsonImport && h('div', { class: 'mcp-json-import' },
            h('div', { class: 'mcp-json-head' },
              h('div', { class: 'label' }, t('从 JSON 配置粘贴导入')),
              h('div', { class: 'help' }, t('支持粘贴 Claude / Cursor 风格的 mcpServers JSON（可含代码块围栏），自动识别名称、传输方式、地址与请求头'))),
            jsonInputEl,
            h('div', { class: 'mcp-json-actions' }, jsonApplyBtn),
            jsonFeedbackHost),
          showTopFeedback && jsonFeedbackHost,
          h('div', { class: 'field-row' },
            field(t('名称'), h('input', { value: draft.title, placeholder: 'Context7', oninput: (e) => { draft.title = e.target.value } })),
            field('MCP ID', idInput, creating ? t('字母、数字、下划线或连字符，创建后不可修改') : null, idError)),
          field(t('简介'), h('input', { value: draft.description, placeholder: t('一句话说明用途'), oninput: (e) => { draft.description = e.target.value } })),
          field(t('传输协议'), select([['streamable-http', t('Streamable HTTP（远程服务）')], ['stdio', t('Stdio（本地命令）')]], draft.transport, (v) => { draft.transport = v; if (v === 'stdio') draft.proxy = false; draw() }, t('传输协议'))),
          draft.transport === 'streamable-http' && [
            field(t('服务地址'), urlInput, null, urlError),
            field(t('请求头（可选）'), h('textarea', { rows: 2, class: 'mono', value: draft.headersText, placeholder: 'Authorization=Bearer sk-…', oninput: (e) => { draft.headersText = e.target.value } }), t('每行一条，格式为 Header=Value。已保存的密钥以掩码显示，保持不变则沿用原值')),
            field(t('服务端代理'), h('label', { class: 'check' + (draft.proxy ? ' on' : '') },
              h('input', {
                type: 'checkbox',
                checked: draft.proxy,
                disabled: ctx.me.gateway !== 'direct',
                onchange: (e) => { draft.proxy = e.target.checked; draw() },
              }),
              h('div', {},
                h('div', { class: 'check-title' }, t('通过服务端代理（隐藏密钥并统计用量）')),
                h('div', { class: 'check-desc' }, t('开启后，真实地址与密钥仅保存在服务端，客户端改由服务端转发请求，并支持权限校验、调用限额与用量统计')))),
            ctx.me.gateway !== 'direct' ? t('仅内置托管模式（DSMATRIX_GATEWAY=direct）支持 MCP 服务端代理') : null),
            draft.proxy && field(t('透传员工身份头（服务端注入，防篡改）'), h('div', {},
              ...draft.identityHeaders.map((rule, index) => h('div', { class: 'field-row mcp-identity-row' },
                h('input', {
                  class: 'mono', value: rule.header, placeholder: 'X-Employee-Id',
                  oninput: (e) => { rule.header = e.target.value; identityError.textContent = '' },
                }),
                h('input', {
                  class: 'mono', value: rule.value, placeholder: '{{user.attr.employee_id}}',
                  onfocus: () => { lastTemplateInput = index },
                  oninput: (e) => { rule.value = e.target.value; lastTemplateInput = index; identityError.textContent = '' },
                }),
                h('label', { class: 'title-line mcp-required-toggle' },
                  h('input', { type: 'checkbox', checked: rule.required, onchange: (e) => { rule.required = e.target.checked } }),
                  t('必填')),
                button(t('删除'), { kind: 'small ghost', onclick: () => { draft.identityHeaders.splice(index, 1); draw() } }))),
              h('div', { class: 'title-line mcp-identity-actions' },
                button(t('添加身份头'), { kind: 'small', iconName: 'plus', onclick: () => {
                  draft.identityHeaders.push(draft.identityHeaders.length === 0 ? { header: 'X-Employee-Id', value: '{{user.attr.employee_id}}', required: true } : { header: '', value: '', required: false })
                  draw()
                } }),
                ...templateVars.map(token => h('button', {
                  type: 'button',
                  class: 'chip mono mcp-var-chip',
                  'data-tooltip': t('点击插入变量'),
                  onclick: () => insertVar(token),
                }, token)))),
            t('每次请求时由服务端根据当前登录成员实时渲染并覆盖上游请求头；开启「必填」时若成员缺少对应属性将拒绝转发'),
            identityError),
          ],
          draft.transport === 'stdio' && [
            h('div', { class: 'field-row' },
              field(t('启动命令'), cmdInput, null, cmdError),
              field(t('工作目录（可选）'), h('input', { value: draft.cwd, class: 'mono', placeholder: t('默认工作区'), oninput: (e) => { draft.cwd = e.target.value } }))),
            field(t('启动参数（每行一个）'), h('textarea', { rows: 3, class: 'mono', value: draft.argsText, placeholder: '-y\n@playwright/mcp@0.0.86', oninput: (e) => { draft.argsText = e.target.value } })),
            field(t('环境变量（可选）'), h('textarea', { rows: 2, class: 'mono', value: draft.envText, placeholder: 'API_KEY=…', oninput: (e) => { draft.envText = e.target.value } }), t('每行一条，格式为 KEY=VALUE。已保存的密钥以掩码显示，保持不变则沿用原值')),
          ],
          field(t('运行状态'), checkboxCard({
            checked: draft.enabled,
            title: t('启用该 MCP 服务'),
            description: t('停用后暂不下发给员工，但保留当前配置'),
            onchange: (checked) => { draft.enabled = checked },
          })),
          field(t('下发方式'), h('div', { class: 'checks three' }, Object.entries(DISTRIBUTION).map(([value, info]) => h('label', { class: 'check' + (draft.distribution === value ? ' on' : '') },
            h('input', { type: 'radio', name: 'mcp-dist', checked: draft.distribution === value, onchange: () => { draft.distribution = value; draw() } }),
            h('div', {}, h('div', { class: 'check-title' }, info.label), h('div', { class: 'check-desc' }, info.help)))))),
        ].flat().filter(Boolean))
      }
      draw()
      return { body: host, actions: [button(t('取消'), { onclick: () => close() }), save] }
    },
  })
}
