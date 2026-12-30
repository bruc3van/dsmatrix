// Audit action vocabulary, status/label formatters, URL helpers, and queue diagnostics shared by console pages.
import { t, tf } from './i18n.ts'
import type { QueueDiagnostic, ScheduleKind } from './types.ts'

const ACTIONS: Record<string, string> = {
  'login.succeeded': t('登录了客户端'),
  'login.refused': t('登录被拒绝'),
  'login.email_unverified': t('登录被拒绝（邮箱未验证）'),
  'logout': t('退出了登录'),
  'session.refresh_reused': t('检测到异常令牌重用，已终止会话'),
  'console.login': t('登录了控制台'),
  'bootstrap.closed': t('停用了初始管理员令牌'),
  'device.enrolled': t('接入了一台设备'),
  'device.joined': t('通过客户端加入了组织'),
  'device.left': t('退出了组织'),
  'device.revoked': t('吊销了设备'),
  'device.self_revoked': t('员工自助移除了旧设备'),
  'desired-state.served': t('设备拉取了最新配置'),
  'desired-state.applied': t('设备已应用配置'),
  'desired-state.partial': t('设备仅部分应用配置'),
  'desired-state.failed': t('设备应用配置失败'),
  'gateway.key.issued': t('签发了访问密钥'),
  'gateway.key.revoked': t('吊销了访问密钥'),
  'user.created': t('添加了成员'),
  'user.updated': t('编辑了成员'),
  'user.provisioned': t('首次登录时自动创建了成员'),
  'user.attributes_synced': t('同步了成员扩展属性'),
  'users.imported': t('导入了成员'),
  'department.created': t('新建了部门'),
  'profile.created': t('新建了场景包'),
  'profile.updated': t('保存了场景包新版本'),
  'profile.rolled-back': t('回滚了场景包'),
  'profile.archived': t('归档了场景包'),
  'profile.restored': t('恢复了场景包'),
  'binding.created': t('分配了场景包'),
  'binding.deleted': t('移除了场景包分配'),
  'user.admin-recovered': t('恢复了管理员权限'),
  'client.tool.denied': t('工具调用被策略拦截'),
  'client.mode.personal': t('切换至个人模式'),
  'catalog.upstream.created': t('添加了模型服务商'),
  'catalog.upstream.updated': t('编辑了模型服务商'),
  'catalog.upstream.deleted': t('删除了模型服务商'),
  'catalog.model.saved': t('保存了模型'),
  'catalog.model.disabled': t('停用了模型'),
  'catalog.model.enabled': t('启用了模型'),
  'catalog.model.deleted': t('删除了模型'),
  'quota.created': t('新建了额度规则'),
  'quota.updated': t('编辑了额度规则'),
  'quota.deleted': t('删除了额度规则'),
  'usage.exported': t('导出了用量明细'),
  'audit.exported': t('导出了审计日志'),
  'market.source.added': t('添加了插件来源'),
  'market.source.removed': t('删除了插件来源'),
  'market.plugin.approved': t('上架了插件'),
  'market.plugin.updated': t('调整了插件推荐状态'),
  'market.plugin.removed': t('下架了插件'),
  'market.plugin.blocked': t('禁用了插件'),
  'market.plugin.unblocked': t('解除了插件禁用'),
  'market.package.uploaded': t('上传并上架了插件安装包'),
  'market.settings.updated': t('更新了插件镜像源设置'),
  'skill.created': t('新建了 Skill'),
  'skill.updated': t('编辑了 Skill'),
  'skill.deleted': t('删除了 Skill'),
  'skill.batch_imported': t('批量上传了 Skill'),
  'skill.installed': t('安装了公司 Skill'),
  'skill.removed': t('移除了公司 Skill'),
  'skill.submission.created': t('提交了公司 Skill 投稿'),
  'skill.submission.approved': t('审核通过并上架了 Skill 投稿'),
  'skill.submission.rejected': t('驳回了 Skill 投稿'),
  'skill.submission.withdrawn': t('撤回了公司 Skill 投稿'),
  'office-skills.seeded': t('启用了内置办公 Skill 核心包'),
  'preset-skills.seeded': t('导入了预置精选 Skill'),
  'mcp.created': t('添加了 MCP 服务'),
  'mcp.updated': t('编辑了 MCP 服务'),
  'mcp.deleted': t('删除了 MCP 服务'),
  'mcp.installed': t('启用了公司 MCP'),
  'mcp.removed': t('移除了公司 MCP'),
  'organization.updated': t('更新了组织设置'),
  'identity.directory.saved': t('配置了企业通讯录与登录'),
  'identity.directory.removed': t('断开了企业通讯录接入'),
  'identity.oidc.saved': t('配置了 OIDC 单点登录'),
  'identity.oidc.removed': t('断开了 OIDC 单点登录'),
  'directory.sync.applied': t('完成了通讯录同步'),
  'directory.sync.blocked': t('通讯录同步触发保护拦截'),
  'directory.sync.failed': t('通讯录同步失败'),
  'directory.user.created': t('通讯录同步新增了成员'),
  'directory.user.adopted': t('通讯录同步关联了成员'),
  'directory.user.disabled': t('通讯录同步停用了成员'),
  'directory.user.enabled': t('通讯录同步恢复了成员'),
  'directory.department.removed': t('通讯录同步移除了部门'),
  'agent-runtime.corrupted': t('检测到 Agent 运行时损坏'),
  'runtime-pack.uploaded': t('上传了 Agent 运行时包'),
  'runtime-pack.deleted': t('删除了 Agent 运行时包'),
  'client-update.policy.updated': t('更新了客户端升级策略'),
  'client-download-portal.updated': t('更新了客户端下载门户'),
  'client-release.saved': t('保存了客户端版本信息'),
  'client-release.asset.uploaded': t('上传了客户端安装包'),
  'client-release.asset.deleted': t('删除了客户端安装包'),
  'client-release.published': t('发布了客户端版本'),
  'client-release.unpublished': t('取消发布了客户端版本'),
  'client-release.deleted': t('删除了客户端版本'),
  'device.evicted': t('因达到设备上限自动下线旧设备'),
  'device.enroll_refused': t('因达到设备上限拒绝新设备接入'),
  'session.idle_expired': t('登录态静默超时退出'),
  'login.locked': t('连续输错密码触发账号锁定'),
  'user.password_changed': t('修改了登录密码'),
  'user.password_change_failed': t('修改密码校验失败'),
  'user.password_reset': t('重置了成员密码'),
  'user.password_cleared': t('清除了成员本地密码'),
  'user.unlocked': t('解除了成员登录锁定'),
  'kb.space.created': t('创建了知识空间'),
  'kb.space.updated': t('更新了知识空间设置'),
  'kb.space.archived': t('归档了知识空间'),
  'kb.space.restored': t('恢复了知识空间'),
  'kb.permission.updated': t('更新了知识空间权限'),
  'kb.permissions.updated': t('更新了知识空间权限'),
  'kb.folder.created': t('新建了知识库目录'),
  'kb.folder.deleted': t('删除了知识库目录'),
  'kb.folder.renamed': t('重命名了知识库目录'),
  'kb.document.expired': t('自动清理了过期知识库文档'),
  'kb.delegation.updated': t('更新了知识库委派治理策略'),
  'organization.three_admin_updated': t('切换了三员分立治理模式'),
  'kb.subscription.added': t('开启了知识空间同步'),
  'kb.subscription.removed': t('取消了知识空间同步'),
  'kb.document.uploaded': t('上传了知识库文档'),
  'kb.document.updated': t('更新了知识库文档'),
  'kb.document.moved': t('移动或重命名了知识库文档'),
  'kb.document.deleted': t('删除了知识库文档'),
  'kb.document.rolled_back': t('回滚了知识库文档版本'),
  'kb.submission.created': t('提交了知识库共享投稿'),
  'kb.submission.approved': t('审核通过了知识库投稿'),
  'kb.submission.rejected': t('驳回了知识库投稿'),
  'kb.submission.withdrawn': t('撤回了知识库投稿'),
  'kb.quota.updated': t('更新了知识库存储配额'),
  'kb.access.denied': t('拒绝了越权知识库访问'),
  'gateway.dlp.detected': t('云端防泄漏命中（仅记录）'),
  'gateway.dlp.redacted': t('云端防泄漏自动脱敏'),
  'gateway.dlp.blocked': t('云端防泄漏直接拦截'),
  'gateway.dlp.scan_timeout': t('云端防泄漏扫描超时'),
  'gateway.dlp.scan_truncated': t('云端防泄漏扫描超限中止'),
  'gateway.dlp.emergency_bypass': t('云端防泄漏处于应急旁路模式'),
  'security.policy.updated': t('更新了安全防护规则'),
  'security.hmac_key.rotated': t('轮换了脱敏指纹密钥'),
  'client.security.blocked': t('客户端拦截了高风险调用'),
  'client.security.redacted': t('客户端自动隐藏了敏感输出'),
  'client.security.detected': t('客户端记录到敏感信息（仅记录）'),
  'client.security.prompted': t('客户端触发了高风险确认'),
  'client.security.queue_dropped': t('客户端本地安全记录超出缓存上限'),
  'service_account.created': t('创建了服务账号'),
  'service_account.updated': t('更新了服务账号'),
  'service_account.transferred': t('移交了服务账号责任人'),
  'service_account.paused_by_owner_offboard': t('因责任人离职自动暂停服务账号'),
  'runner.token_created': t('创建了执行节点注册令牌'),
  'runner.token_revoked': t('撤销了执行节点注册令牌'),
  'runner.registered': t('注册了执行节点'),
  'runner.updated': t('更新了执行节点状态'),
  'runner.department_updated': t('调整了执行节点作用域'),
  'runner.disabled': t('停用了执行节点'),
  'runner.enabled': t('启用了执行节点'),
  'runner.revoked': t('吊销了执行节点'),
  'schedule.created': t('创建了定时任务'),
  'schedule.updated': t('更新了定时任务'),
  'schedule.deleted': t('删除了定时任务'),
  'schedule.overlap_skipped': t('因并发重叠跳过了定时任务调度'),
  'schedule.personal_disable_requested': t('下发了个人定时任务远端停用指令'),
  'schedule.personal_disabled_confirmed': t('端侧已确认停用个人定时任务'),
  'schedule.personal_disable_failed': t('端侧停用个人定时任务失败'),
  'device_code.approved': t('批准了命令行设备授权'),
  'device_code.denied': t('拒绝了命令行设备授权'),
  'web.login': t('登录了云端工作区'),
  'web.logout': t('退出了云端工作区'),
  'preferences.updated': t('更新了跨端个人偏好'),
  'workspace.woken': t('唤醒了云端工作区'),
  'workspace.woken_for_schedule': t('因定时任务唤醒了云端工作区'),
  'workspace.slept': t('休眠了云端工作区'),
  'workspace.slept_idle': t('因闲置休眠了云端工作区'),
  'workspace.removed': t('删除了云端工作区'),
  'workspace.configured': t('调整了云端工作区类型'),
  'workspace.lock_updated': t('更新了云端工作区类型锁定状态'),
  'workspace.agent_escalated': t('申请升级至云端虚拟桌面'),
  'workspace.escalated': t('云端工作区已升级至虚拟桌面'),
  'workspace.escalation_failed': t('云端工作区升级至虚拟桌面失败'),
  'workspace.demoted_idle': t('因闲置自动切回 Web 工作区'),
  'browser_pool.navigate': t('通过云端隔离浏览器访问网页'),
  'browser_pool.blocked': t('云端隔离浏览器拦截了受限目标'),
  'browser_pool.dlp_blocked': t('云端隔离浏览器触发云端防泄漏拦截'),
  'run.triggered': t('手动触发了定时任务运行'),
  'run.scheduled': t('定时触发了定时任务运行'),
  'run.cancelled': t('取消了自动执行运行'),
  'run.compose_failed': t('任务运行配置生成失败'),
  'run.completed': t('自动执行运行已结束'),
  'run.succeeded': t('自动执行运行成功'),
  'run.finished': t('自动执行运行结束'),
  'run.lease_reclaimed': t('回收了超时任务执行权并重新排队'),
  'run.lease_timed_out': t('任务执行权超时终止'),
  'run.archive_skipped': t('跳过了输出文件归档'),
  'automation.owner_offboarded': t('因责任人离职暂停了关联自动化任务'),
  'artifact.downloaded': t('下载了自动执行输出文件'),
  'gateway.model.denied': t('拒绝了越界模型调用'),
  'gateway.key.revoke_failed': t('网关访问密钥吊销失败'),
  'mcp.access.denied': t('拒绝了越界 MCP 访问'),
  'directory.department.service_account_unbound': t('部门删除后解绑了服务账号'),
  'directory.department.runner_unbound': t('部门删除后解绑了执行节点'),
  'approval.requested': t('发起了工具执行审批请求'),
  'approval.decided': t('处理了工具执行审批请求'),
  'approval.expired': t('审批请求已超时失效'),
  'approval.reassigned': t('因责任人离职重新分配了待审批请求'),
  'approval.approver_offboarded': t('因审批人离职将待审批请求转入公共待审池'),
  'takeover.requested': t('发起了人工接管请求'),
  'takeover.vnc_connected': t('建立了限时远程接管会话'),
  'takeover.vnc_disconnected': t('断开了限时远程接管会话'),
  'takeover.resumed': t('完成了人工接管并恢复执行'),
  'im_binding.created': t('新增了 IM 渠道绑定'),
  'im_binding.updated': t('更新了 IM 渠道绑定'),
  'im_binding.deleted': t('删除了 IM 渠道绑定'),
  'im_webhook.dispatched': t('受理并派发了 IM 渠道任务'),
}

