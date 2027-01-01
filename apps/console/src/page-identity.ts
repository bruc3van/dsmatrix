// Identity sources (ADR-0008): visual IM directory & SSO setup (Feishu, DingTalk, WeCom, OIDC) + live directory sync.
import { lang, t, tf } from './i18n.ts'
import { api, errorMessage } from './api.ts'
import { duration, full } from './format.ts'
import {
  badge, busy, button, callout, confirmAction, copyButton, empty, field, h, openDialog, pageHead, panel,
  setFieldError, skeletonList, table, tabs, timeCell, toast, type Child,
} from './ui.ts'
import type { ConsoleContext, OutboundPolicySummary } from './types.ts'

export type ImProviderKind = 'feishu' | 'dingtalk' | 'wecom'
type PasswordLoginMode = 'off' | 'admins_only' | 'all'

interface Crumb {
  label: string
  href?: string
}

export interface IdentityPageContext extends Omit<ConsoleContext, 'signal' | 'refresh'> {
  signal?: AbortSignal
  render: (crumbs: readonly Crumb[], content: Child) => void
  refresh: () => Promise<void> | undefined
}

interface ImProviderDef {
  id: ImProviderKind
  title: () => string
  desc: () => string
  consoleUrl: string
  consoleLabel: () => string
  tip: () => string
}

interface SetupPermissionItem {
  name: string
  id: string
  optional?: boolean
}

interface SetupStepDef {
  title: () => string
  desc: () => string
  items?: readonly SetupPermissionItem[]
  copyLines?: ReadonlyArray<() => string>
}

interface SetupGuideDef {
  summaryTitle: () => string
  summaryHint: () => string
  intro: () => string
  copyTitle: () => string
  steps: readonly SetupStepDef[]
}

interface DirectoryRunSummary {
  departmentsCreated?: number
  departmentsUpdated?: number
  departmentsRemoved?: number
  usersCreated?: number
  usersAdopted?: number
  usersUpdated?: number
  usersDisabled?: number
  usersEnabled?: number
  limit?: number
  unchanged?: number
}

interface DirectoryRun {
  status: string
  trigger: string
  startedAt: number
  finishedAt?: number | null
  error?: string | null
  summary?: DirectoryRunSummary | null
}

interface DirectoryPlanBlocked {
  disabling: number
  limit: number
  managedActive: number
}

interface DirectoryPlan {
  blocked: DirectoryPlanBlocked | null
  unchanged: number
  removesLastAdmin?: boolean
  users: {
    create: Array<{ name: string; email?: string | null }>
    adopt: Array<{ name: string; user: { name: string } }>
    update: Array<{ name: string; fields: string[] }>
    disable: Array<{ name: string; reason: string }>
    enable: Array<{ name: string }>
  }
  departments: {
    create: Array<{ name: string }>
    update: Array<{ name: string; was: { name: string } }>
    remove: Array<{ name: string }>
  }
}

interface ConfiguredDirectory {
  kind: ImProviderKind
  appId?: string
  lark?: boolean
  clientId?: string
  corpId?: string
  agentId?: string
  hasSecret?: boolean
  fromEnv?: boolean
}

interface ConfiguredOidc {
  issuer: string
  clientId?: string
  label?: string
  scopes?: string
  trustEmail?: boolean
  fetchUserInfo?: boolean
  captureExtraClaims?: boolean
  claimMappings?: Record<string, string>
  matchAttribute?: string
  nameClaim?: string
  emailClaim?: string
  hasSecret?: boolean
  fromEnv?: boolean
}

interface DirectoryStatusInfo {
  source: string
  intervalMinutes: number
  maxDisablePercent: number
  managed: number
  runs: DirectoryRun[]
}

interface SignInMethodInfo {
  id: string
  label: string
  labels?: Record<string, string>
  callbackUrl?: string | null
  scope?: string
}

export interface IdentityInfo {
  directory?: DirectoryStatusInfo | null
  configured?: {
    directory?: ConfiguredDirectory | null
    oidc?: ConfiguredOidc | null
  }
  callbacks?: Partial<Record<ImProviderKind | 'oidc', string>>
  passwordLoginMode?: PasswordLoginMode
  passwordLoginEnabled?: boolean
  authHealth?: {
    passwordAdminCount?: number | null
    verifiedSsoAdminCount?: number | null
  } | null
  outboundPolicy?: OutboundPolicySummary
  signIn: SignInMethodInfo[]
}

interface TestConnectionResponse {
  summary?: string
  summaries?: Record<string, string>
}

interface OrganizationPatchResponse {
  passwordLoginEnabled?: boolean
  passwordLoginMode?: PasswordLoginMode
}

export const SOURCE_LABEL: Record<string, string> = {
  feishu: t('飞书'),
  dingtalk: t('钉钉'),
  wecom: t('企业微信'),
  oidc: 'OIDC',
}

export function isAllowedOidcIssuer(value: string, outboundPolicy?: OutboundPolicySummary): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch (_invalidUrl) {
    // Reject non-URL issuer input.
    return false
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false
  if (url.protocol === 'https:') return true
  if (url.protocol !== 'http:') return false
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]') return true
  const octets = host.split('.')
  if (octets.length === 4 && Number(octets[0]) === 127 && octets.every(part => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255)) {
    return true
  }
  if (outboundPolicy === undefined) return false
  const cleanHost = host.replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  const formattedHost = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost
  const port = url.port || '80'
  const hostWithPort = `${formattedHost}:${port}`
  if (outboundPolicy.allowedPrivateHosts.some((raw) => {
    const allowed = raw.trim().toLowerCase()
    return allowed === formattedHost || allowed === cleanHost || allowed === hostWithPort
  })) {
    return true
  }
  const isIpv4 = octets.length === 4 && octets.every(part => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
  const isPrivateIpv4 = isIpv4 && (
    Number(octets[0]) === 10
    || (Number(octets[0]) === 172 && Number(octets[1]) >= 16 && Number(octets[1]) <= 31)
    || (Number(octets[0]) === 192 && Number(octets[1]) === 168)
    || (Number(octets[0]) === 100 && Number(octets[1]) >= 64 && Number(octets[1]) <= 127 && !(Number(octets[1]) === 100 && Number(octets[2]) === 100 && Number(octets[3]) === 200))
  )
  const isIpv6Ula = cleanHost.includes(':') && /^f[cd][0-9a-f]{2}:/u.test(cleanHost)
  const isAwsIpv6Imds = cleanHost.includes(':') && /^fd00:0?ec2:(?:0*:)*0?254$/u.test(cleanHost)
  const isIntranetHostname = !isIpv4 && !cleanHost.includes(':') && (
    cleanHost.endsWith('.local') || cleanHost.endsWith('.internal') || !cleanHost.includes('.')
  )
  const controlPlaneNames = new Set([
    'postgres', 'dsmatrix-postgres', 'orchestrator', 'dsmatrix-orchestrator',
    'browser-pool', 'dsmatrix-browser-pool', 'im-gateway', 'dsmatrix-im-gateway',
    'server', 'dsmatrix-server', 'runner', 'dsmatrix-runner',
  ])
  const hostLabels = cleanHost.split('.')
  const firstLabel = hostLabels[0] ?? ''
  const isControlPlane = controlPlaneNames.has(cleanHost)
    || (controlPlaneNames.has(firstLabel) && (cleanHost.endsWith('.svc') || cleanHost.endsWith('.svc.cluster.local') || hostLabels.length === 2))
  if (outboundPolicy.allowPrivateEndpoints || outboundPolicy.mode === 'allow-all') {
    return isPrivateIpv4 || isIntranetHostname || isIpv6Ula
  }
  if (outboundPolicy.mode === 'intranet') {
    return !isControlPlane && (isPrivateIpv4 || isIntranetHostname || (isIpv6Ula && !isAwsIpv6Imds))
  }
  return false
}

