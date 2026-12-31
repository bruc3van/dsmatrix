import { lang, t, tf } from './i18n.ts'
import { api, apiDownload, guardDownload, isApiError } from './api.ts'
import {
  badge, busy, callout, copyButton, deviceNavTabs, h, icon, pageHead, panel, segmentedControl, settingRow, switchControl, toast,
} from './ui.ts'
import type { Child } from './ui.ts'
import type { BindingRecord, ConsoleUserRecord } from './types.ts'

interface PlatformDeployGuide {
  label: string
  dir: string
  steps: readonly string[]
  command: (file: string) => string
}

interface EnrollmentResponse {
  server: string
  organization: { name: string }
  keys: readonly { keyId: string }[]
  [key: string]: unknown
}

interface DownloadPortalInfo {
  enabled?: boolean
  showJoinAddress?: boolean
  publishedVersion?: string | null
  url?: string
}

interface CloudWorkspaceEntryInfo {
  enabled?: boolean
  url?: string
}

interface JoinAddressResponse {
  address: string
  secure?: boolean
  loopback?: boolean
  hasCustomCa?: boolean
  updateMode?: string
  downloadPortal?: DownloadPortalInfo | null
  cloudWorkspace?: CloudWorkspaceEntryInfo | null
}

interface IdentitySummaryResponse {
  signIn: readonly unknown[]
}

interface RevisionResponse {
  revision?: number
}

interface SettingsPageContext {
  me: {
    organization?: {
      allowPersonal?: boolean
      revision?: number
    } | null
  }
  query: URLSearchParams
  signal?: AbortSignal
  canWrite: () => boolean
  refresh: () => Promise<void>
  render: (crumbs: readonly { label: string; href?: string }[], content: Child) => void
}

const PLATFORMS: Record<'macos' | 'windows' | 'linux', PlatformDeployGuide> = {
  macos: {
    label: 'macOS',
    dir: '/Library/Application Support/DSMatrix',
    steps: [
      t('通过 MDM（Jamf、Kandji、Intune 等）将 enrollment.json 推送至以下目录，或在安装包的 postinstall 脚本中写入'),
      t('该目录仅管理员可写，员工无法修改；客户端下次启动时将自动进入企业模式'),
    ],
    command: (file: string) => 'sudo mkdir -p "/Library/Application Support/DSMatrix" && sudo cp ' + file + ' "/Library/Application Support/DSMatrix/enrollment.json"',
  },
  windows: {
    label: 'Windows',
    dir: '%ProgramData%\\DSMatrix',
    steps: [
      t('通过 Intune、SCCM 或组策略将 enrollment.json 复制到以下目录'),
      t('普通用户对该目录仅有只读权限；客户端下次启动时将自动进入企业模式'),
    ],
    command: (file: string) => 'New-Item -ItemType Directory -Force "$env:ProgramData\\DSMatrix"; Copy-Item ' + file + ' "$env:ProgramData\\DSMatrix\\enrollment.json"',
  },
  linux: {
    label: 'Linux',
    dir: '/etc/dsmatrix',
    steps: [
      t('通过 Ansible、Salt 等配置管理工具，或在 DEB 安装后脚本中写入'),
      t('客户端下次启动时将自动进入企业模式'),
    ],
    command: (file: string) => 'sudo install -D -m 0644 ' + file + ' /etc/dsmatrix/enrollment.json',
  },
}

function resolvePlatform(value: string): PlatformDeployGuide {
  if (value === 'windows') return PLATFORMS.windows
  if (value === 'linux') return PLATFORMS.linux
  return PLATFORMS.macos
}