export function runStatusMeta(status: string): { label: string; tone: string } {
  if (status.startsWith('admin_disable_failed:')) {
    return { label: t('远端停用失败'), tone: 'bad' }
  }
  switch (status) {
    case 'queued': return { label: t('排队中'), tone: 'plain' }
    case 'leased': return { label: t('已分配'), tone: 'warn' }
    case 'running': return { label: t('执行中'), tone: 'warn' }
    case 'awaiting_approval': return { label: t('待审批'), tone: 'warn' }
    case 'awaiting_takeover': return { label: t('待人工接管'), tone: 'warn' }
    case 'succeeded': return { label: t('已完成'), tone: 'ok' }
    case 'failed': return { label: t('失败'), tone: 'bad' }
    case 'timed_out': return { label: t('超时'), tone: 'bad' }
    case 'cancelled': return { label: t('已取消'), tone: 'plain' }
    case 'handed_off': return { label: t('已转交虚拟桌面'), tone: 'plain' }
    case 'admin_disable_requested': return { label: t('待端侧停用'), tone: 'warn' }
    case 'admin_disabled': return { label: t('已远端停用'), tone: 'plain' }
    default: return { label: status, tone: 'plain' }
  }
}

export function triggerKindLabel(kind: string): string {
  switch (kind) {
    case 'schedule': return t('定时触发')
    case 'manual': return t('手动触发')
    case 'remote': return t('远程派单')
    case 'im': return t('IM 触发')
    case 'webhook': return t('Webhook 触发')
    case 'retry': return t('重试触发')
    case 'escalation_resume': return t('升级续跑')
    default: return kind
  }
}