const IM_PROVIDERS: readonly [ImProviderDef, ImProviderDef, ImProviderDef] = [
  {
    id: 'feishu',
    title: () => t('飞书'),
    desc: () => t('同步组织架构与在职成员，支持飞书授权登录'),
    consoleUrl: 'https://open.feishu.cn/app',
    consoleLabel: () => t('打开飞书开放平台 ↗'),
    tip: () => t('在飞书开放平台创建企业自建应用，按下方清单配置权限、数据范围与回调地址，完成后发布新版本'),
  },
  {
    id: 'dingtalk',
    title: () => t('钉钉'),
    desc: () => t('同步部门架构与成员信息，支持钉钉扫码及授权登录'),
    consoleUrl: 'https://open-dev.dingtalk.com/',
    consoleLabel: () => t('打开钉钉开放平台 ↗'),
    tip: () => t('在钉钉开放平台创建企业内部应用，按下方清单配置权限、授权范围与回调地址，完成后发布新版本'),
  },
  {
    id: 'wecom',
    title: () => t('企业微信'),
    desc: () => t('同步组织架构与在职成员，支持企业微信扫码登录'),
    consoleUrl: 'https://work.weixin.qq.com/wework_admin/frame#apps',
    consoleLabel: () => t('打开企微管理后台 ↗'),
    tip: () => t('在企业微信管理后台创建自建应用，按下方清单配置可见范围、可信域名与可信 IP，并填写自建应用 Secret'),
  },
]

function imSetupChecklist(kind: ImProviderKind, callbackUrl: string, initiallyOpen: boolean): HTMLElement {
  const setupByKind: Record<ImProviderKind, SetupGuideDef> = {
    feishu: {
      summaryTitle: () => t('查看飞书后台配置清单'),
      summaryHint: () => t('权限、数据范围与回调地址'),
      intro: () => t('可复制权限名称或 ID 到飞书后台搜索开通'),
      copyTitle: () => t('飞书接入配置清单'),
      steps: [
        { title: () => t('开启「网页应用」'), desc: () => t('在「应用能力 → 网页应用」中开启，并记下 App ID 与 App Secret') },
        {
          title: () => t('开通 API 权限'),
          desc: () => t('在「权限管理 → API 权限」中逐项搜索并开通：'),
          items: [
            { name: '获取部门基础信息', id: 'contact:department.base:readonly' },
            { name: '获取通讯录部门组织架构信息', id: 'contact:department.organize:readonly' },
            { name: '获取用户基本信息', id: 'contact:user.base:readonly' },
            { name: '获取用户组织架构信息', id: 'contact:user.department:readonly' },
            { name: '获取用户受雇信息', id: 'contact:user.employee:readonly' },
            { name: '获取用户邮箱信息', id: 'contact:user.email:readonly', optional: true },
          ],
        },
        { title: () => t('设置数据权限'), desc: () => t('在「权限管理 → 数据权限」中将通讯录权限范围设为全部成员。同步需从根部门读取完整架构，仅开放部分范围会导致失败（40004）'), copyLines: [() => t('数据权限：通讯录权限范围 = 全部成员')] },
        { title: () => t('填写重定向 URL'), desc: () => t('在「安全设置 → 重定向 URL」中粘贴下方回调地址') },
        { title: () => t('发布应用版本'), desc: () => t('权限或数据范围修改后，必须发布新版本才会生效'), copyLines: [() => t('修改后需发布应用版本')] },
      ],
    },
    dingtalk: {
      summaryTitle: () => t('查看钉钉后台配置清单'),
      summaryHint: () => t('权限、授权范围与回调地址'),
      intro: () => t('可复制权限名称或 ID 到钉钉后台搜索开通'),
      copyTitle: () => t('钉钉接入配置清单'),
      steps: [
        { title: () => t('创建企业内部应用'), desc: () => t('在钉钉开放平台创建企业内部应用，并记下 Client ID、Client Secret 与 Corp ID') },
        {
          title: () => t('开通 API 权限'),
          desc: () => t('在「开发配置 → 权限管理」中逐项搜索并开通：'),
          items: [
            { name: 'Contact.User.Read', id: 'Contact.User.Read' },
            { name: '通讯录部门信息读权限', id: '通讯录部门信息读权限' },
            { name: '通讯录部门成员读权限', id: '通讯录部门成员读权限' },
          ],
        },
        { title: () => t('设置授权范围'), desc: () => t('在「权限管理 → 通讯录权限 → 授权范围」中设为全部员工，并确保应用可用范围覆盖全员。仅开放部分范围会导致失败（50002 / 50004）'), copyLines: [() => t('数据权限：通讯录授权范围 = 全部员工')] },
        { title: () => t('填写重定向 URL'), desc: () => t('在「开发配置 → 安全设置 → 重定向 URL（回调域名）」中粘贴下方回调地址') },
        { title: () => t('发布应用版本'), desc: () => t('权限或授权范围修改后，必须发布新版本才会生效'), copyLines: [() => t('修改后需发布应用版本')] },
      ],
    },
    wecom: {
      summaryTitle: () => t('查看企微后台配置清单'),
      summaryHint: () => t('可见范围、可信域名与服务器 IP'),
      intro: () => t('请对照以下清单在企业微信管理后台完成配置'),
      copyTitle: () => t('企微接入配置清单'),
      steps: [
        { title: () => t('创建自建应用'), desc: () => t('在企业微信管理后台「应用管理 → 自建」中创建应用，并记下 Corp ID、Agent ID 与 Secret') },
        { title: () => t('设置可见范围'), desc: () => t('将自建应用的「可见范围」设为全部成员（或至少覆盖需同步的完整组织架构）。范围不足会导致失败（60011 / 50002）'), copyLines: [() => t('应用可见范围 = 全部成员')] },
        { title: () => t('配置登录可信域名'), desc: () => t('开启企业微信授权登录，并将下方回调地址的域名填入 OAuth 可信域名或网页授权回调域名') },
        { title: () => t('配置可信 IP'), desc: () => t('如同步通讯录返回 60020，请将服务端公网出口 IP 加入企业可信 IP 列表') },
        { title: () => t('使用自建应用 Secret'), desc: () => t('请填写自建应用 Secret，切勿使用「通讯录同步」Secret') },
      ],
    },
  }
  const setup = setupByKind[kind]

  const copyAll = button(t('复制配置清单'), {
    kind: 'small',
    iconName: 'copy',
    onclick: () => {
      void (async () => {
        const lines = [setup.copyTitle()]
        setup.steps.forEach((item, index) => {
          lines.push(String(index + 1) + '. ' + item.title())
          for (const permission of item.items ?? []) {
            lines.push('- ' + t(permission.name) + (permission.id === permission.name ? '' : ' (' + permission.id + ')') + (permission.optional ? ' [' + t('可选') + ']' : ''))
          }
          for (const line of item.copyLines ?? []) lines.push(line())
        })
        lines.push(t('OAuth 回调地址（复制到应用后台）') + ': ' + callbackUrl)
        await navigator.clipboard.writeText(lines.join('\n'))
        toast(t('已复制'))
      })()
    },
  })
  const step = (item: SetupStepDef, extra: Child) => h('li', { class: 'feishu-step' },
    h('div', { class: 'feishu-step-title' }, item.title()),
    h('div', { class: 'feishu-step-desc' }, item.desc()),
    extra)
  return h('details', { class: 'permission-setup', open: initiallyOpen ? true : null },
    h('summary', {},
      h('span', { class: 'permission-summary-title' }, setup.summaryTitle()),
      h('span', { class: 'permission-summary-hint' }, setup.summaryHint())),
    h('div', { class: 'permission-body' },
      h('div', { class: 'permission-body-head' },
        h('div', { class: 'section-desc' }, setup.intro()),
        copyAll),
      h('ol', { class: 'feishu-steps' }, setup.steps.map((item) => step(item,
        item.items !== undefined && h('div', { class: 'permission-rows' }, item.items.map(permission => h('div', { class: 'permission-row' },
          h('div', { class: 'permission-main' },
            h('div', { class: 'permission-name' }, t(permission.name), badge(permission.optional ? t('可选') : t('必需'), permission.optional ? 'plain' : 'accent')),
            permission.id !== permission.name && h('code', { class: 'permission-id' }, permission.id)),
          copyButton(permission.id)))))))))
}

