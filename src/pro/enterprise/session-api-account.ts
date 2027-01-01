import { readJsonCapped, readTextCapped, ResponseTooLargeError } from './bounded-fetch.ts'
import { desiredStateRejectedMessage, drainResponse, errorDetail, malformedServerMessage, serverUnavailableMessage, SessionError, type SessionTransport, unreachableMessage, withDetail, zh } from './session-transport.ts'
import { API, type AuditEventInput, canonicalJson, type ClientAccountOverview, type ClientSkillSubmission, type CompanyMcpServer, type CompanyPluginItem, type CompanySkill, type DesiredState, type Enrollment, isValidPluginPackageName, isValidPluginRegistryUrl, isValidPluginSpec, MAX_SKILL_BUNDLE_BYTES, PLUGIN_INSTALL_POLICIES, type PluginInstallPolicy, type QuotaListResponse, type SessionCatalogEntry, type SessionCatalogEntryInput, type SkillSubmissionListResponse, type StatusReport, type UserPreferencesPayload, type UserPreferencesResponse, validateDesiredState, validateEnrollment, validateSkillFiles, verifyDocument, type WatchResponse } from '@dsmatrix/protocol'
import { createHash } from 'node:crypto'

async function skillList(response: Response, chinese?: () => boolean): Promise<CompanySkill[]> {
  const body = await readJsonCapped<{ skills?: unknown }>(response, 4 * 1024 * 1024, 'skill list').catch(() => undefined)
  if (!Array.isArray(body?.skills)) throw new SessionError('invalid-response', malformedServerMessage(chinese, 'the skill list is malformed'))
  return body.skills.filter((item): item is CompanySkill => item !== null && typeof item === 'object'
    && typeof (item as CompanySkill).id === 'string' && typeof (item as CompanySkill).title === 'string' && typeof (item as CompanySkill).installed === 'boolean')
    .map(item => {
      const sourceProfiles = Array.isArray(item.sourceProfiles)
        ? item.sourceProfiles.filter((name): name is string => typeof name === 'string' && name.trim() !== '').slice(0, 12)
        : undefined
      return {
        id: item.id, title: item.title.slice(0, 120), ...typeof item.description === 'string' && { description: item.description.slice(0, 500) },
        distribution: item.distribution === 'optional' ? 'optional' : item.distribution === 'profile' ? 'profile' : 'everyone',
        ...sourceProfiles !== undefined && sourceProfiles.length > 0 && { sourceProfiles },
        version: Number(item.version) || 1,
        updatedAt: String(item.updatedAt), installed: item.installed,
      }
    })
}

/** Validate the employee-facing MCP list before the settings UI trusts it. */
async function mcpList(response: Response, chinese?: () => boolean): Promise<CompanyMcpServer[]> {
  const body = await readJsonCapped<{ mcps?: unknown }>(response, 4 * 1024 * 1024, 'MCP list').catch(() => undefined)
  if (!Array.isArray(body?.mcps)) throw new SessionError('invalid-response', malformedServerMessage(chinese, 'the MCP list is malformed'))
  return body.mcps.filter((item): item is CompanyMcpServer => item !== null && typeof item === 'object'
    && typeof (item as CompanyMcpServer).id === 'string' && typeof (item as CompanyMcpServer).title === 'string' && typeof (item as CompanyMcpServer).installed === 'boolean')
    .map(item => {
      const sourceProfiles = Array.isArray(item.sourceProfiles)
        ? item.sourceProfiles.filter((name): name is string => typeof name === 'string' && name.trim() !== '').slice(0, 12)
        : undefined
      return {
        id: item.id, title: item.title.slice(0, 120), ...typeof item.description === 'string' && { description: item.description.slice(0, 500) },
        transport: item.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
        distribution: item.distribution === 'optional' ? 'optional' : item.distribution === 'profile' ? 'profile' : 'everyone',
        ...sourceProfiles !== undefined && sourceProfiles.length > 0 && { sourceProfiles },
        version: Number(item.version) || 1,
        updatedAt: String(item.updatedAt), installed: item.installed,
      }
    })
}