export function approvalKindLabel(kind: string): string {
  switch (kind) {
    case 'tool_approval': return t('工具审批')
    case 'user_question': return t('交互询问')
    case 'desktop_takeover': return t('人工接管')
    default: return kind
  }
}

export function approvalStatusMeta(status: string): { label: string; tone: string } {
  switch (status) {
    case 'pending': return { label: t('待处理'), tone: 'warn' }
    case 'approved': return { label: t('已批准'), tone: 'ok' }
    case 'answered': return { label: t('已回复'), tone: 'ok' }
    case 'denied': return { label: t('已拒绝'), tone: 'bad' }
    case 'expired': return { label: t('已过期'), tone: 'plain' }
    case 'cancelled': return { label: t('已取消'), tone: 'plain' }
    default: return { label: status, tone: 'plain' }
  }
}

export function eventSeverityMeta(severity: string): { label: string; tone: string } {
  switch (severity) {
    case 'error': return { label: t('错误'), tone: 'bad' }
    case 'warn': return { label: t('警告'), tone: 'warn' }
    case 'info': return { label: t('信息'), tone: 'plain' }
    default: return { label: severity, tone: 'plain' }
  }
}

export function workspaceStatusMeta(status: string): { label: string; tone: string } {
  switch (status) {
    case 'running': return { label: t('运行中'), tone: 'ok' }
    case 'starting': return { label: t('启动中'), tone: 'warn' }
    case 'sleeping': return { label: t('已休眠'), tone: 'plain' }
    case 'error': return { label: t('运行异常'), tone: 'bad' }
    default: return { label: status, tone: 'plain' }
  }
}