interface RunStateMeta {
  label: string
  tone: string
}

const FAILED_RUN_STATE: RunStateMeta = { label: t('失败'), tone: 'bad' }

const RUN_STATE: Record<string, RunStateMeta> = {
  running: { label: t('同步中'), tone: 'accent' },
  applied: { label: t('已同步'), tone: 'ok' },
  unchanged: { label: t('无变化'), tone: '' },
  blocked: { label: t('已暂停'), tone: 'warn' },
  failed: FAILED_RUN_STATE,
}

const TRIGGER: Record<string, string> = { schedule: t('定时'), manual: t('手动'), startup: t('启动') }

const UPDATE_FIELD_LABEL: Record<string, string> = {
  name: t('姓名'),
  email: t('邮箱'),
  department: t('部门'),
}

function runSummary(run: DirectoryRun): string {
  const s = run.summary ?? {}
  const deptChanges = [
    s.departmentsCreated ? tf('新增 {n} 个部门', { n: s.departmentsCreated }) : '',
    s.departmentsUpdated ? tf('更新 {n} 个部门', { n: s.departmentsUpdated }) : '',
    s.departmentsRemoved ? tf('移除 {n} 个部门', { n: s.departmentsRemoved }) : '',
  ].filter(Boolean)
  const parts = [
    s.usersCreated ? tf('新增 {n} 人', { n: s.usersCreated }) : '',
    s.usersAdopted ? tf('关联 {n} 人', { n: s.usersAdopted }) : '',
    s.usersUpdated ? tf('更新 {n} 人', { n: s.usersUpdated }) : '',
    s.usersDisabled ? tf('停用 {n} 人', { n: s.usersDisabled }) : '',
    s.usersEnabled ? tf('恢复 {n} 人', { n: s.usersEnabled }) : '',
    ...deptChanges,
  ].filter(Boolean)
  if (run.status === 'blocked') return tf('本次将停用 {n} 人，超过保护上限（{limit} 人），已暂停', { n: s.usersDisabled ?? 0, limit: s.limit ?? 0 })
  if (run.status === 'failed') return run.error ?? ''
  return parts.length > 0 ? parts.join('，') : tf('{n} 人与通讯录一致', { n: s.unchanged ?? 0 })
}

function planBody(plan: DirectoryPlan): Child[] {
  const u = plan.users
  const d = plan.departments
  const list = <T>(title: string, items: readonly T[], line: (item: T) => Child): Child => (items.length === 0 ? null : h('div', { class: 'plan-group' },
    h('h3', {}, title, ' ', h('span', { class: 'count' }, items.length)),
    h('ul', { class: 'plan-list' }, items.slice(0, 200).map(item => h('li', {}, line(item)))),
    items.length > 200 && h('p', { class: 'faint' }, tf('另有 {n} 项未列出', { n: items.length - 200 }))))
  const total = u.create.length + u.adopt.length + u.update.length + u.disable.length + u.enable.length + d.create.length + d.update.length + d.remove.length
  return [
    plan.blocked && callout('bad', tf('本次同步将停用 {n} 人，超过保护阈值（上限 {limit} 人，当前同步在职 {active} 人）。通常是因为应用通讯录权限范围缩小或接口返回异常，请核对无误后再强制同步', { n: plan.blocked.disabling, limit: plan.blocked.limit, active: plan.blocked.managedActive })),
    total === 0 && empty({ iconName: 'check', title: t('与通讯录一致'), text: tf('{n} 人均无变化', { n: plan.unchanged }) }),
    list(t('新增成员'), u.create, user => [user.name, user.email && h('span', { class: 'faint' }, ' / ' + user.email)]),
    list(t('关联已有成员'), u.adopt, item => [item.name, h('span', { class: 'faint' }, ' → ' + item.user.name + t('（同邮箱自动关联，保留原有角色与设备）'))]),
    list(t('更新成员'), u.update, item => [item.name, h('span', { class: 'faint' }, ' / ' + item.fields.map(fieldName => UPDATE_FIELD_LABEL[fieldName] ?? fieldName).join('、'))]),
    list(t('停用成员'), u.disable, item => [item.name, h('span', { class: 'faint' }, ' / ' + (item.reason === 'missing' ? t('已不在通讯录') : t('已离职或冻结')))]),
    plan.removesLastAdmin && callout('warn', t('本次同步将停用最后一位管理员。请先指定接任管理员，或由服务端运维人员恢复管理权限。')),
    list(t('恢复成员'), u.enable, item => item.name),
    list(t('新增部门'), d.create, dep => dep.name),
    list(t('更新部门'), d.update, dep => [dep.was.name, dep.was.name !== dep.name ? ' → ' + dep.name : h('span', { class: 'faint' }, t('（上级部门已变更）'))]),
    list(t('移除部门'), d.remove, dep => [dep.name, h('span', { class: 'faint' }, t('（成员将移至未分配部门，该部门的场景包分配也会移除）'))]),
  ]
}