export async function renderDistribution(ctx: SettingsPageContext): Promise<void> {
  const orgAllowPersonal = ctx.me.organization?.allowPersonal !== false
  const writable = ctx.canWrite()
  const personal = ctx.query.get('personal') === '1'
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [enrollment, joining, users, identity, bindings] = await Promise.all([
    api<EnrollmentResponse>('GET', '/admin/api/enrollment' + (personal ? '?personal=1' : ''), undefined, reqOpts),
    api<JoinAddressResponse>('GET', '/admin/api/join-address', undefined, reqOpts),
    api<ConsoleUserRecord[]>('GET', '/admin/api/users', undefined, reqOpts),
    api<IdentitySummaryResponse>('GET', '/admin/api/identity', undefined, reqOpts),
    api<BindingRecord[]>('GET', '/admin/api/bindings', undefined, reqOpts),
  ])

  const mode = ctx.query.get('mode') === 'mdm' ? 'mdm' : 'self'
  const platform = ctx.query.get('os') ?? 'macos'
  const here = (changes: Record<string, string>): string => {
    const query = new URLSearchParams({ mode, os: platform, ...(personal ? { personal: '1' } : {}), ...changes })
    if (query.get('personal') !== '1') query.delete('personal')
    if (query.get('mode') === 'self') query.delete('mode')
    return '#/distribution' + (query.toString() ? '?' + query.toString() : '')
  }

  const chosen = resolvePlatform(platform)
  const command = chosen.command('enrollment.json')

  const portalEnabled = joining.downloadPortal?.enabled === true
  const portalShowJoinAddress = joining.downloadPortal?.showJoinAddress !== false
  const portalUrl = joining.downloadPortal?.url ?? ''
  const publishedVersion = joining.downloadPortal?.publishedVersion ?? null
  const portalReady = portalEnabled && Boolean(publishedVersion)
  const isIntranetHttp = joining.secure === false && joining.loopback !== true
  const cloudEnabled = joining.cloudWorkspace?.enabled === true
  const cloudUrl = joining.cloudWorkspace?.url ?? ''

  const gaps: HTMLAnchorElement[] = []
  if (!users.some(user => user.status === 'active')) gaps.push(h('a', { href: '#/members' }, t('在职成员')))
  if (identity.signIn.length === 0) gaps.push(h('a', { href: '#/identity' }, t('登录方式')))
  if (bindings.length === 0) gaps.push(h('a', { href: '#/profiles' }, t('已分配的场景包')))
  const hostedReleaseMissing = joining.updateMode === 'hosted' && !publishedVersion

  const savePortal = (
    patch: Record<string, unknown>,
    btn: HTMLButtonElement | null | undefined,
    message: string,
    onCommitted?: () => void,
  ) => busy(btn, async () => {
    const res = await api<RevisionResponse>('PATCH', '/admin/api/client-updates/portal', patch)
    if (ctx.me.organization && res.revision !== undefined) ctx.me.organization.revision = res.revision
    onCommitted?.()
    toast(message)
    await ctx.refresh()
  })

  let includeCloudInNotice = cloudEnabled
  const buildNoticeText = (): string => {
    const desktopBlock = portalReady
      ? tf('大家好：\n\n公司现已启用 DSMatrix 作为工作 AI 助手，请按以下步骤加入组织：\n\n1. 访问内网下载门户获取并安装 DSMatrix：{portalUrl}\n2. 首次启动在欢迎页直接点击「加入组织」（若已在使用个人模式，请打开左侧「桌面设置 → 企业组织」），粘贴以下加入地址：\n   {address}\n3. 使用公司账号登录。登录完成后，公司的模型、插件和 Skill 配置将自动同步到你的电脑（日常可在「企业工作台」查看模型、Skill、MCP 和额度）。', { portalUrl, address: joining.address })
      : tf('大家好：\n\n公司现已启用 DSMatrix 作为工作 AI 助手，请按以下步骤加入组织：\n\n1. 在电脑上安装并打开 DSMatrix。\n2. 首次启动在欢迎页直接点击「加入组织」（若已在使用个人模式，请打开左侧「桌面设置 → 企业组织」），粘贴以下加入地址：\n   {address}\n3. 使用公司账号登录。登录完成后，公司的模型、插件和 Skill 配置将自动同步到你的电脑（日常可在「企业工作台」查看模型、Skill、MCP 和额度）。', { address: joining.address })
    const parts = [desktopBlock]
    if (cloudEnabled && includeCloudInNotice && cloudUrl !== '') {
      parts.push(tf('免安装云端入口：如暂不便安装桌面端，也可在浏览器直接访问 {cloudUrl} 并使用公司账号登录云端工作区。', { cloudUrl }))
    }
    parts.push(t('如有疑问，请联系 IT 支持。'))
    return parts.join('\n\n')
  }

  const noticeCopyHost = h('span')
  const noticePre = h('pre', { class: 'code notice-text' })
  const syncNoticeView = (): void => {
    const text = buildNoticeText()
    noticePre.textContent = text
    noticeCopyHost.replaceChildren(copyButton(text))
  }
  syncNoticeView()

  const modeSwitch = h('div', { class: 'filters' },
    segmentedControl([
      { id: 'self', label: t('员工自助加入（推荐）'), href: here({ mode: 'self' }) },
      { id: 'mdm', label: t('MDM 批量部署'), href: here({ mode: 'mdm' }) },
    ], mode, { ariaLabel: t('接入方式') }))

  const readinessBanner = gaps.length > 0
    ? h('div', { class: 'callout warn' }, icon('alert'), h('div', {},
        t('配置尚未就绪，员工加入后暂无法收到配置，缺少：'),
        gaps.flatMap((link, index): Child[] => (index === 0 ? [link] : [lang === 'en' ? ', ' : '、', link]))))
    : null
  const hostedReleaseNotice = hostedReleaseMissing && !portalEnabled
    ? callout('info', h('div', { class: 'title-line' },
        h('span', {}, t('当前为服务端托管更新模式，但尚未发布客户端版本（不影响加入组织与接收配置，发布后托管下载与自动升级生效）。')),
        h('a', { class: 'btn small ghost', href: '#/updates' }, t('前往上传并发布版本'))))
    : null

  const portalDetailNodes: Child[] = []
  if (portalEnabled) {
    portalDetailNodes.push(
      h('div', { class: 'portal-inline-status' },
        badge(publishedVersion ? tf('当前发布 v{ver}', { ver: publishedVersion }) : t('待发布版本'), publishedVersion ? 'ok' : 'warn'),
        h('code', { class: 'mono' }, portalUrl),
        copyButton(portalUrl),
        h('a', { class: 'btn small', href: portalUrl, target: '_blank', rel: 'noreferrer' }, icon('externalLink'), t('打开门户'))),
      settingRow({
        title: t('在下载门户展示加入地址'),
        description: t('关闭后门户仅提供安装包下载，不包含组织加入地址'),
        controlText: portalShowJoinAddress ? t('已展示') : t('已隐藏'),
        control: switchControl({
          checked: portalShowJoinAddress,
          disabled: !writable,
          label: t('在下载门户展示加入地址'),
          onchange: (next, event, setChecked) => {
            void savePortal(
              { showJoinAddress: next },
              event.currentTarget as HTMLButtonElement,
              next ? t('已在下载门户展示首次接入指引') : t('已隐藏下载门户内的加入地址'),
              () => { setChecked(next) },
            )
          },
        }),
      }),
    )
    if (portalShowJoinAddress && isIntranetHttp) {
      portalDetailNodes.push(callout('warn', t('当前下载门户通过内网 HTTP 访问。如对页面篡改有安全要求，请关闭「展示加入地址」，并通过企业 IM 或邮件单独发送带校验码的加入地址。')))
    }
    if (!publishedVersion) {
      portalDetailNodes.push(callout('info', h('div', { class: 'title-line' },
        h('span', {}, t('当前尚未发布任何客户端版本，门户将显示空态提示。发布版本后门户会自动展示对应平台下载链接。')),
        h('a', { class: 'btn small ghost', href: '#/updates' }, t('前往上传并发布版本')))))
    }
    portalDetailNodes.push(h('p', { class: 'muted' },
      t('下载并发与限速配置位于'), ' ', h('a', { href: '#/updates' }, t('版本与升级'))))
  } else {
    portalDetailNodes.push(h('p', { class: 'muted' }, t('默认关闭。需要进行首次冷安装分发或处理手动覆盖升级时按需开启，用完可随时关闭，不影响已安装设备的应用内自动更新。')))
  }

  const selfView = [
    panel({
      title: t('客户端获取与组织接入'),
      description: t('先为员工提供客户端下载或云端工作区入口，再通过加入地址完成企业组织绑定'),
      body: [
        settingRow({
          title: t('客户端下载门户'),
          description: t('供员工免登录下载当前发布版本的安装包，用于首次冷安装或手动覆盖升级'),
          controlText: badge(portalEnabled ? t('已开启') : t('已关闭'), portalEnabled ? 'ok' : 'plain'),
          noDivider: true,
          control: switchControl({
            checked: portalEnabled,
            disabled: !writable,
            label: t('开启客户端下载门户'),
            tooltip: portalEnabled ? t('关闭下载门户') : t('开启下载门户'),
            onchange: (next, event, setChecked) => {
              void savePortal(
                { enabled: next },
                event.currentTarget as HTMLButtonElement,
                next ? t('已开启客户端下载门户') : t('已关闭客户端下载门户'),
                () => { setChecked(next) },
              )
            },
          }),
        }),
        ...portalDetailNodes,
        h('div', { class: 'subsection' },
          h('div', { class: 'section-title' }, t('加入地址')),
          h('p', { class: 'section-desc' }, t('新安装可在欢迎页直接点击「加入组织」；个人模式用户可在「桌面设置 → 企业组织」粘贴地址（支持整段通知消息或 dsmatrix://join 链接）')),
          h('div', { class: 'title-line' }, h('code', { class: 'mono' }, joining.address), copyButton(joining.address)),
          h('p', { class: 'muted' }, t('地址末尾的校验码用于验证组织身份，请通过邮件或企业 IM 等可信渠道发送给员工')),
          ...(joining.secure ? [] : [callout('warn', t('当前使用 HTTP 协议，员工必须通过含校验码的完整地址加入。为保障凭据传输安全，建议尽快启用 HTTPS'))]),
          ...(joining.secure && joining.hasCustomCa === true ? [callout('info', t('服务端已配置企业自定义 CA（DSMATRIX_TLS_CA_FILE）。员工粘贴上方含校验码的完整加入地址即可自动建立应用内信任，无需向操作系统导入根证书。'))] : [])),
        ...(cloudEnabled
          ? [h('div', { class: 'subsection' },
              h('div', { class: 'section-title' }, t('云端工作区统一入口')),
              h('p', { class: 'section-desc' }, t('员工无需安装桌面客户端，在浏览器登录公司账号后即可使用托管 Web 工作区或云端虚拟桌面')),
              h('div', { class: 'title-line' },
                h('code', { class: 'mono' }, cloudUrl),
                copyButton(cloudUrl),
                h('a', { class: 'btn small ghost', href: '#/workspaces' }, t('管理工作区'))))]
          : []),
      ],
    }),
    panel({
      title: t('员工通知模板'),
      description: portalReady
        ? t('已自动附带内网下载门户链接，可直接发送至企业 IM 或邮件')
        : t('开启下载门户并发布版本后，通知模板将自动附带内网安装包下载地址'),
      actions: [noticeCopyHost],
      body: [
        cloudEnabled && settingRow({
          title: t('在通知中包含云端工作区入口'),
          description: t('在通知末尾附带免安装浏览器入口，便于员工按需直接使用云端工作区'),
          noDivider: true,
          control: switchControl({
            checked: includeCloudInNotice,
            label: t('在通知中包含云端工作区入口'),
            onchange: (next, _ev, setChecked) => {
              includeCloudInNotice = next
              setChecked(next)
              syncNoticeView()
            },
          }),
        }),
        noticePre,
      ].filter(Boolean),
    }),
  ]

  const mdmActions: Child[] = []
  if (joining.hasCustomCa === true) {
    mdmActions.push(h('a', {
      class: 'btn small',
      href: '/admin/api/tls-ca.pem',
      download: 'ca.pem',
      onclick: (event: MouseEvent) => {
        event.preventDefault()
        const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
        void guardDownload(target, () => apiDownload('/admin/api/tls-ca.pem', 'ca.pem')).catch((error: unknown) => {
          if (!isApiError(error) || error.status !== 401) {
            toast((error instanceof Error && error.message) || t('下载失败'), 'bad')
          }
        })
      },
    }, icon('download'), t('下载 ca.pem')))
  }
  mdmActions.push(h('a', {
    class: 'btn primary small',
    href: '/admin/api/enrollment' + (personal ? '?personal=1' : ''),
    download: 'enrollment.json',
    onclick: (event: MouseEvent) => {
      event.preventDefault()
      const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
      void guardDownload(target, () => apiDownload('/admin/api/enrollment' + (personal ? '?personal=1' : ''), 'enrollment.json')).catch((error: unknown) => {
        if (!isApiError(error) || error.status !== 401) {
          toast((error instanceof Error && error.message) || t('下载失败'), 'bad')
        }
      })
    },
  }, icon('download'), t('下载 enrollment.json')))

  const mdmView = [
    panel({
      title: t('配置文件 enrollment.json'),
      description: t('按设备归属选择个人模式权限，下载后部署至系统目录'),
      actions: mdmActions,
      body: [
        settingRow({
          title: t('允许个人模式（个人设备）'),
          description: t('关闭适用于公司配发设备，禁止登录前跳过企业接入；开启适用于自带设备'),
          controlText: personal ? t('允许') : t('禁止'),
          noDivider: true,
          control: switchControl({
            checked: personal,
            label: t('允许个人模式（个人设备）'),
            onchange: (next) => {
              location.hash = here({ personal: next ? '1' : '0' })
            },
          }),
        }),
        h('dl', { class: 'props' },
          h('dt', {}, t('服务地址')), h('dd', { class: 'mono' }, enrollment.server),
          h('dt', {}, t('组织')), h('dd', {}, enrollment.organization.name),
          h('dt', {}, t('个人模式')), h('dd', {}, personal ? t('允许') : t('禁止')),
          h('dt', {}, t('签名公钥')), h('dd', {}, tf('{n} 把', { n: enrollment.keys.length }), h('span', { class: 'faint mono' }, ' / ' + enrollment.keys.map(key => key.keyId).join(', ')))),
        joining.hasCustomCa === true && callout('info', t('已配置企业自定义 CA，请将下载的 ca.pem 与 enrollment.json 置于同一系统托管目录。')),
        h('details', { class: 'details-box' },
          h('summary', {}, t('查看 JSON 内容（不含密钥）')),
          h('pre', { class: 'code' }, JSON.stringify(enrollment, null, 2))),
      ],
    }),
    panel({
      title: t('系统目录与安装命令'),
      body: [
        h('div', { class: 'filters' },
          segmentedControl(
            Object.entries(PLATFORMS).map(([id, item]) => ({ id, label: item.label, href: here({ os: id }) })),
            platform,
            { small: true, ariaLabel: t('目标操作系统') },
          )),
        h('ol', { class: 'muted' }, chosen.steps.map(step => h('li', {}, step))),
        h('div', { class: 'field' }, h('div', { class: 'label' }, t('放置目录')), h('div', { class: 'title-line' }, h('code', { class: 'mono' }, chosen.dir), copyButton(chosen.dir))),
        h('div', { class: 'field' }, h('div', { class: 'label' }, t('安装命令')), h('pre', { class: 'code' }, command), h('div', { class: 'inline-add' }, copyButton(command))),
      ],
    }),
  ]

  const governanceHint = callout('info', h('div', { class: 'title-line' },
    h('span', {}, tf('设备上限、静默超时、三员分立与个人模式策略（当前{mode}）已统一收归「安全防护 → 访问与治理」', { mode: orgAllowPersonal ? t('允许个人模式') : t('禁止个人模式') })),
    h('a', { class: 'btn small ghost', href: '#/security/governance' }, t('前往访问与治理'))))

  ctx.render([{ label: t('终端与工作区') }], [
    pageHead({ title: t('终端与工作区') }),
    deviceNavTabs('distribution'),
    readinessBanner,
    hostedReleaseNotice,
    modeSwitch,
    ...(mode === 'mdm' ? mdmView : selfView),
    governanceHint,
  ].filter(Boolean))
}