export function eventChannelLabel(channel: string): string {
  switch (channel) {
    case 'ledger': return t('任务日志')
    case 'ops': return t('系统事件')
    default: return channel
  }
}

export function actionLabel(action: string): string {
  return ACTIONS[action] ?? action
}

export function actionTone(action: string): string {
  if (/(^|[._-])(refused|failed|revoked|denied|blocked|corrupted|locked)($|[._-])/.test(action)) return 'bad'
  if (/(^|[._-])(partial|evicted|idle_expired)($|[._-])/.test(action)) return 'warn'
  if (/(^|[._-])(applied|succeeded|enrolled|issued|unlocked|unblocked)($|[._-])/.test(action)) return 'ok'
  return ''
}

export const ACTION_GROUPS: Array<[string, string]> = [
  ['', t('全部事件')],
  ['login', t('登录')],
  ['session', t('会话状态')],
  ['device', t('设备')],
  ['desired-state', t('配置同步')],
  ['profile', t('场景包')],
  ['binding', t('场景包分配')],
  ['user', t('成员')],
  ['department', t('部门')],
  ['organization', t('组织')],
  ['identity', t('登录与认证')],
  ['directory', t('通讯录同步')],
  ['gateway', t('网关与访问密钥')],
  ['gateway.dlp', t('云端防泄漏')],
  ['workspace', t('云端工作区')],
  ['browser_pool', t('云端隔离浏览器')],
  ['security', t('安全防护规则')],
  ['client.security', t('客户端安全事件')],
  ['catalog', t('模型与服务商')],
  ['quota', t('额度')],
  ['usage', t('用量导出')],
  ['market', t('插件市场')],
  ['skill', t('Skill 库')],
  ['mcp', t('MCP 库')],
  ['kb', t('知识库')],
  ['service_account', t('服务账号')],
  ['runner', t('执行节点')],
  ['schedule', t('定时任务')],
  ['run', t('运行记录')],
  ['approval', t('审批与接管')],
  ['takeover', t('人工接管')],
  ['im_binding', t('IM 渠道绑定')],
  ['im_webhook', t('IM 渠道回调')],
  ['automation', t('自动化联动')],
  ['artifact', t('输出文件')],
  ['agent-runtime', t('Agent 运行时')],
  ['runtime-pack', t('运行时包')],
  ['client', t('客户端事件')],
  ['console', t('控制台')],
]