async function syncNow(ctx: IdentityPageContext, force: boolean): Promise<void> {
  const run = await api<DirectoryRun>('POST', '/admin/api/identity/directory/sync', { force }, { timeoutMs: 120_000 })
  const state = RUN_STATE[run.status] ?? FAILED_RUN_STATE
  toast(state.label + (run.status === 'applied' || run.status === 'blocked' || run.status === 'failed' ? '：' + runSummary(run) : ''), run.status === 'failed' || run.status === 'blocked' ? 'bad' : '')
  void ctx.refresh()
}

function previewDialog(ctx: IdentityPageContext, source: string): Promise<boolean | undefined> {
  const host = h('div', {}, skeletonList(3))
  let plan: DirectoryPlan | undefined
  return openDialog<boolean>({
    title: tf('预览{source}同步', { source: SOURCE_LABEL[source] ?? source }),
    wide: true,
    build: (close) => {
      const apply = button(t('按预览同步'), {
        kind: 'primary',
        disabled: true,
        onclick: () => {
          void busy(apply, async () => {
            const currentPlan = plan
            if (!currentPlan) return
            if (currentPlan.blocked && !await confirmAction({ title: t('确认强制同步？'), text: tf('将立即停用 {n} 位成员，他们的登录会话、访问密钥与设备将同时失效', { n: currentPlan.blocked.disabling }), confirmLabel: t('强制同步'), typeToConfirm: String(currentPlan.blocked.disabling) })) return
            await syncNow(ctx, currentPlan.blocked !== null)
            close(true)
          })
        },
      })
      void api<DirectoryPlan>('POST', '/admin/api/identity/directory/preview', undefined, { timeoutMs: 120_000 }).then((result) => {
        plan = result
        const nodes = planBody(result).filter((item): item is Node => item instanceof Node)
        host.replaceChildren(...nodes)
        apply.disabled = result.blocked ? !ctx.canManageSecurity() : !ctx.canManageSystem()
        if (result.blocked) apply.textContent = t('确认后强制同步')
      }, (error: unknown) => {
        host.replaceChildren(callout('bad', errorMessage(error)))
      })
      return { body: host, actions: [button(t('关闭'), { onclick: () => close() }), apply] }
    },
  })
}

type ImDraftStringKey = 'appId' | 'appSecret' | 'clientId' | 'clientSecret' | 'corpId' | 'agentId' | 'secret'

interface ImDraft {
  appId: string
  appSecret: string
  lark: boolean
  clientId: string
  clientSecret: string
  corpId: string
  agentId: string
  secret: string
}

