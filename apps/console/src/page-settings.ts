import { lang, t, tf } from './i18n.ts'
import { api, apiDownload, guardDownload, isApiError } from './api.ts'
import { badge, callout, copyButton, h, icon, pageHead, panel, segmentedControl, tabs, toast } from './ui.ts'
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
  publishedVersion?: string | null
  url?: string
}

interface JoinAddressResponse {
  address: string
  secure?: boolean
  hasCustomCa?: boolean
  downloadPortal?: DownloadPortalInfo | null
}

interface IdentitySummaryResponse {
  signIn: readonly unknown[]
}

interface SettingsPageContext {
  me: {
    organization?: {
      allowPersonal?: boolean
    } | null
  }
  query: URLSearchParams
  signal?: AbortSignal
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

  const gaps: HTMLAnchorElement[] = []
  if (!users.some(user => user.status === 'active')) gaps.push(h('a', { href: '#/members' }, t('在职成员')))
  if (identity.signIn.length === 0) gaps.push(h('a', { href: '#/identity' }, t('登录方式')))
  if (bindings.length === 0) gaps.push(h('a', { href: '#/profiles' }, t('已分配的场景包')))

  const portalEnabled = joining.downloadPortal?.enabled === true
  const portalUrl = joining.downloadPortal?.url ?? ''
  const portalReady = portalEnabled && Boolean(joining.downloadPortal?.publishedVersion)
  const noticeText = portalReady
    ? tf('大家好：\n\n公司现已启用 DSMatrix 作为工作 AI 助手，请按以下步骤加入组织：\n\n1. 访问内网下载门户获取并安装 DSMatrix：{portalUrl}\n2. 首次启动在欢迎页直接点击「加入组织」（若已在使用个人模式，请打开左侧「桌面设置 → 企业组织」），粘贴以下加入地址：\n   {address}\n3. 使用公司账号登录。登录完成后，公司的模型、插件和 Skill 配置将自动同步到你的电脑（日常可在「企业工作台」查看模型、Skill、MCP 和额度）。\n\n如有疑问，请联系 IT 支持。', { portalUrl, address: joining.address })
    : tf('大家好：\n\n公司现已启用 DSMatrix 作为工作 AI 助手，请按以下步骤加入组织：\n\n1. 在电脑上安装并打开 DSMatrix。\n2. 首次启动在欢迎页直接点击「加入组织」（若已在使用个人模式，请打开左侧「桌面设置 → 企业组织」），粘贴以下加入地址：\n   {address}\n3. 使用公司账号登录。登录完成后，公司的模型、插件和 Skill 配置将自动同步到你的电脑（日常可在「企业工作台」查看模型、Skill、MCP 和额度）。\n\n如有疑问，请联系 IT 支持。', { address: joining.address })

  const modeSwitch = h('div', { class: 'filters' },
    segmentedControl([
      { id: 'self', label: t('员工自助加入（推荐）'), href: here({ mode: 'self' }) },
      { id: 'mdm', label: t('MDM 批量部署'), href: here({ mode: 'mdm' }) },
    ], mode, { ariaLabel: t('接入方式') }))

  const portalStatusRow = h('div', { class: 'title-line portal-inline-status' },
    badge(portalReady ? t('下载门户已就绪') : portalEnabled ? t('下载门户已开启（待发布版本）') : t('下载门户未开启'), portalReady ? 'ok' : 'plain'),
    portalReady && h('a', { href: portalUrl, target: '_blank', rel: 'noreferrer', class: 'mono' }, portalUrl),
    h('a', { class: 'btn small ghost', href: '#/updates' }, portalEnabled ? t('管理下载门户') : t('前往开启下载门户')),
  )

  const selfView = [
    panel({
      title: t('加入地址'),
      description: t('新安装可在欢迎页直接点击「加入组织」；个人模式用户可在「桌面设置 → 企业组织」粘贴地址（支持整段通知消息或 dsmatrix://join 链接）'),
      body: [
        h('div', { class: 'title-line' }, h('code', { class: 'mono' }, joining.address), copyButton(joining.address)),
        gaps.length > 0 && h('div', { class: 'callout warn' }, icon('alert'), h('div', {},
          t('配置尚未就绪，员工加入后暂无法收到配置，缺少：'), gaps.flatMap((link, index): Child[] => (index === 0 ? [link] : [lang === 'en' ? ', ' : '、', link])))),
        portalStatusRow,
        h('p', { class: 'muted' }, t('地址末尾的校验码用于验证组织身份，请通过邮件或企业 IM 等可信渠道发送给员工')),
        ...(joining.secure ? [] : [callout('warn', t('当前使用 HTTP 协议，员工必须通过含校验码的完整地址加入。为保障凭据传输安全，建议尽快启用 HTTPS'))]),
        ...(joining.secure && joining.hasCustomCa === true ? [callout('info', t('服务端已配置企业自定义 CA（DSMATRIX_TLS_CA_FILE）。员工粘贴上方含校验码的完整加入地址即可自动建立应用内信任，无需向操作系统导入根证书。'))] : []),
      ],
    }),
    panel({
      title: t('员工通知模板'),
      description: portalReady ? t('已自动附带内网下载门户链接，可直接发送至企业 IM 或邮件') : t('开启下载门户并发布版本后，通知模板将自动附带内网安装包下载地址'),
      actions: [copyButton(noticeText)],
      body: h('pre', { class: 'code notice-text' }, noticeText),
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
        h('div', { class: 'filters' },
          segmentedControl([
            { id: '0', label: t('禁止个人模式（公司设备）'), href: here({ personal: '0' }) },
            { id: '1', label: t('允许个人模式（个人设备）'), href: here({ personal: '1' }) },
          ], personal ? '1' : '0', { small: true, ariaLabel: t('个人模式权限') })),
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

  ctx.render([{ label: t('设备与分发') }], [
    pageHead({ title: t('设备与分发') }),
    tabs([
      { id: 'devices', label: t('已接入设备'), href: '#/devices' },
      { id: 'distribution', label: t('员工接入'), href: '#/distribution' },
      { id: 'updates', label: t('客户端与运行时'), href: '#/updates' },
    ], 'distribution'),
    modeSwitch,
    ...(mode === 'mdm' ? mdmView : selfView),
    governanceHint,
  ])
}