const LOOPBACK_IPV4_RE = /^127(?:\.\d{1,3}){3}$/u

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost'
    || host.endsWith('.localhost')
    || host === '::1'
    || host === '[::1]'
    || LOOPBACK_IPV4_RE.test(host)
}

export function shellQuote(val: string): string {
  return `'${val.replace(/'/gu, "'\\''")}'`
}

export function scheduleKindLabel(kind: ScheduleKind): string {
  switch (kind) {
    case 'cron': return t('Cron 表达式')
    case 'daily': return t('每天')
    case 'weekly': return t('每周')
    case 'every': return t('固定间隔')
    case 'after': return t('延迟单次')
    case 'at': return t('指定时间')
    case 'rrule': return t('RRULE 规则')
  }
}

export function isLoopbackOriginUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return isLoopbackHost(parsed.hostname)
  } catch (_invalidUrl) {
    // Non-URL input is treated as non-loopback.
    return false
  }
}

export function dockerReachableServerUrl(rawUrl: string): { url: string; rewritten: boolean } {
  try {
    const parsed = new URL(rawUrl)
    if (isLoopbackHost(parsed.hostname)) {
      const port = parsed.port ? `:${parsed.port}` : ''
      const basePath = parsed.pathname.replace(/\/+$/u, '')
      return { url: `${parsed.protocol}//host.docker.internal${port}${basePath}`, rewritten: true }
    }
    return { url: rawUrl.replace(/\/+$/u, ''), rewritten: false }
  } catch (_invalidUrl) {
    // Unparseable URL falls back verbatim.
    return { url: rawUrl.replace(/\/+$/u, ''), rewritten: false }
  }
}