/** Visual configuration dialog for Feishu, DingTalk or WeCom — saves encrypted credentials and activates live without restart. */
export function imConfigDialog(
  ctx: IdentityPageContext,
  kind: ImProviderKind,
  info?: IdentityInfo | null,
): Promise<boolean | undefined> {
  const provider = IM_PROVIDERS.find(item => item.id === kind) ?? IM_PROVIDERS[0]
  const configuredDir = info?.configured?.directory ?? null
  const current = configuredDir?.kind === kind ? configuredDir : null
  const callbackUrl = info?.callbacks?.[kind] ?? (location.origin + '/v1/auth/' + kind + '/callback')
  const draft: ImDraft = {
    appId: current?.appId ?? '',
    appSecret: '',
    lark: current?.lark === true,
    clientId: current?.clientId ?? '',
    clientSecret: '',
    corpId: current?.corpId ?? '',
    agentId: current?.agentId ?? '',
    secret: '',
  }
  const pristine = JSON.stringify(draft)

  return openDialog<boolean>({
    title: tf('接入{source}', { source: provider.title() }),
    wide: true,
    isDirty: () => JSON.stringify(draft) !== pristine,
    build: (close) => {
      const errors: Partial<Record<ImDraftStringKey, HTMLDivElement>> = {}
      const inputs: Partial<Record<ImDraftStringKey, HTMLInputElement>> = {}
      const reqErr = (key: ImDraftStringKey): HTMLDivElement => {
        const existing = errors[key]
        if (existing) return existing
        const created = h('div', { class: 'error', role: 'alert' })
        errors[key] = created
        return created
      }
      const makeInput = (key: ImDraftStringKey, attrs: Record<string, string | boolean | null | undefined>): HTMLInputElement => {
        const el = h('input', {
          ...attrs,
          oninput: (e: Event) => {
            draft[key] = (e.target as HTMLInputElement).value
            setFieldError(el, reqErr(key), '')
          },
        })
        inputs[key] = el
        return el
      }
      const validate = (): boolean => {
        const requiredKeys: ImDraftStringKey[] = kind === 'feishu'
          ? ['appId', ...(current?.hasSecret ? [] : ['appSecret' as const])]
          : kind === 'dingtalk'
            ? ['clientId', ...(current?.hasSecret ? [] : ['clientSecret' as const]), 'corpId']
            : ['corpId', 'agentId', ...(current?.hasSecret ? [] : ['secret' as const])]
        let firstInvalid: HTMLInputElement | null = null
        for (const key of requiredKeys) {
          const inputEl = inputs[key]
          if (setFieldError(inputEl, reqErr(key), draft[key].trim() === '' ? t('请填写此项') : '')) {
            firstInvalid ??= inputEl ?? null
          }
        }
        if (firstInvalid) { firstInvalid.focus(); return false }
        return true
      }
      const buildPayload = () => (kind === 'feishu'
        ? { kind, appId: draft.appId.trim(), appSecret: draft.appSecret.trim(), lark: draft.lark }
        : kind === 'dingtalk'
          ? { kind, clientId: draft.clientId.trim(), clientSecret: draft.clientSecret.trim(), corpId: draft.corpId.trim() }
          : { kind, corpId: draft.corpId.trim(), agentId: draft.agentId.trim(), secret: draft.secret.trim() })
      const testResult = h('div')
      let testedPayload: string | null = null
      const testBtn = button(t('测试连接'), {
        onclick: () => {
          void busy(testBtn, async () => {
            if (!validate()) return
            testResult.replaceChildren()
            const payload = buildPayload()
            try {
              const res = await api<TestConnectionResponse>('POST', '/admin/api/identity/directory/test', payload, { timeoutMs: 120_000 })
              testedPayload = JSON.stringify(payload)
              testResult.replaceChildren(callout('ok', res.summaries?.[lang] || res.summary || t('连通性测试通过')))
            } catch (error) {
              testedPayload = null
              testResult.replaceChildren(callout('bad', errorMessage(error)))
            }
          })
        },
      })
      const persist = async (andSync: boolean): Promise<void> => {
        if (!validate()) return
        const payload = buildPayload()
        if (testedPayload !== JSON.stringify(payload)) {
          const confirmed = await confirmAction({
            title: t('保存未通过验证的配置？'),
            text: t('当前配置尚未通过连接测试，或测试后又发生了修改。测试仅验证应用凭证与通讯录权限，不能证明完整登录流程；但保存不可达配置可能导致正式登录验证失败。建议先测试通过。'),
            confirmLabel: t('仍然保存'),
          })
          if (!confirmed) return
        }
        await api('PUT', '/admin/api/identity/directory', payload)
        toast(tf('已接入{source}，授权登录与通讯录同步已生效', { source: provider.title() }))
        close(true)
        if (andSync) await syncNow(ctx, false)
        else void ctx.refresh()
      }
      const canSync = ctx.canManageSystem()
      const saveOnly = button(canSync ? t('仅保存') : t('保存'), {
        kind: canSync ? undefined : 'primary',
        onclick: () => { void busy(saveOnly, () => persist(false)) },
      })
      const saveAndSync = canSync
        ? button(t('保存并同步'), {
            kind: 'primary',
            onclick: () => { void busy(saveAndSync, () => persist(true)) },
          })
        : null

      const secretPlaceholder = current?.hasSecret ? t('已加密保存，留空则不修改') : t('粘贴应用 Secret')
      const fields: Child[] = kind === 'feishu'
        ? [
          h('div', { class: 'field-row' },
            field('App ID', makeInput('appId', { class: 'mono', value: draft.appId, placeholder: 'cli_a1b2c3d4e5' }), null, reqErr('appId')),
            field('App Secret', makeInput('appSecret', { type: 'password', autocomplete: 'off', placeholder: secretPlaceholder }), null, reqErr('appSecret'))),
          h('label', { class: 'check' + (draft.lark ? ' on' : '') },
            h('input', {
              type: 'checkbox',
              checked: draft.lark,
              onchange: (e: Event) => {
                const target = e.target as HTMLInputElement
                draft.lark = target.checked
                target.closest('.check')?.classList.toggle('on', draft.lark)
              },
            }),
            h('div', {}, h('div', { class: 'check-title' }, t('使用国际版 Lark')), h('div', { class: 'check-desc' }, t('使用 open.larksuite.com 接口')))),
        ]
        : kind === 'dingtalk'
          ? [
            h('div', { class: 'field-row' },
              field('Client ID (AppKey)', makeInput('clientId', { class: 'mono', value: draft.clientId, placeholder: 'dingxxxxxxxx' }), null, reqErr('clientId')),
              field('Client Secret (AppSecret)', makeInput('clientSecret', { type: 'password', autocomplete: 'off', placeholder: secretPlaceholder }), null, reqErr('clientSecret'))),
            field('Corp ID', makeInput('corpId', { class: 'mono', value: draft.corpId, placeholder: 'dingxxxxxxxx' }), t('在钉钉管理后台首页「企业信息」中查看'), reqErr('corpId')),
          ]
          : [
            h('div', { class: 'field-row' },
              field('Corp ID', makeInput('corpId', { class: 'mono', value: draft.corpId, placeholder: 'wwxxxxxxxx' }), null, reqErr('corpId')),
              field('Agent ID', makeInput('agentId', { class: 'mono', value: draft.agentId, placeholder: '1000002' }), null, reqErr('agentId'))),
            field('Secret', makeInput('secret', { type: 'password', autocomplete: 'off', placeholder: secretPlaceholder }), t('应用 Secret，加密存储于服务端'), reqErr('secret')),
          ]

      const actions: Child[] = [testBtn, button(t('取消'), { onclick: () => close() }), saveOnly]
      if (saveAndSync) actions.push(saveAndSync)

      return {
        body: [
          callout('info', h('span', {}, provider.tip(), ' ', h('a', { href: provider.consoleUrl, target: '_blank', rel: 'noreferrer' }, provider.consoleLabel()))),
          imSetupChecklist(kind, callbackUrl, current === null),
          h('div', { class: 'field' },
            h('div', { class: 'label' }, t('OAuth 回调地址（复制到应用后台）')),
            h('div', { class: 'callback-box' }, h('code', {}, callbackUrl), copyButton(callbackUrl))),
          ...fields,
          callout('info', t('「测试连接」仅验证应用凭证与通讯录 API 权限，不会验证扫码/授权登录的完整流程。保存后请完成一次真实管理员登录验证，再关闭密码应急通道。')),
          testResult,
        ],
        actions,
      }
    },
  })
}

function claimMappingsToText(mappings?: Record<string, string>): string {
  return Object.entries(mappings ?? {}).map(([k, v]) => (k === v ? k : k + '=' + v)).join('\n')
}