async function pluginList(response: Response, chinese?: () => boolean): Promise<CompanyPluginItem[]> {
  const body = await readJsonCapped<{ plugins?: unknown }>(response, 4 * 1024 * 1024, 'plugin list').catch(() => undefined)
  if (!Array.isArray(body?.plugins)) throw new SessionError('invalid-response', malformedServerMessage(chinese, 'the plugin list is malformed'))
  const allowedDist = new Set<string>([...PLUGIN_INSTALL_POLICIES, 'optional'])
  return body.plugins.filter((item): item is CompanyPluginItem => item !== null && typeof item === 'object'
    && isValidPluginPackageName((item as CompanyPluginItem).name)
    && isValidPluginSpec((item as CompanyPluginItem).name, (item as CompanyPluginItem).spec)
    && typeof (item as CompanyPluginItem).title === 'string')
    .map((item) => {
      const sourceProfiles = Array.isArray(item.sourceProfiles)
        ? item.sourceProfiles.filter((name): name is string => typeof name === 'string' && name.trim() !== '').slice(0, 12)
        : undefined
      const distribution: PluginInstallPolicy | 'optional' = typeof item.distribution === 'string' && allowedDist.has(item.distribution)
        ? item.distribution as PluginInstallPolicy | 'optional'
        : 'exact'
      const sourceType: CompanyPluginItem['sourceType'] = item.sourceType === 'hosted' || item.sourceType === 'git' ? item.sourceType : 'npm'
      return {
        name: item.name,
        title: item.title.slice(0, 200),
        ...typeof item.description === 'string' && { description: item.description.slice(0, 1000) },
        version: typeof item.version === 'string' ? item.version.slice(0, 120) : '',
        spec: item.spec,
        distribution,
        ...sourceProfiles !== undefined && sourceProfiles.length > 0 && { sourceProfiles },
        sourceType,
        ...isValidPluginRegistryUrl(item.registry) && { registry: item.registry },
        ...item.featured === true && { featured: true },
      }
    })
}

  export async function fetchEnrollment(tx: SessionTransport, signal?: AbortSignal): Promise<Enrollment> {
    const response = await tx.call('GET', API.enrollment, undefined, { signal })
    const enrollment = validateEnrollment(await readJsonCapped(response, 256 * 1024, 'enrollment').catch(() => undefined))
    if (!enrollment.ok) throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'enrollment ' + enrollment.path + ' ' + enrollment.reason))
    if (enrollment.value.server !== new URL(tx.server).origin) throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'the enrollment names another server'))
    if (enrollment.value.organization.id !== tx.options.enrollment.organization.id) throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'the enrollment is for another organisation'))
    Reflect.deleteProperty(enrollment.value, 'allowPersonal')
    return enrollment.value
  }

  export async function fetchSkillBundle(tx: SessionTransport, sha256Hex: string): Promise<Record<string, string>> {
    if (!/^[0-9a-f]{64}$/.test(sha256Hex)) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'invalid skill bundle digest'))
    }
    const response = await tx.call('GET', API.skillBundles + '/' + sha256Hex)
    let body: { sha256?: unknown; files?: unknown }
    try {
      body = await readJsonCapped<{ sha256?: unknown; files?: unknown }>(response, MAX_SKILL_BUNDLE_BYTES + 2 * 1024 * 1024, 'skill bundle')
    } catch (error) {
      const detail = error instanceof ResponseTooLargeError ? 'skill bundle exceeds size limit' : 'skill bundle payload is invalid JSON'
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, detail))
    }
    if (body === null || typeof body !== 'object') {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'skill bundle payload is malformed'))
    }
    const checked = validateSkillFiles(body.files, '$.files')
    if (!checked.ok) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'skill bundle failed validation: ' + checked.path + ' ' + checked.reason))
    }
    const files = checked.value
    const actual = createHash('sha256').update(canonicalJson(files)).digest('hex')
    if (actual !== sha256Hex) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'skill bundle digest mismatch'))
    }
    return files
  }

  export async function fetchSignedDesiredState(tx: SessionTransport, signal?: AbortSignal): Promise<{ state: DesiredState; envelope: unknown }> {
    let raw: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await tx.call('GET', API.desiredState, undefined, { signal })
      let text: string
      try {
        text = await readTextCapped(response, 32 * 1024 * 1024, 'desired state')
      } catch (error) {
        if (error instanceof ResponseTooLargeError) {
          throw new SessionError('invalid-response', desiredStateRejectedMessage(tx.options.chinese, error.message))
        }
        if (attempt === 0) continue
        throw new SessionError('network', unreachableMessage(tx.options.chinese, 'interrupted while reading desired state: ' + errorDetail(error)))
      }
      if (text.trim() === '') {
        if (attempt === 0) continue
        throw new SessionError('network', serverUnavailableMessage(tx.options.chinese, 'empty desired state response (HTTP ' + String(response.status) + ')'))
      }
      try {
        raw = JSON.parse(text)
        break
      } catch (error) {
        const contentType = response.headers.get('content-type') ?? 'unknown'
        if (attempt === 0 && contentType.toLowerCase().includes('json')) continue
        throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'desired state is not valid JSON (' + contentType + ', ' + String(text.length) + ' chars): ' + errorDetail(error)))
      }
    }
    const verified = verifyDocument(raw, tx.options.enrollment.keys)
    if (!verified.ok) throw new SessionError('invalid-response', desiredStateRejectedMessage(tx.options.chinese, 'desired state signature ' + verified.path + ' ' + verified.reason))
    const state = validateDesiredState(verified.value)
    if (!state.ok) throw new SessionError('invalid-response', desiredStateRejectedMessage(tx.options.chinese, 'desired state ' + state.path + ' ' + state.reason))
    if (state.value.organization.id !== tx.options.enrollment.organization.id) {
      throw new SessionError('invalid-response', desiredStateRejectedMessage(tx.options.chinese, 'desired state is for another organisation'))
    }
    return { state: state.value, envelope: raw }
  }

  export async function fetchDesiredState(tx: SessionTransport, signal?: AbortSignal): Promise<DesiredState> {
    const { state } = await fetchSignedDesiredState(tx, signal)
    return state
  }

  export async function reportStatus(tx: SessionTransport, report: StatusReport): Promise<void> {
    const response = await tx.call('POST', API.status, report)
    await drainResponse(response)
  }

  export async function watch(tx: SessionTransport, revision: number, signal?: AbortSignal): Promise<WatchResponse> {
    const response = await tx.call('GET', API.watch, undefined, { query: '?revision=' + String(revision), timeoutMs: 90_000, signal })
    let raw: unknown
    try {
      raw = await readJsonCapped(response, 64 * 1024, 'watch response')
    } catch (error) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'watch response is invalid: ' + errorDetail(error)))
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || typeof (raw as Record<string, unknown>)['changed'] !== 'boolean') {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'watch response is malformed'))
    }
    const body = raw as Partial<WatchResponse>
    return { revision: typeof body.revision === 'number' ? body.revision : revision, changed: body.changed === true }
  }

  export async function reportActivity(tx: SessionTransport): Promise<void> {
    if (!tx.activitySupported) return
    try {
      const response = await tx.call('POST', API.activity)
      await drainResponse(response)
    } catch (error) {
      if (error instanceof SessionError && error.kind === 'network' && /HTTP 404\b/.test(error.message)) {
        tx.activitySupported = false
        return
      }
      throw error
    }
  }

  export async function listSkills(tx: SessionTransport): Promise<CompanySkill[]> {
    return skillList(await tx.call('GET', API.skills), tx.options.chinese)
  }

  export async function setSkill(tx: SessionTransport, id: string, installed: boolean): Promise<CompanySkill[]> {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
      throw new SessionError('invalid-response', withDetail(zh(tx.options.chinese,
        'Skill 请求无效。请刷新后重试；如果仍然失败，请联系管理员/IT。',
        'The skill request is invalid. Refresh and try again; if it still fails, contact your administrator/IT.'), 'not a skill id'))
    }
    return skillList(await tx.call('PUT', API.skills + '/' + id + '/subscription', { installed }), tx.options.chinese)
  }

  export async function listMcps(tx: SessionTransport): Promise<CompanyMcpServer[]> {
    return mcpList(await tx.call('GET', API.mcp), tx.options.chinese)
  }

  export async function setMcp(tx: SessionTransport, id: string, installed: boolean): Promise<CompanyMcpServer[]> {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
      throw new SessionError('invalid-response', withDetail(zh(tx.options.chinese,
        'MCP 请求无效。请刷新后重试；如果仍然失败，请联系管理员/IT。',
        'The MCP request is invalid. Refresh and try again; if it still fails, contact your administrator/IT.'), 'not an MCP id'))
    }
    return mcpList(await tx.call('PUT', API.mcp + '/' + id + '/subscription', { installed }), tx.options.chinese)
  }

  export async function listPlugins(tx: SessionTransport): Promise<CompanyPluginItem[] | undefined> {
    try {
      return pluginList(await tx.call('GET', API.plugins), tx.options.chinese)
    } catch (error) {
      if (error instanceof SessionError && error.kind === 'network' && /HTTP 404\b/.test(error.message)) {
        return undefined
      }
      throw error
    }
  }

  export async function sendAudit(tx: SessionTransport, events: AuditEventInput[]): Promise<void> {
    if (events.length === 0) return
    const response = await tx.call('POST', API.audit, { events })
    await drainResponse(response)
  }

  export async function leave(tx: SessionTransport): Promise<void> {
    if (tx.readSession() === undefined) return
    const response = await tx.call('POST', API.leaveDevice).catch(() => undefined)
    if (response !== undefined) await drainResponse(response)
  }

  export async function listQuotas(tx: SessionTransport): Promise<QuotaListResponse> {
    const response = await tx.call('GET', API.quotas)
    const body = await readJsonCapped<Partial<QuotaListResponse>>(response, 4 * 1024 * 1024, 'quota list').catch(() => undefined)
    if (typeof body?.timeZone !== 'string' || !Array.isArray(body.quotas)) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'the quota list is malformed'))
    }
    return { timeZone: body.timeZone, quotas: body.quotas }
  }

  export async function getAccount(tx: SessionTransport): Promise<ClientAccountOverview> {
    const response = await tx.call('GET', API.account)
    const body = await readJsonCapped<Partial<ClientAccountOverview>>(response, 256 * 1024, 'account overview').catch(() => undefined)
    if (body?.user === undefined || !Array.isArray(body.profiles) || !Array.isArray(body.devices)) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'the account overview is malformed'))
    }
    return body as ClientAccountOverview
  }

  export async function revokeDevice(tx: SessionTransport, id: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw new Error(zh(tx.options.chinese, '设备 ID 无效', 'Invalid device id'))
    }
    const response = await tx.call('POST', API.devices + '/' + id + '/revoke', undefined, { returnClientError: true })
    if (!response.ok) {
      const err = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
      if (err.error === 'cannot_revoke_current_device') {
        throw new Error(zh(tx.options.chinese, '当前设备不能在这里移除，请使用下方的「退出企业账号」或「离开组织」。', 'You cannot remove the current device here; use Sign out or Leave organisation below.'))
      }
      if (err.error === 'device_not_found') {
        throw new Error(zh(tx.options.chinese, '该设备已下线或不存在。', 'That device is no longer active.'))
      }
      throw new Error(err.message ?? zh(tx.options.chinese, '移除设备失败，请稍后重试。', 'Could not remove that device. Try again.'))
    }
    await drainResponse(response)
  }

  export async function changePassword(tx: SessionTransport, currentPassword: string, newPassword: string): Promise<void> {
    const response = await tx.call('POST', API.changePassword, { currentPassword, newPassword }, { returnClientError: true })
    if (!response.ok) {
      const err = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
      const map: Record<string, [string, string]> = {
        invalid_current_password: ['当前密码不正确，请重新输入。', 'Current password is incorrect.'],
        password_not_set: ['当前账号未设置本地密码，请联系管理员。', 'No local password is set for this account.'],
        password_too_short: ['新密码长度至少为 8 位。', 'New password must be at least 8 characters.'],
        password_too_long: ['新密码长度不能超过 128 位。', 'New password must be at most 128 characters.'],
        password_too_weak: ['新密码须为 8–128 位，且同时包含字母和数字。', 'New password must be 8–128 characters and include both letters and digits.'],
        password_unchanged: ['新密码不能与当前密码相同。', 'New password must differ from your current password.'],
        account_locked: ['尝试失败次数过多，账号已暂时锁定，请稍后再试。', 'Too many failed attempts; account is temporarily locked.'],
      }
      const mapped = err.error !== undefined ? map[err.error] : undefined
      throw new Error(mapped !== undefined ? zh(tx.options.chinese, mapped[0], mapped[1]) : (err.message ?? zh(tx.options.chinese, '修改密码失败，请稍后重试。', 'Could not change password.')))
    }
    await drainResponse(response)
  }

  export async function listSkillSubmissions(tx: SessionTransport): Promise<ClientSkillSubmission[]> {
    const response = await tx.call('GET', API.skillSubmissions)
    const body = await readJsonCapped<Partial<SkillSubmissionListResponse>>(response, 4 * 1024 * 1024, 'submission list').catch(() => undefined)
    if (!Array.isArray(body?.submissions)) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'the submission list is malformed'))
    }
    return body.submissions
  }

  export async function submitSkill(tx: SessionTransport, input: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }): Promise<ClientSkillSubmission> {
    const response = await tx.call('POST', API.skillSubmissions, input, { returnClientError: true })
    if (!response.ok) {
      const err = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
      const map: Record<string, [string, string]> = {
        invalid_skill: ['Skill 标识或内容格式有误：标识须以小写字母或数字开头，仅含小写字母、数字和 . _ -，并包含有效的 SKILL.md。', 'Invalid skill ID or content: ID must start with a lowercase letter/digit (only a-z, 0-9, ., _, -) and include a valid SKILL.md.'],
        invalid_title: ['请填写有效的 Skill 名称（1–120 个字符）。', 'Please enter a valid skill title (1–120 characters).'],
        body_too_large: ['Skill 投稿体积超过服务端限制（最多 2 MB 文本，200 个文件）。', 'Skill submission exceeds server size limit (max 2 MB text, 200 files).'],
        sensitive_skill_file: ['检测到敏感文件或疑似硬编码密钥，已阻止提交，请移除后重试。', 'Sensitive file or potential hardcoded credential detected; submission blocked.'],
        too_many_pending_submissions: ['待审核的 Skill 投稿过多，请等待管理员处理后再提交。', 'Too many pending skill submissions; please wait for administrator review.'],
      }
      const mapped = err.error !== undefined ? map[err.error] : undefined
      throw new Error(mapped !== undefined ? zh(tx.options.chinese, mapped[0], mapped[1]) : (err.message ?? err.error ?? zh(tx.options.chinese, '提交 Skill 审核失败，请检查填写内容。', 'Could not submit skill for review.')))
    }
    const body = await readJsonCapped<{ submission?: ClientSkillSubmission }>(response, 4 * 1024 * 1024, 'submit skill response').catch(() => undefined)
    if (body?.submission === undefined) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'the submitted skill response is malformed'))
    }
    return body.submission
  }

  export async function withdrawSkillSubmission(tx: SessionTransport, id: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id)) {
      throw new Error(zh(tx.options.chinese, '无效的 Skill 投稿标识。', 'Invalid skill submission identifier.'))
    }
    const response = await tx.call('DELETE', `${API.skillSubmissions}/${encodeURIComponent(id)}`, undefined, { returnClientError: true })
    if (!response.ok) {
      const err = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
      throw new Error(err.message ?? err.error ?? zh(tx.options.chinese, '撤回 Skill 投稿失败。', 'Could not withdraw skill submission.'))
    }
    await drainResponse(response)
  }

  export function normalizePreferencesResponse(tx: SessionTransport, body: Partial<UserPreferencesResponse> | undefined): UserPreferencesResponse {
    if (body === undefined || typeof body !== 'object') {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'the preferences response is malformed'))
    }
    const rawDefault = body.defaultModel
    const defaultModel = rawDefault !== null && rawDefault !== undefined && typeof rawDefault === 'object'
      && typeof rawDefault.provider === 'string' && typeof rawDefault.model === 'string'
      ? { provider: rawDefault.provider, model: rawDefault.model }
      : null
    const uiPrefs: Record<string, string | number | boolean> = {}
    if (body.uiPrefs !== null && body.uiPrefs !== undefined && typeof body.uiPrefs === 'object' && !Array.isArray(body.uiPrefs)) {
      for (const [key, val] of Object.entries(body.uiPrefs)) {
        if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
          uiPrefs[key] = val
        }
      }
    }
    return {
      manualPlugins: Array.isArray(body.manualPlugins) ? body.manualPlugins.filter((v): v is string => typeof v === 'string') : [],
      defaultModel,
      uiPrefs,
      updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : null,
    }
  }

  export async function getPreferences(tx: SessionTransport): Promise<UserPreferencesResponse> {
    const response = await tx.call('GET', API.preferences)
    const body = await readJsonCapped<Partial<UserPreferencesResponse>>(response, 256 * 1024, 'preferences').catch(() => undefined)
    return normalizePreferencesResponse(tx, body)
  }

  export async function updatePreferences(tx: SessionTransport, patch: UserPreferencesPayload): Promise<UserPreferencesResponse> {
    const response = await tx.call('PUT', API.preferences, patch)
    const body = await readJsonCapped<Partial<UserPreferencesResponse>>(response, 256 * 1024, 'preferences').catch(() => undefined)
    return normalizePreferencesResponse(tx, body)
  }

  export async function listSessionCatalog(
    tx: SessionTransport,
    options?: { deviceId?: string; limit?: number },
  ): Promise<{ sessions: SessionCatalogEntry[] }> {
    const params = new URLSearchParams()
    if (options?.deviceId !== undefined && options.deviceId.trim() !== '') params.set('deviceId', options.deviceId.trim())
    if (typeof options?.limit === 'number' && Number.isFinite(options.limit)) params.set('limit', String(Math.floor(options.limit)))
    const qs = params.toString()
    const query = qs !== '' ? `?${qs}` : undefined
    const response = await tx.call('GET', API.sessionsIndex, undefined, query !== undefined ? { query } : {})
    const body = await readJsonCapped<{ sessions?: unknown }>(response, 1024 * 1024, 'session catalog').catch(() => undefined)
    if (!Array.isArray(body?.sessions)) {
      throw new SessionError('invalid-response', malformedServerMessage(tx.options.chinese, 'the session catalog is malformed'))
    }
    return { sessions: body.sessions as SessionCatalogEntry[] }
  }

  export async function syncSessionCatalog(tx: SessionTransport, entries: SessionCatalogEntryInput[]): Promise<{ ok: true; synced: number }> {
    const response = await tx.call('PUT', API.sessionsIndex, { entries })
    const body = await readJsonCapped<{ synced?: unknown }>(response, 64 * 1024, 'session sync').catch(() => undefined)
    return { ok: true, synced: typeof body?.synced === 'number' ? body.synced : entries.length }
  }