export function queueDiagnosticMeta(diag: QueueDiagnostic): {
  shortLabel: string
  detail: string
  tone: 'ok' | 'warn' | 'bad' | 'plain'
  actionHref?: string
  actionLabel?: string
} {
  switch (diag.code) {
    case 'ready':
      return {
        shortLabel: t('等待领取'),
        detail: tf('当前有 {n} 台匹配的在线执行节点，任务将很快被领取执行', { n: diag.matchedOnlineRunners }),
        tone: 'ok',
      }
    case 'service_account_disabled':
      return {
        shortLabel: t('服务账号已停用'),
        detail: t('该任务所属服务账号处于停用状态，请先在「服务账号」恢复启用'),
        tone: 'bad',
        actionHref: '#/service-accounts',
        actionLabel: t('前往服务账号'),
      }
    case 'no_registered_runners':
      return {
        shortLabel: t('无执行节点'),
        detail: t('当前尚未注册任何后台执行节点，任务将持续排队。请前往「执行节点」签发令牌并启动 Runner'),
        tone: 'warn',
        actionHref: '#/runners',
        actionLabel: t('前往执行节点'),
      }
    case 'no_online_runners':
      return {
        shortLabel: t('节点离线'),
        detail: tf('已注册 {n} 台执行节点，但当前均处于离线或停用状态。请检查 Runner 容器或进程是否正常运行', { n: diag.totalRegisteredRunners }),
        tone: 'warn',
        actionHref: '#/runners',
        actionLabel: t('检查执行节点'),
      }
    case 'no_matching_department_runner':
      return {
        shortLabel: t('部门无匹配节点'),
        detail: tf('当前有 {n} 台在线执行节点，但均未覆盖该服务账号所属部门作用域。请接入该部门节点或全组织共享节点', { n: diag.totalOnlineRunners }),
        tone: 'warn',
        actionHref: '#/runners',
        actionLabel: t('前往执行节点'),
      }
    case 'no_matching_label_runner': {
      const missing = (diag.missingLabels ?? []).join(', ')
      return {
        shortLabel: t('标签不匹配'),
        detail: missing !== ''
          ? tf('在线执行节点缺少任务要求的目标标签：{labels}。请为节点补充标签或调整任务目标标签', { labels: missing })
          : t('当前没有同时满足任务全部目标标签的在线执行节点'),
        tone: 'warn',
        actionHref: '#/runners',
        actionLabel: t('检查节点标签'),
      }
    }
    case 'runner_capacity_full':
      return {
        shortLabel: t('节点繁忙'),
        detail: tf('匹配的 {n} 台在线执行节点均已达到最大并发上限，将在空闲后自动领取', { n: diag.matchedOnlineRunners }),
        tone: 'plain',
      }
    case 'job_concurrency_full':
      return {
        shortLabel: t('任务并发已满'),
        detail: t('该定时任务已达到自身最大并发数上限，当前运行将在前序实例结束后自动领取'),
        tone: 'plain',
      }
    case 'workspace_starting':
      return {
        shortLabel: t('工作区唤醒中'),
        detail: t('正在唤醒成员的托管云端工作区容器，就绪后将自动执行'),
        tone: 'plain',
      }
    case 'target_device_offline':
      return {
        shortLabel: t('目标设备离线'),
        detail: t('定向派发的目标电脑节点当前离线，上线后将自动领取执行'),
        tone: 'warn',
      }
    case 'waiting_device_slot':
      return {
        shortLabel: t('等待设备空闲'),
        detail: t('目标电脑节点正在执行其他任务，当前任务已排入该设备队列'),
        tone: 'plain',
      }
  }
}