export function oidcConfigDialog(ctx: IdentityPageContext, info?: IdentityInfo | null): Promise<boolean | undefined> {
  const current = info?.configured?.oidc ?? null
  const callbackUrl = info?.callbacks?.oidc ?? (location.origin + '/v1/auth/oidc/callback')
  const draft = {
    issuer: current?.issuer ?? '',
    clientId: current?.clientId ?? '',
    clientSecret: '',
    label: current?.label ?? t('企业 SSO'),
    scopes: current?.scopes ?? 'openid profile email',
    trustEmail: current?.trustEmail === true,
    fetchUserInfo: current?.fetchUserInfo !== false,
    captureExtraClaims: current?.captureExtraClaims === true,
    claimMappingsText: claimMappingsToText(current?.claimMappings),
    matchAttribute: current?.matchAttribute ?? '',
    nameClaim: current?.nameClaim ?? '',
    emailClaim: current?.emailClaim ?? '',
  }
  const hasAdvanced = current !== null && (
    current.captureExtraClaims === true
    || current.fetchUserInfo === false
    || Object.keys(current.claimMappings ?? {}).length > 0
    || Boolean(current.matchAttribute)
    || Boolean(current.nameClaim)
    || Boolean(current.emailClaim)
  )
  const pristine = JSON.stringify(draft)

  return openDialog<boolean>({
    title: t('配置 OIDC 单点登录'),
    wide: true,
    isDirty: () => JSON.stringify(draft) !== pristine,
    build: (close) => {
      const issuerError = h('div', { class: 'error', role: 'alert' })
      const clientIdError = h('div', { class: 'error', role: 'alert' })
      const issuerInput = h('input', {
        class: 'mono',
        value: draft.issuer,
        placeholder: 'https://login.example.com',
        oninput: (e: Event) => { draft.issuer = (e.target as HTMLInputElement).value; setFieldError(issuerInput, issuerError, '') },
      })
      const clientIdInput = h('input', {
        class: 'mono',
        value: draft.clientId,
        oninput: (e: Event) => { draft.clientId = (e.target as HTMLInputElement).value; setFieldError(clientIdInput, clientIdError, '') },
      })
      const validateOidc = (): boolean => {
        let firstInvalid: HTMLInputElement | null = null
        if (setFieldError(issuerInput, issuerError, !isAllowedOidcIssuer(draft.issuer.trim(), info?.outboundPolicy) ? t('OIDC Issuer 须使用 https://；仅本机开发或已放行的内网地址可使用 http://，且不能包含凭据、查询参数或锚点') : '')) firstInvalid ??= issuerInput
        if (setFieldError(clientIdInput, clientIdError, draft.clientId.trim() === '' ? t('请填写 Client ID') : '')) firstInvalid ??= clientIdInput
        if (firstInvalid) { firstInvalid.focus(); return false }
        return true
      }
      const buildOidcPayload = () => ({
        issuer: draft.issuer.trim(),
        clientId: draft.clientId.trim(),
        clientSecret: draft.clientSecret,
        label: draft.label,
        scopes: draft.scopes.trim() || 'openid profile email',
        trustEmail: draft.trustEmail,
        fetchUserInfo: draft.fetchUserInfo,
        captureExtraClaims: draft.captureExtraClaims,
        claimMappings: draft.claimMappingsText,
        matchAttribute: draft.matchAttribute.trim(),
        nameClaim: draft.nameClaim.trim(),
        emailClaim: draft.emailClaim.trim(),
      })
      const testResult = h('div')
      let testedPayload: string | null = null
      const testBtn = button(t('测试连接'), {
        onclick: () => {
          void busy(testBtn, async () => {
            if (!validateOidc()) return
            testResult.replaceChildren()
            const payload = buildOidcPayload()
            try {
              const res = await api<TestConnectionResponse>('POST', '/admin/api/identity/oidc/test', payload, { timeoutMs: 120_000 })
              testedPayload = JSON.stringify(payload)
              testResult.replaceChildren(callout('ok', res.summaries?.[lang] || res.summary || t('连通性测试通过')))
            } catch (error) {
              testedPayload = null
              testResult.replaceChildren(callout('bad', errorMessage(error)))
            }
          })
        },
      })
      const save = button(t('保存'), {
        kind: 'primary',
        onclick: () => {
          void busy(save, async () => {
            if (!validateOidc()) return
            const payload = buildOidcPayload()
            if (testedPayload !== JSON.stringify(payload)) {
              const confirmed = await confirmAction({
                title: t('保存未通过验证的 OIDC 配置？'),
                text: t('当前配置尚未通过 Discovery/JWKS 连接测试，或测试后又发生了修改。该测试不能验证 Client Secret、Redirect URI 注册或完整登录流程，但可避免明显的不可达配置。建议先测试通过。'),
                confirmLabel: t('仍然保存'),
              })
              if (!confirmed) return
            }
            await api('PUT', '/admin/api/identity/oidc', payload)
            toast(t('已保存 OIDC 登录配置'))
            close(true)
            void ctx.refresh()
          })
        },
      })
      const checkBox = (checked: boolean, title: string, desc: string, onchange: (value: boolean) => void) => h('label', { class: 'check' + (checked ? ' on' : '') },
        h('input', {
          type: 'checkbox',
          checked,
          onchange: (e: Event) => {
            const target = e.target as HTMLInputElement
            onchange(target.checked)
            target.closest('.check')?.classList.toggle('on', target.checked)
          },
        }),
        h('div', {}, h('div', { class: 'check-title' }, title), h('div', { class: 'check-desc' }, desc)))
      return {
        body: [
          h('div', { class: 'field' },
            h('div', { class: 'label' }, t('OAuth 回调地址（Redirect URI）')),
            h('div', { class: 'callback-box' }, h('code', {}, callbackUrl), copyButton(callbackUrl))),
          h('div', { class: 'field-row' },
            field('Issuer URL', issuerInput, t('生产环境须使用 https://；仅本机开发可使用 http:// 回环地址'), issuerError),
            field(t('按钮显示名'), h('input', { value: draft.label, placeholder: t('企业 SSO'), oninput: (e: Event) => { draft.label = (e.target as HTMLInputElement).value } }))),
          h('div', { class: 'field-row' },
            field('Client ID', clientIdInput, null, clientIdError),
            field('Client Secret', h('input', { type: 'password', autocomplete: 'off', placeholder: current?.hasSecret ? t('已加密保存，留空则不修改') : t('可选（公开客户端可留空）'), oninput: (e: Event) => { draft.clientSecret = (e.target as HTMLInputElement).value } }))),
          field('Scopes', h('input', { class: 'mono', value: draft.scopes, placeholder: 'openid profile email', oninput: (e: Event) => { draft.scopes = (e.target as HTMLInputElement).value } }), t('空格分隔，默认 openid profile email；如需工号等扩展声明可在此追加自定义 scope')),
          checkBox(draft.trustEmail, t('信任未验证邮箱声明（email_verified）'), t('仅在身份提供方不返回 email_verified 且邮箱由管理员统一维护时开启'), (v) => { draft.trustEmail = v }),
          h('details', { class: 'permission-setup', open: hasAdvanced ? true : null },
            h('summary', {},
              h('span', { class: 'permission-summary-title' }, t('字段映射与扩展属性（OIDC Claims）')),
              h('span', { class: 'permission-summary-hint' }, t('接收工号等自定义字段，供成员管理与 MCP 代理透传'))),
            h('div', { class: 'permission-body' },
              checkBox(draft.fetchUserInfo, t('拉取 UserInfo 端点（userinfo_endpoint）'), t('部分身份提供方不会把工号等自定义属性放入 ID Token，开启后会自动从 UserInfo 补全'), (v) => { draft.fetchUserInfo = v }),
              checkBox(draft.captureExtraClaims, t('自动收录所有自定义声明（传什么收什么）'), t('自动保存 OIDC 返回的非保留标量字段；如同时填写下方映射表，以映射表为准'), (v) => { draft.captureExtraClaims = v }),
              field(t('扩展属性映射'), h('textarea', {
                rows: 3,
                class: 'mono',
                value: draft.claimMappingsText,
                placeholder: 'employee_id=employeeNumber\ncost_center=ext.costCenter',
                oninput: (e: Event) => { draft.claimMappingsText = (e.target as HTMLTextAreaElement).value },
              }), t('每行一条，格式为 本地属性名=OIDC声明路径（支持点号嵌套；若同名可只写字段名）')),
              h('div', { class: 'field-row' },
                field(t('首次登录属性匹配（可选）'), h('input', { class: 'mono', value: draft.matchAttribute, placeholder: 'employee_id', oninput: (e: Event) => { draft.matchAttribute = (e.target as HTMLInputElement).value } }), t('邮箱未匹配时，按该扩展属性匹配预导入成员（值必须唯一）')),
                field(t('姓名声明（可选）'), h('input', { class: 'mono', value: draft.nameClaim, placeholder: 'name', oninput: (e: Event) => { draft.nameClaim = (e.target as HTMLInputElement).value } })),
                field(t('邮箱声明（可选）'), h('input', { class: 'mono', value: draft.emailClaim, placeholder: 'email', oninput: (e: Event) => { draft.emailClaim = (e.target as HTMLInputElement).value } })))),
          ),
          callout('info', t('「测试连接」仅验证服务端到 OIDC Discovery 与 JWKS 的连通性；不会验证 Client Secret、Redirect URI 注册、scope 授权或完整登录流程。保存后请完成一次真实管理员登录验证，再关闭密码应急通道。')),
          testResult,
        ],
        actions: [testBtn, button(t('取消'), { onclick: () => close() }), save],
      }
    },
  })
}

export async function render(ctx: IdentityPageContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const info = await api<IdentityInfo>('GET', '/admin/api/identity', undefined, reqOpts)
  const writable = ctx.canManageSystem()
  const secWritable = ctx.canManageSecurity()
  const directory = info.directory ?? null
  const configuredDir = info.configured?.directory ?? null
  const configuredOidc = info.configured?.oidc ?? null
  const passwordLoginMode: PasswordLoginMode = info.passwordLoginMode ?? (info.passwordLoginEnabled === true ? 'all' : 'off')
  const passwordAdminCount = info.authHealth?.passwordAdminCount ?? null
  const verifiedSsoAdminCount = info.authHealth?.verifiedSsoAdminCount ?? null
  const sourceName = directory ? (SOURCE_LABEL[directory.source] ?? directory.source) : ''

  const disconnectDirectory = async (): Promise<void> => {
    if (!await confirmAction({ title: tf('断开{source}？', { source: sourceName }), text: t('断开后将停止通讯录自动同步并关闭该登录方式，已同步的成员与部门记录会保留'), confirmLabel: t('断开') })) return
    await busy(null, async () => { await api('DELETE', '/admin/api/identity/directory'); toast(t('已断开企业通讯录')); void ctx.refresh() })
  }
  const disconnectOidc = async (): Promise<void> => {
    if (!await confirmAction({ title: t('断开 OIDC 单点登录？'), text: t('断开后，员工将无法通过该 OIDC 入口登录'), confirmLabel: t('断开') })) return
    await busy(null, async () => { await api('DELETE', '/admin/api/identity/oidc'); toast(t('已断开 OIDC 单点登录')); void ctx.refresh() })
  }

  const imCards = h('div', { class: 'im-grid' },
    ...IM_PROVIDERS.map(provider => {
      const connected = configuredDir !== null && configuredDir.kind === provider.id
      const meta = connected
        ? (provider.id === 'feishu' ? (configuredDir.appId ?? '') : provider.id === 'dingtalk' ? (configuredDir.clientId ?? '') : (configuredDir.corpId ?? ''))
        : ''
      return h('div', { class: 'im-card' + (connected ? ' active' : '') },
        h('div', { class: 'im-card-head' },
          h('span', { class: 'im-card-title' }, provider.title()),
          connected ? badge(t('已接入'), 'ok') : badge(t('未接入'), 'plain')),
        h('div', { class: 'im-card-desc' }, provider.desc()),
        meta && h('div', { class: 'im-card-meta mono' }, meta),
        secWritable && h('div', { class: 'im-card-foot' },
          button(connected ? t('编辑配置') : t('接入'), { kind: 'small', onclick: () => { void imConfigDialog(ctx, provider.id, info) } }),
          connected && !configuredDir.fromEnv && button(t('断开'), { kind: 'small ghost', onclick: () => { void disconnectDirectory() } })))
    }),
    h('div', { class: 'im-card' + (configuredOidc ? ' active' : '') },
      h('div', { class: 'im-card-head' },
        h('span', { class: 'im-card-title' }, 'OIDC SSO'),
        configuredOidc ? badge(t('已接入'), 'ok') : badge(t('未接入'), 'plain')),
      h('div', { class: 'im-card-desc' }, t('对接 Entra ID、Okta、Keycloak、Authing 等标准 OIDC 单点登录')),
      configuredOidc && h('div', { class: 'im-card-meta mono' }, configuredOidc.issuer),
      secWritable && h('div', { class: 'im-card-foot' },
        button(configuredOidc ? t('编辑配置') : t('接入'), { kind: 'small', onclick: () => { void oidcConfigDialog(ctx, info) } }),
        configuredOidc && !configuredOidc.fromEnv && button(t('断开'), { kind: 'small ghost', onclick: () => { void disconnectOidc() } }))))

  const last = directory?.runs[0]
  const syncPanel = directory && panel({
    title: tf('{source}通讯录同步', { source: sourceName }),
    description: tf('每 {n} 分钟自动全量同步组织架构与成员；单次停用超过 {p}% 时自动暂停以防误停', { n: directory.intervalMinutes, p: directory.maxDisablePercent }),
    actions: [
      button(t('预览变更'), { kind: 'small', iconName: 'search', onclick: () => { void previewDialog(ctx, directory.source) } }),
      writable && button(t('立即同步'), { kind: 'small primary', iconName: 'refresh', onclick: (event) => { void busy(event.currentTarget as HTMLButtonElement, () => syncNow(ctx, false)) } }),
    ],
    body: [
      h('dl', { class: 'props' },
        h('dt', {}, t('已同步在职成员')), h('dd', { class: 'num' }, tf('{n} 人', { n: full(directory.managed) })),
        h('dt', {}, t('上次同步')), h('dd', {}, last ? [timeCell(last.startedAt), ' ', badge((RUN_STATE[last.status] ?? FAILED_RUN_STATE).label, (RUN_STATE[last.status] ?? FAILED_RUN_STATE).tone)] : t('尚未同步')),
        last && last.status !== 'unchanged' && [h('dt', {}, t('结果')), h('dd', { class: 'wrap' }, runSummary(last))]),
      last?.status === 'blocked' && callout('bad', t('上次同步因待停用人数超过保护阈值已暂停，请先点击「预览变更」核对后再强制同步')),
    ],
  })

  const hasOtherSso = Array.isArray(info.signIn) && info.signIn.some(m => m.id !== 'dev' && m.id !== 'password')
  const PW_MODE_BADGE: Record<PasswordLoginMode, { label: string; tone: string }> = {
    off: { label: t('未启用'), tone: 'plain' },
    admins_only: { label: t('仅管理员应急'), tone: 'accent' },
    all: { label: t('全员已启用'), tone: 'ok' },
  }
  const PW_MODE_OPTIONS: ReadonlyArray<{ id: PasswordLoginMode; label: string }> = [
    { id: 'off', label: t('关闭') },
    { id: 'admins_only', label: t('仅管理员应急') },
    { id: 'all', label: t('全员启用') },
  ]
  const switchPasswordMode = async (nextMode: PasswordLoginMode, trigger: HTMLButtonElement): Promise<void> => {
    if (nextMode === passwordLoginMode) return
    if (nextMode === 'off') {
      const confirmed = await confirmAction({
        title: t('关闭账号密码登录？'),
        text: hasOtherSso
          ? t('关闭后成员与管理员将无法使用邮箱和密码登录客户端与控制台；服务端会要求至少一名活跃管理员已通过当前 SSO 配置成功登录')
          : t('当前未配置其他企业 SSO 登录方式，关闭账号密码登录后将无法通过常规方式登录。确定关闭吗？'),
        confirmLabel: t('确定关闭'),
      })
      if (!confirmed) return
    }
    await busy(trigger, async () => {
      const updated = await api<OrganizationPatchResponse>('PATCH', '/admin/api/organization', { passwordLoginMode: nextMode })
      if (ctx.me.organization) {
        ctx.me.organization.passwordLoginEnabled = updated.passwordLoginEnabled
        ctx.me.organization.passwordLoginMode = updated.passwordLoginMode
      }
      toast(nextMode === 'all' ? t('已对全员启用账号密码登录') : nextMode === 'admins_only' ? t('已切换为仅管理员应急密码登录') : t('已关闭账号密码登录'))
      void ctx.refresh()
    })
  }
  const modeMeta = PW_MODE_BADGE[passwordLoginMode] ?? PW_MODE_BADGE.off
  const passwordPanel = panel({
    title: t('账号密码登录'),
    description: t('按组织安全要求选择关闭、仅管理员应急（推荐搭配企业 SSO）或全员启用本地邮箱与密码登录'),
    actions: [
      badge(modeMeta.label, modeMeta.tone),
      secWritable && h('div', { class: 'segmented small', role: 'group', 'aria-label': t('账号密码登录策略') },
        PW_MODE_OPTIONS.map(opt => h('button', {
          type: 'button',
          class: opt.id === passwordLoginMode ? 'active' : null,
          'aria-pressed': opt.id === passwordLoginMode ? 'true' : 'false',
          onclick: (event: MouseEvent) => { void switchPasswordMode(opt.id, event.currentTarget as HTMLButtonElement) },
        }, opt.label))),
    ].filter(Boolean),
    body: [
      hasOtherSso && verifiedSsoAdminCount === 0 && callout('warn', t('当前已配置企业 SSO，但尚无活跃管理员通过当前配置成功登录。连接测试通过不等于登录可用；关闭密码应急通道前，请先使用该 SSO 完成一次真实管理员登录验证。')),
      passwordLoginMode !== 'off' && passwordAdminCount === 0 && callout('warn', h('span', {},
        t('当前尚无任何活跃管理员设置本地密码，请尽快为至少一位管理员设置密码以免应急时无法登录。'),
        secWritable && [' ', h('a', { href: '#/members' }, t('前往设置管理员密码 →'))])),
      callout('info', t('密码规则：不少于 8 位且须同时包含英文字母与数字；连续输错 5 次将自动锁定 15 分钟；初始密码首次登录须强制修改。「仅管理员应急」模式下客户端不暴露密码入口，普通员工仅可通过企业 SSO 登录。')),
    ].filter(Boolean),
  })

  const signIn = panel({
    title: t('当前生效的登录方式'),
    flush: true,
    body: table<SignInMethodInfo>([
      {
        label: t('方式'),
        cell: method => h('div', {},
          h('div', { class: 'cell-title' }, method.labels?.[lang] ?? method.label),
          method.id === 'dev' && h('div', { class: 'cell-sub' }, t('环境变量 DSMATRIX_DEV_LOGIN=1 控制，正式使用前需设为 0 并重启')),
          method.id === 'password' && h('div', { class: 'cell-sub' }, (method.scope === 'admins_only' || passwordLoginMode === 'admins_only')
            ? t('仅限管理员应急登录控制台，客户端不开放密码登录')
            : t('邮箱 + 本地密码，连续输错 5 次锁定 15 分钟'))),
      },
      {
        label: t('回调地址'),
        cell: method => (method.callbackUrl ? h('div', { class: 'title-line' }, h('code', { class: 'mono' }, method.callbackUrl), copyButton(method.callbackUrl)) : h('span', { class: 'faint' }, '—')),
      },
      {
        label: t('适用范围'),
        className: 'wrap',
        cell: method => (method.id === 'dev' ? t('成员列表中的任意邮箱（免密高危）')
          : method.id === 'password'
            ? ((method.scope === 'admins_only' || passwordLoginMode === 'admins_only')
              ? t('仅限已设密码的管理员与审计员登录控制台')
              : t('已设置本地密码的在职成员（含按需设密的通讯录成员）'))
            : method.id === 'oidc' ? t('已关联账号或身份提供方已验证邮箱的成员')
              : tf('来自{source}通讯录的成员', { source: SOURCE_LABEL[method.id] ?? method.id })),
      },
    ], info.signIn, { emptyState: empty({ iconName: 'key', title: t('尚未配置登录方式'), text: t('请在上方接入飞书、钉钉、企业微信、OIDC 或启用账号密码登录') }) }),
  })

  const history = directory && panel({
    title: t('同步记录'),
    flush: true,
    body: table<DirectoryRun>([
      { label: t('时间'), cell: run => timeCell(run.startedAt) },
      { label: t('触发'), cell: run => TRIGGER[run.trigger] ?? run.trigger },
      { label: t('结果'), cell: run => { const state = RUN_STATE[run.status] ?? FAILED_RUN_STATE; return badge(state.label, state.tone) } },
      { label: t('变化'), className: 'wrap', cell: run => runSummary(run) },
      { label: t('耗时'), className: 'right', cell: run => (run.finishedAt ? h('span', { class: 'num' }, duration(Math.max(0, run.finishedAt - run.startedAt))) : '—') },
    ], directory.runs, { emptyState: empty({ iconName: 'history', title: t('暂无同步记录') }) }),
  })

  ctx.render([{ label: t('成员与身份') }], [
    pageHead({ title: t('成员与身份') }),
    tabs([
      { id: 'members', label: t('成员与部门'), href: '#/members' },
      { id: 'identity', label: t('登录与通讯录'), href: '#/identity' },
    ], 'identity'),
    imCards,
    passwordPanel,
    syncPanel,
    signIn,
    history,
  ].filter(Boolean))
}
