import type { AppContext } from '../app-context.ts'
import { composeCapabilities, EMAIL, parseBoundedInt, str } from '../app-helpers.ts'
import { ATTRIBUTE_KEY_RE, normalizeUserAttributes } from '../attributes.ts'
import { queryAudit, verifyAudit } from '../audit.ts'
import { csvCell, parseCsv } from '../csv.ts'
import { HttpError, readJson, readText, type Router, sendJson, sendJsonCompressed } from '../http.ts'
import { MCP_SECRET_MASK, redactMcpConfig } from '../mcp-credentials.ts'
import { localDay } from '../metering.ts'
import { generateInitialPassword, hashPassword, validatePasswordStrength } from '../password.ts'
import { isFullOrSplitAdminRole, PASSWORD_LOGIN_MODES, passwordLoginModeOf, type Role, ROLES, type Store, tenantBranding, type User } from '../store.ts'
import { PROTOCOL_VERSION } from '@dsmatrix/protocol'

export function registerAdminUsersOrgRoutes(router: Router, app: AppContext): void {
  const { config, db, revisionNotifier, store, auth, market, knowledgeStore, metering, composer, approvalStore } = app
  const { assertAdminChangeAllowed, adminWithCaps, requireConsoleSession, requireSecurityWrite, requireAuditRead, admin, assertFormalLoginRemains, adminMe, offboard } = app.guards
  const { activeDirectoryConfig, activeOidcConfig, mutateIdentity } = app.identity

  router.get('/admin/api/me', async (ctx) => {
    const { me, caps, tenant } = await requireConsoleSession(ctx)
    sendJson(ctx.res, 200, await adminMe(me, caps, tenant))
  })

  router.get('/admin/api/navigation', async (ctx) => {
    const { me: current, caps, tenant } = await requireConsoleSession(ctx)
    const count = async (sql: string): Promise<number> => Number((await db.get<{ n: number }>(sql, [store.tenantId]))?.n ?? 0)
    const isFull = caps.consoleScope === 'full'
    const [payload, members, devices, profiles, kbPendingSubmissions, skillPendingSubmissions, pendingApprovals] = await Promise.all([
      adminMe(current, caps, tenant),
      isFull ? count("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND status = 'active'") : Promise.resolve(0),
      isFull ? count("SELECT COUNT(*) AS n FROM devices WHERE tenant_id = $1 AND status = 'active' AND COALESCE(device_kind, 'desktop') <> 'web_managed'") : Promise.resolve(0),
      isFull ? count('SELECT COUNT(*) AS n FROM profiles WHERE tenant_id = $1 AND archived_at IS NULL') : Promise.resolve(0),
      current.role === 'secadmin'
        ? Promise.resolve(0)
        : knowledgeStore.pendingSubmissionCount(isFull ? undefined : caps.managedSpaceIds),
      isFull && current.role !== 'secadmin'
        ? count("SELECT COUNT(*) AS n FROM skill_submissions WHERE tenant_id = $1 AND status = 'pending'")
        : Promise.resolve(0),
      isFull
        ? approvalStore.countVisiblePendingApprovalsForAdmin(current.id)
        : Promise.resolve(0),
    ])
    sendJson(ctx.res, 200, { me: payload, counts: { members, devices, profiles, kbPendingSubmissions, skillPendingSubmissions, pendingApprovals } })
  })

  router.patch('/admin/api/organization', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    const body = await readJson(ctx.req) as {
      name?: unknown
      allowPersonal?: unknown
      branding?: { appName?: unknown; workbenchTitle?: unknown; logoSvg?: unknown }
      maxDevicesPerUser?: unknown
      deviceLimitPolicy?: unknown
      idleTimeoutEnabled?: unknown
      idleTimeoutMinutes?: unknown
      passwordLoginEnabled?: unknown
      passwordLoginMode?: unknown
      threeAdminMode?: unknown
      selfRole?: unknown
      kbSpaceManagerCrossDept?: unknown
      kbMaxSpacesPerCreator?: unknown
    }
    const brandingPatch = body.branding !== undefined && typeof body.branding === 'object' && body.branding !== null && !Array.isArray(body.branding)
      ? body.branding
      : undefined
    if (body.branding !== undefined && brandingPatch === undefined) throw new HttpError(400, 'invalid_branding')
    const touchesSystem = body.name !== undefined || brandingPatch !== undefined
    const touchesDelegation = body.kbSpaceManagerCrossDept !== undefined || body.kbMaxSpacesPerCreator !== undefined
    const touchesThreeAdmin = body.threeAdminMode !== undefined
    const touchesSecurity = body.allowPersonal !== undefined
      || body.maxDevicesPerUser !== undefined
      || body.deviceLimitPolicy !== undefined
      || body.idleTimeoutEnabled !== undefined
      || body.idleTimeoutMinutes !== undefined
      || body.passwordLoginEnabled !== undefined
      || body.passwordLoginMode !== undefined
      || touchesThreeAdmin
      || touchesDelegation
    if (!touchesSystem && !touchesSecurity) {
      throw new HttpError(400, 'invalid_organization_name')
    }
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (touchesSystem && !caps.canManageSystem) throw new HttpError(403, 'system_role_required', 'System administrator permission is required.')
    if (touchesSecurity && !caps.canManageSecurity) throw new HttpError(403, 'security_role_required', 'Security administrator permission is required.')
    const mutatesPasswordPolicy = body.passwordLoginMode !== undefined || body.passwordLoginEnabled !== undefined || touchesThreeAdmin
    let selfConvertedRole: Role | undefined
    const applyTenantPatch = async () => {
      if (body.threeAdminMode !== undefined && typeof body.threeAdminMode !== 'boolean') {
        throw new HttpError(400, 'invalid_three_admin_mode')
      }
      if (body.threeAdminMode === false) {
        const currentTenant = await store.tenant({ fresh: true })
        if (currentTenant.three_admin_mode !== 0) {
          throw new HttpError(
            403,
            'three_admin_disable_requires_cli',
            'Three-admin separation mode cannot be disabled over HTTP by a single role. Use the server CLI command `disable-three-admin`.',
          )
        }
      }
      if (body.threeAdminMode === true) {
        if (me.role === 'admin') {
          if (body.selfRole !== 'sysadmin' && body.selfRole !== 'secadmin') {
            throw new HttpError(400, 'invalid_self_role', 'Please select sysadmin or secadmin for your own account before enabling three-admin mode.')
          }
          selfConvertedRole = body.selfRole
        }
        const users = await store.users()
        const roleCounts: Record<string, number> = { admin: 0, sysadmin: 0, secadmin: 0, auditor: 0 }
        for (const u of users) {
          if (u.status !== 'active') continue
          const effectiveRole = (selfConvertedRole !== undefined && u.id === me.id) ? selfConvertedRole : u.role
          if (effectiveRole in roleCounts) roleCounts[effectiveRole] = (roleCounts[effectiveRole] ?? 0) + 1
        }
        const missingRoles: string[] = []
        if ((roleCounts['sysadmin'] ?? 0) < 1) missingRoles.push('sysadmin')
        if ((roleCounts['secadmin'] ?? 0) < 1) missingRoles.push('secadmin')
        if ((roleCounts['auditor'] ?? 0) < 1) missingRoles.push('auditor')
        const remainingAdmins = roleCounts['admin'] ?? 0
        if (missingRoles.length > 0 || remainingAdmins > 0) {
          throw new HttpError(
            409,
            'three_admin_roles_incomplete',
            'Enabling three-admin mode requires at least one active sysadmin, secadmin, and auditor, and no remaining legacy admin accounts.',
            { missingRoles, remainingAdmins },
          )
        }
      }
      if (body.passwordLoginMode !== undefined) {
        if (typeof body.passwordLoginMode !== 'string' || !(PASSWORD_LOGIN_MODES as readonly string[]).includes(body.passwordLoginMode)) {
          throw new HttpError(400, 'invalid_password_login_mode')
        }
        if (body.passwordLoginMode === 'off') {
          await assertFormalLoginRemains({
            directory: activeDirectoryConfig(),
            oidc: activeOidcConfig(),
            passwordLoginMode: 'off',
          })
        }
      } else if (body.passwordLoginEnabled !== undefined) {
        if (typeof body.passwordLoginEnabled !== 'boolean') throw new HttpError(400, 'invalid_password_login_enabled')
        if (!body.passwordLoginEnabled) {
          const currentMode = passwordLoginModeOf(await store.tenant({ fresh: true }))
          if (currentMode === 'admins_only') {
            throw new HttpError(400, 'password_login_mode_required', 'passwordLoginMode is required when changing the administrators-only password policy.')
          }
          await assertFormalLoginRemains({
            directory: activeDirectoryConfig(),
            oidc: activeOidcConfig(),
            passwordLoginMode: 'off',
          })
        }
      }
      return store.updateTenant({
        ...body.name !== undefined && { name: body.name },
        ...body.allowPersonal !== undefined && { allowPersonal: body.allowPersonal },
        ...brandingPatch !== undefined && { branding: brandingPatch },
        ...body.maxDevicesPerUser !== undefined && { maxDevicesPerUser: body.maxDevicesPerUser },
        ...body.deviceLimitPolicy !== undefined && { deviceLimitPolicy: body.deviceLimitPolicy },
        ...body.idleTimeoutEnabled !== undefined && { idleTimeoutEnabled: body.idleTimeoutEnabled },
        ...body.idleTimeoutMinutes !== undefined && { idleTimeoutMinutes: body.idleTimeoutMinutes },
        ...body.kbSpaceManagerCrossDept !== undefined && { kbSpaceManagerCrossDept: body.kbSpaceManagerCrossDept },
        ...body.kbMaxSpacesPerCreator !== undefined && { kbMaxSpacesPerCreator: body.kbMaxSpacesPerCreator },
        ...body.threeAdminMode !== undefined && { threeAdminMode: body.threeAdminMode },
        ...body.passwordLoginMode !== undefined
          ? { passwordLoginMode: body.passwordLoginMode }
          : body.passwordLoginEnabled !== undefined && { passwordLoginEnabled: body.passwordLoginEnabled },
      }, selfConvertedRole !== undefined ? { convertUserRole: { userId: me.id, role: selfConvertedRole } } : undefined)
    }
    const updated = mutatesPasswordPolicy ? await mutateIdentity(applyTenantPatch) : await applyTenantPatch()
    const allowPersonal = updated.allow_personal !== 0
    const branding = tenantBranding(updated)
    const passwordLoginMode = passwordLoginModeOf(updated)
    const threeAdminMode = updated.three_admin_mode !== 0
    const kbSpaceManagerCrossDept = updated.kb_space_manager_cross_dept !== 0
    if (touchesThreeAdmin) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'organization.three_admin_updated',
        target: updated.id,
        detail: { threeAdminMode, ...(selfConvertedRole !== undefined ? { selfRole: selfConvertedRole } : {}) },
      })
    }
    if (touchesDelegation) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'kb.delegation.updated',
        target: updated.id,
        detail: { kbSpaceManagerCrossDept, kbMaxSpacesPerCreator: updated.kb_max_spaces_per_creator },
      })
    }
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'organization.updated',
      target: updated.id,
      detail: {
        name: updated.name,
        allowPersonal,
        maxDevicesPerUser: updated.max_devices_per_user,
        deviceLimitPolicy: updated.device_limit_policy,
        idleTimeoutEnabled: updated.idle_timeout_enabled !== 0,
        idleTimeoutMinutes: updated.idle_timeout_minutes,
        passwordLoginEnabled: passwordLoginMode === 'all',
        passwordLoginMode,
        threeAdminMode,
        kbSpaceManagerCrossDept,
        kbMaxSpacesPerCreator: updated.kb_max_spaces_per_creator,
        hasBranding: branding !== undefined,
      },
    })
    sendJson(ctx.res, 200, {
      id: updated.id,
      name: updated.name,
      revision: updated.config_revision,
      allowPersonal,
      maxDevicesPerUser: updated.max_devices_per_user,
      deviceLimitPolicy: updated.device_limit_policy,
      idleTimeoutEnabled: updated.idle_timeout_enabled !== 0,
      idleTimeoutMinutes: updated.idle_timeout_minutes,
      passwordLoginEnabled: passwordLoginMode === 'all',
      passwordLoginMode,
      threeAdminMode,
      kbSpaceManagerCrossDept,
      kbMaxSpacesPerCreator: updated.kb_max_spaces_per_creator,
      branding: branding ?? null,
    })
  })

  router.post('/admin/api/me/password', async (ctx) => {
    const { me } = await requireConsoleSession(ctx)
    if (me.role === 'bootstrap' || me.sessionId === undefined) throw new HttpError(400, 'password_not_set')
    const body = await readJson(ctx.req) as { currentPassword?: unknown; newPassword?: unknown }
    if (typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string') {
      throw new HttpError(400, 'invalid_password_payload')
    }
    const revokedDevices = await auth.changeOwnPassword(me.id, body.currentPassword, body.newPassword, me.sessionId)
    for (const revokedDeviceId of revokedDevices) {
      await composer.revokeDeviceKey(revokedDeviceId)
    }
    await knowledgeStore.revokeUserTokens(me.id)
    await market.revokeUserSkillTokens(me.id)
    if (revokedDevices.length > 0) revisionNotifier.notify('password_changed')
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/users', async (ctx) => {
    await admin(ctx, false)
    if (ctx.url.searchParams.get('paged') !== '1') {
      sendJson(ctx.res, 200, await store.users())
      return
    }
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const offset = parseBoundedInt(ctx.url.searchParams.get('offset'), 0, 0, 1_000_000)
    const status = ctx.url.searchParams.get('status')?.trim() ?? ''
    const dept = ctx.url.searchParams.get('departmentId')?.trim() ?? ''
    const q = ctx.url.searchParams.get('q')?.trim() ?? ''
    sendJson(ctx.res, 200, await store.usersPaged({
      limit,
      offset,
      ...(status !== '' ? { status } : {}),
      ...(dept !== '' ? { departmentId: dept } : {}),
      ...(q !== '' ? { q } : {}),
    }))
  })

  router.get('/admin/api/directory/lookup', async (ctx) => {
    await admin(ctx, false)
    const parseIds = (raw: string | null): string[] => {
      if (raw === null || raw.trim() === '') return []
      return [...new Set(raw.split(',').map(item => item.trim()).filter(Boolean))].slice(0, 200)
    }
    const userIds = parseIds(ctx.url.searchParams.get('userIds'))
    const deptIds = parseIds(ctx.url.searchParams.get('departmentIds'))
    const users: Record<string, string> = {}
    const departments: Record<string, string> = {}
    if (userIds.length > 0) {
      const ph = userIds.map((_, i) => '$' + String(i + 2)).join(', ')
      for (const row of await db.all<{ id: string; name: string }>(`SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${ph})`, [store.tenantId, ...userIds])) {
        users[row.id] = row.name
      }
    }
    if (deptIds.length > 0) {
      const ph = deptIds.map((_, i) => '$' + String(i + 2)).join(', ')
      for (const row of await db.all<{ id: string; name: string }>(`SELECT id, name FROM departments WHERE tenant_id = $1 AND id IN (${ph})`, [store.tenantId, ...deptIds])) {
        departments[row.id] = row.name
      }
    }
    sendJson(ctx.res, 200, { users, departments })
  })

  router.get('/admin/api/attribute-keys', async (ctx) => {
    await admin(ctx, false)
    const keys = new Set(await store.attributeKeys())
    for (const key of Object.keys(activeOidcConfig()?.claimMappings ?? {})) keys.add(key)
    sendJson(ctx.res, 200, [...keys].sort())
  })

  router.post('/admin/api/users', async (ctx) => {
    const { me, caps, tenant } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'system_role_required')
    const body = await readJson(ctx.req) as { name?: unknown; email?: unknown; role?: unknown; departmentId?: unknown; attributes?: unknown; password?: unknown; mustChangePassword?: unknown; canCreateKbSpace?: unknown }
    let role: Role = 'member'
    if (body.role !== undefined && body.role !== null && body.role !== '') {
      if (!(ROLES as readonly unknown[]).includes(body.role)) throw new HttpError(400, 'invalid_role')
      role = body.role as Role
    }
    const canCreateKbSpace = body.canCreateKbSpace === true
    if ((role !== 'member' || canCreateKbSpace || (body.password !== undefined && body.password !== '')) && !caps.canManageSecurity) {
      throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to assign roles, passwords, or space creation privileges.')
    }
    if (tenant.three_admin_mode !== 0 && role === 'admin') {
      throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
    }
    const name = str(body.name, 'name')
    // The e-mail is how sign-in finds this person: a mistyped one locks them out silently.
    const email = typeof body.email === 'string' && body.email.trim() !== '' ? body.email.trim().toLowerCase() : null
    if (email !== null && (email.length > 254 || !EMAIL.test(email))) throw new HttpError(400, 'invalid_email')
    if (email !== null && await store.userByEmail(email) !== undefined) throw new HttpError(409, 'email_taken')
    let initialPasswordHash: string | undefined
    if (body.password !== undefined && body.password !== '') {
      if (email === null) throw new HttpError(400, 'email_required_for_password')
      const strength = validatePasswordStrength(body.password)
      if (!strength.ok) throw new HttpError(400, 'password_too_weak', 'Password must be 8–128 characters and include both letters and numbers.')
      initialPasswordHash = await hashPassword(strength.value)
    }
    const attributes = body.attributes !== undefined ? normalizeUserAttributes(body.attributes) : undefined
    const person = await store.createUser({
      name, email, role, canCreateKbSpace,
      departmentId: typeof body.departmentId === 'string' && body.departmentId !== '' ? body.departmentId : null,
      ...attributes !== undefined && { attributes },
      ...initialPasswordHash !== undefined && { password: { hash: initialPasswordHash, mustChangePassword: body.mustChangePassword !== false } },
    })
    await store.audit({
      actorType: 'admin', actorId: me.id, action: 'user.created', target: person.id,
      detail: { role, ...(canCreateKbSpace ? { canCreateKbSpace: true } : {}), ...initialPasswordHash !== undefined && { hasPassword: true }, ...attributes !== undefined && Object.keys(attributes).length > 0 && { attributeKeys: Object.keys(attributes).sort() } },
    })
    sendJson(ctx.res, 200, person)
  })

  router.post('/admin/api/users/:id/password', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const person = await store.user(id)
    if (person === undefined) throw new HttpError(404, 'user_not_found')
    if (person.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use the service accounts API for service accounts.')
    if (person.email === null || person.email === '') throw new HttpError(400, 'email_required_for_password')
    const body = await readJson(ctx.req) as { password?: unknown; mustChangePassword?: unknown }
    const strength = validatePasswordStrength(body.password)
    if (!strength.ok) throw new HttpError(400, 'password_too_weak', 'Password must be 8–128 characters and include both letters and numbers.')
    const mustChange = body.mustChangePassword !== false
    await store.setUserPassword(id, await hashPassword(strength.value), mustChange)
    await auth.revokeUserSessions(id, 'password_reset')
    await composer.revokeGatewayKey(id)
    await knowledgeStore.revokeUserTokens(id)
    await market.revokeUserSkillTokens(id)
    revisionNotifier.notify('password_reset')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'user.password_reset', target: id, detail: { mustChangePassword: mustChange } })
    sendJson(ctx.res, 200, (await store.user(id)) ?? person)
  })

  router.delete('/admin/api/users/:id/password', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const person = await mutateIdentity(async () => {
      const target = await store.user(id)
      if (target === undefined) throw new HttpError(404, 'user_not_found')
      if (target.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use the service accounts API for service accounts.')
      if (isFullOrSplitAdminRole(target.role) && target.status === 'active' && target.has_password) {
        const tenant = await store.tenant()
        await assertFormalLoginRemains({
          directory: activeDirectoryConfig(),
          oidc: activeOidcConfig(),
          passwordLoginMode: passwordLoginModeOf(tenant),
          excludingPasswordAdminId: id,
        })
      }
      await store.clearUserPassword(id)
      return (await store.user(id)) ?? target
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'user.password_cleared', target: id })
    sendJson(ctx.res, 200, person)
  })

  router.post('/admin/api/users/:id/unlock', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const target = await store.user(id)
    if (target === undefined) throw new HttpError(404, 'user_not_found')
    if (target.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use the service accounts API for service accounts.')
    await store.unlockUser(id)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'user.unlocked', target: id })
    sendJson(ctx.res, 200, (await store.user(id)) as User)
  })

  router.patch('/admin/api/users/:id', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'system_role_required')
    const id = ctx.params['id'] ?? ''
    const before = await store.user(id)
    if (before === undefined) throw new HttpError(404, 'user_not_found')
    if (before.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use the service accounts API for service accounts.')
    const body = await readJson(ctx.req) as { role?: unknown; status?: unknown; departmentId?: unknown; name?: unknown; email?: unknown; attributes?: unknown; canCreateKbSpace?: unknown }
    const patch: Parameters<Store['updateUser']>[1] = {}
    if (body.role !== undefined) { if (!(ROLES as readonly unknown[]).includes(body.role)) throw new HttpError(400, 'invalid_role'); patch.role = body.role as Role }
    if (body.status !== undefined) { if (body.status !== 'active' && body.status !== 'disabled') throw new HttpError(400, 'invalid_status'); patch.status = body.status }
    if (body.departmentId !== undefined) patch.departmentId = typeof body.departmentId === 'string' && body.departmentId !== '' ? body.departmentId : null
    if (body.name !== undefined) patch.name = str(body.name, 'name')
    if (body.email !== undefined) {
      if (typeof body.email !== 'string') throw new HttpError(400, 'invalid_email')
      const normalized = body.email.trim().toLowerCase()
      if (normalized === '' || normalized.length > 254 || !EMAIL.test(normalized)) throw new HttpError(400, 'invalid_email')
      patch.email = normalized
    }
    if (body.attributes !== undefined) patch.attributes = normalizeUserAttributes(body.attributes)
    if (body.canCreateKbSpace !== undefined) {
      if (typeof body.canCreateKbSpace !== 'boolean') throw new HttpError(400, 'invalid_can_create_kb_space')
      patch.canCreateKbSpace = body.canCreateKbSpace
    }
    const emailChanged = patch.email !== undefined && patch.email !== before.email
    const matchAttrKey = activeOidcConfig()?.matchAttribute
    const changedAttrKeys = patch.attributes === undefined
      ? []
      : [...new Set([...Object.keys(before.attributes), ...Object.keys(patch.attributes)])]
        .filter(k => before.attributes[k] !== patch.attributes?.[k])
    const mutatesSensitiveAttr = changedAttrKeys.length > 0
      && (before.role !== 'member' || (matchAttrKey !== undefined && changedAttrKeys.includes(matchAttrKey)))
    const mutatesSecurityFields = (patch.role !== undefined && patch.role !== before.role)
      || (patch.status !== undefined && patch.status !== before.status)
      || (patch.canCreateKbSpace !== undefined && patch.canCreateKbSpace !== before.can_create_kb_space)
      || emailChanged
      || mutatesSensitiveAttr
    if (mutatesSecurityFields && !caps.canManageSecurity) {
      throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify roles, account status, email, sensitive attributes, or space creation privileges.')
    }
    const mutatesAdminAccess = patch.role !== undefined || patch.status !== undefined
    const applyUserPatch = async () => {
      const latest = mutatesAdminAccess ? ((await store.user(id)) ?? before) : before
      await assertAdminChangeAllowed(me.id, latest, patch.role ?? latest.role, patch.status ?? latest.status)
      return store.updateUser(id, patch)
    }
    const person = mutatesAdminAccess ? await mutateIdentity(applyUserPatch) : await applyUserPatch()
    if (emailChanged) {
      await auth.revokeUserSessions(person.id, 'email_changed')
      await knowledgeStore.revokeUserTokens(person.id)
      await market.revokeUserSkillTokens(person.id)
      revisionNotifier.notify('email_changed')
    }
    if (patch.departmentId !== undefined && patch.departmentId !== before.department_id) {
      await knowledgeStore.pruneUnauthorizedSubscriptions(undefined, { userId: person.id })
    }
    if (patch.status === 'disabled') await offboard(person.id)
    const { attributes: nextAttrs, ...auditPatch } = patch
    await store.audit({
      actorType: 'admin', actorId: me.id, action: 'user.updated', target: person.id,
      detail: {
        ...auditPatch,
        ...nextAttrs !== undefined && { attributeKeys: Object.keys(nextAttrs).sort() },
        ...emailChanged && before.email !== null && { oldEmail: before.email },
      },
    })
    sendJson(ctx.res, 200, person)
  })

  router.post('/admin/api/users/import', async (ctx) => {
    const { me, caps, tenant } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'system_role_required')
    const rows = parseCsv(await readText(ctx.req, 2_000_000))
    if (rows.length > 5_001) {
      throw new HttpError(400, 'csv_too_many_rows', 'CSV import supports at most 5,000 rows per upload.')
    }
    const rawHeader = rows[0]?.map(cell => cell.trim()) ?? []
    const header = rawHeader.map(cell => cell.toLowerCase())
    const column = (name: string): number => header.indexOf(name)
    if (column('name') < 0 || column('email') < 0) throw new HttpError(400, 'csv_header', 'The first row must name the columns: name,email,department,role')
    const attrColumns: Array<{ key: string; index: number }> = []
    for (let i = 0; i < rawHeader.length; i += 1) {
      const rawCol = rawHeader[i] ?? ''
      const lowerCol = header[i] ?? ''
      if (lowerCol.startsWith('attr:')) {
        const key = rawCol.slice(5).trim()
        if (!ATTRIBUTE_KEY_RE.test(key)) throw new HttpError(400, 'invalid_attributes', 'Invalid attribute column: ' + rawCol)
        attrColumns.push({ key, index: i })
      }
    }
    const employeeCol = column('employee_id')
    if (employeeCol >= 0 && !attrColumns.some(col => col.key === 'employee_id')) {
      attrColumns.push({ key: 'employee_id', index: employeeCol })
    }
    const generatePasswords = ctx.url.searchParams.get('generatePasswords') === '1'
    if (generatePasswords && !caps.canManageSecurity) {
      throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to generate initial passwords.')
    }
    const existingUsers = await store.users()
    const byEmail = new Map<string, User>()
    const projectedRoles = new Map<string, Role>()
    let hadActiveAdmin = false
    let hadSysadmin = false
    let hadSecadmin = false
    let hadAuditor = false
    for (const user of existingUsers) {
      if (user.email !== null) byEmail.set(user.email.toLowerCase(), user)
      if (user.status === 'active') {
        projectedRoles.set(user.id, user.role)
        if (isFullOrSplitAdminRole(user.role)) hadActiveAdmin = true
        if (user.role === 'sysadmin') hadSysadmin = true
        if (user.role === 'secadmin') hadSecadmin = true
        if (user.role === 'auditor') hadAuditor = true
      }
    }
    const matchAttrKey = activeOidcConfig()?.matchAttribute
    const simulatedEmailRoles = new Map<string, Role>()
    const simulatedNewAttrs = new Map<string, Record<string, string>>()
    const parsePrecheckAttrs = (row: string[]): Record<string, string> | undefined => {
      if (attrColumns.length === 0) return undefined
      const raw: Record<string, string> = {}
      for (const col of attrColumns) {
        const val = row[col.index]?.trim() ?? ''
        if (val !== '') raw[col.key] = val
      }
      if (Object.keys(raw).length === 0) return undefined
      try {
        return normalizeUserAttributes(raw)
      } catch {
        return undefined
      }
    }
    for (const row of rows.slice(1)) {
      const name = row[column('name')]?.trim() ?? ''
      const email = row[column('email')]?.trim().toLowerCase() ?? ''
      const rawRole = column('role') >= 0 ? (row[column('role')]?.trim().toLowerCase() ?? '') : ''
      if (!EMAIL.test(email) || (rawRole !== '' && !ROLES.includes(rawRole as Role))) continue
      const existing = byEmail.get(email)
      if (existing !== undefined) {
        const targetRole: Role = rawRole === '' ? (simulatedEmailRoles.get(email) ?? existing.role) : rawRole as Role
        const prevRole = simulatedEmailRoles.get(email) ?? existing.role
        if (targetRole !== prevRole || (rawRole !== '' && targetRole !== existing.role)) {
          if (!caps.canManageSecurity) {
            throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify roles.')
          }
          if (tenant.three_admin_mode !== 0 && targetRole === 'admin') {
            throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
          }
          if (existing.id === me.id && isFullOrSplitAdminRole(existing.role) && targetRole !== existing.role) {
            throw new HttpError(409, 'cannot_demote_self', 'You cannot remove your own administrator role.')
          }
        }
        if (!caps.canManageSecurity) {
          const preAttrs = parsePrecheckAttrs(row)
          if (preAttrs !== undefined) {
            const changedAttrKeys = Object.entries(preAttrs)
              .filter(([k, v]) => existing.attributes[k] !== v)
              .map(([k]) => k)
            if (changedAttrKeys.length > 0 && (existing.role !== 'member' || (matchAttrKey !== undefined && changedAttrKeys.includes(matchAttrKey)))) {
              throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify privileged user attributes or identity match attributes.')
            }
          }
        }
        simulatedEmailRoles.set(email, targetRole)
        if (existing.status === 'active') projectedRoles.set(existing.id, targetRole)
      } else {
        if (name === '' && !simulatedEmailRoles.has(email)) continue
        const targetRole: Role = rawRole === '' ? (simulatedEmailRoles.get(email) ?? 'member') : rawRole as Role
        if (targetRole !== 'member' && !caps.canManageSecurity) {
          throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to assign roles.')
        }
        if (tenant.three_admin_mode !== 0 && targetRole === 'admin') {
          throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
        }
        if (!caps.canManageSecurity) {
          const preAttrs = parsePrecheckAttrs(row)
          const priorNewAttrs = simulatedNewAttrs.get(email)
          if (priorNewAttrs !== undefined && preAttrs !== undefined) {
            if (matchAttrKey !== undefined && Object.hasOwn(preAttrs, matchAttrKey) && priorNewAttrs[matchAttrKey] !== preAttrs[matchAttrKey]) {
              throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify privileged user attributes or identity match attributes.')
            }
            simulatedNewAttrs.set(email, { ...priorNewAttrs, ...preAttrs })
          } else if (priorNewAttrs === undefined) {
            simulatedNewAttrs.set(email, preAttrs ?? {})
          }
        }
        simulatedEmailRoles.set(email, targetRole)
        projectedRoles.set('new:' + email, targetRole)
      }
    }
    const finalRoles = [...projectedRoles.values()]
    if (hadActiveAdmin && !finalRoles.some(isFullOrSplitAdminRole)) {
      throw new HttpError(409, 'last_admin', 'At least one active administrator must remain.')
    }
    if (tenant.three_admin_mode !== 0) {
      if (hadSysadmin && !finalRoles.includes('sysadmin')) {
        throw new HttpError(409, 'last_sysadmin', 'At least one active system administrator must remain.')
      }
      if (hadSecadmin && !finalRoles.includes('secadmin')) {
        throw new HttpError(409, 'last_secadmin', 'At least one active security administrator must remain.')
      }
      if (hadAuditor && !finalRoles.includes('auditor')) {
        throw new HttpError(409, 'last_auditor', 'At least one active auditor must remain.')
      }
    }
    let created = 0
    let updated = 0
    let needsRevisionBump = false
    const errors: string[] = []
    const credentials: Array<{ name: string; email: string; password: string }> = []
    const existingUsersByEmail = new Map<string, User>(byEmail)
    const departmentCache = new Map<string, string | null>()
    const resolveDepartmentId = async (path: string): Promise<{ ok: true; id: string | null } | { ok: false }> => {
      if (departmentCache.has(path)) {
        const cached = departmentCache.get(path) ?? null
        return caps.canManageSystem || cached !== null ? { ok: true, id: cached } : { ok: false }
      }
      const id = caps.canManageSystem
        ? await store.departmentByPath(path)
        : await store.findDepartmentByPath(path)
      departmentCache.set(path, id)
      if (!caps.canManageSystem && id === null) return { ok: false }
      return { ok: true, id }
    }
    try {
      for (const [index, row] of rows.slice(1).entries()) {
        const name = row[column('name')]?.trim() ?? ''
        const email = row[column('email')]?.trim().toLowerCase() ?? ''
        const rawRole = column('role') >= 0 ? (row[column('role')]?.trim().toLowerCase() ?? '') : ''
        const rawDept = column('department') >= 0 ? (row[column('department')]?.trim() ?? '') : ''
        if (!EMAIL.test(email) || (rawRole !== '' && !ROLES.includes(rawRole as Role))) {
          errors.push('row ' + String(index + 2) + ': invalid name, email or role')
          continue
        }
        const rawAttrs: Record<string, string> = {}
        for (const col of attrColumns) {
          const val = row[col.index]?.trim() ?? ''
          if (val !== '') rawAttrs[col.key] = val
        }
        let rowAttrs: Record<string, string> = {}
        if (Object.keys(rawAttrs).length > 0) {
          try {
            rowAttrs = normalizeUserAttributes(rawAttrs)
          } catch {
            errors.push('row ' + String(index + 2) + ': invalid attribute value')
            continue
          }
        }
        const existing = existingUsersByEmail.get(email)
        if (existing === undefined) {
          if (name === '') {
            errors.push('row ' + String(index + 2) + ': invalid name, email or role')
            continue
          }
          const role: Role = rawRole === '' ? 'member' : rawRole as Role
          if (role !== 'member' && !caps.canManageSecurity) {
            throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to assign roles.')
          }
          if (tenant.three_admin_mode !== 0 && role === 'admin') {
            throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
          }
          let departmentId: string | null = null
          if (rawDept !== '') {
            const resolvedDept = await resolveDepartmentId(rawDept)
            if (!resolvedDept.ok) {
              errors.push('row ' + String(index + 2) + ': department not found (system administrator permission required to create departments)')
              continue
            }
            departmentId = resolvedDept.id
          }
          const plainPassword = generatePasswords ? generateInitialPassword() : undefined
          const passwordHash = plainPassword !== undefined ? await hashPassword(plainPassword) : undefined
          const createdUser = await store.createUser({
            name,
            email,
            role,
            departmentId,
            bumpRevision: false,
            ...(Object.keys(rowAttrs).length > 0 ? { attributes: rowAttrs } : {}),
            ...(passwordHash !== undefined ? { password: { hash: passwordHash, mustChangePassword: true } } : {}),
          })
          existingUsersByEmail.set(email, createdUser)
          if (plainPassword !== undefined) {
            credentials.push({ name, email, password: plainPassword })
          }
          created += 1
          needsRevisionBump = true
        } else {
          const patch: Parameters<Store['updateUser']>[1] = {}
          if (rawRole !== '' && rawRole !== existing.role) {
            if (!caps.canManageSecurity) {
              throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify roles.')
            }
            if (tenant.three_admin_mode !== 0 && rawRole === 'admin') {
              throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
            }
            patch.role = rawRole as Role
          }
          // The directory owns name and department of the people it manages; the CSV can still set the role and extended attributes.
          if (existing.source === null) {
            if (name !== '' && name !== existing.name) patch.name = name
            if (rawDept !== '') {
              const resolvedDept = await resolveDepartmentId(rawDept)
              if (!resolvedDept.ok) {
                errors.push('row ' + String(index + 2) + ': department not found (system administrator permission required to create departments)')
                continue
              }
              if (resolvedDept.id !== existing.department_id) patch.departmentId = resolvedDept.id
            }
          }
          if (Object.keys(rowAttrs).length > 0) {
            let merged: Record<string, string>
            try {
              merged = normalizeUserAttributes({ ...existing.attributes, ...rowAttrs })
            } catch {
              errors.push('row ' + String(index + 2) + ': invalid or too many attributes')
              continue
            }
            const changedAttrKeys = Object.entries(rowAttrs)
              .filter(([k, v]) => existing.attributes[k] !== v)
              .map(([k]) => k)
            if (changedAttrKeys.length > 0) {
              if (!caps.canManageSecurity && (existing.role !== 'member' || (matchAttrKey !== undefined && changedAttrKeys.includes(matchAttrKey)))) {
                throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify privileged user attributes or identity match attributes.')
              }
              patch.attributes = merged
            }
          }
          if (Object.keys(patch).length > 0) {
            if (patch.role !== undefined) {
              try {
                const saved = await mutateIdentity(async () => {
                  const latest = (await store.user(existing.id)) ?? existing
                  await assertAdminChangeAllowed(me.id, latest, patch.role as Role, latest.status)
                  return store.updateUser(existing.id, patch, { bumpRevision: false })
                })
                existingUsersByEmail.set(email, saved)
                updated += 1
                needsRevisionBump = true
              } catch (error) {
                if (error instanceof HttpError && error.status === 409) {
                  errors.push('row ' + String(index + 2) + ': ' + error.message)
                  continue
                }
                throw error
              }
            } else {
              const saved = await store.updateUser(existing.id, patch, { bumpRevision: false })
              existingUsersByEmail.set(email, saved)
              updated += 1
              needsRevisionBump = true
            }
          }
        }
      }
    } finally {
      if (needsRevisionBump) await store.bumpRevision()
    }
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'users.imported',
      detail: { created, updated, errors: errors.length, ...credentials.length > 0 && { generatedPasswords: credentials.length } },
    })
    sendJson(ctx.res, 200, { created, updated, errors, ...generatePasswords && { credentials } })
  })

  router.get('/admin/api/departments', async (ctx) => { await admin(ctx, false); sendJson(ctx.res, 200, await store.departments()) })

  router.post('/admin/api/departments', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { name?: unknown; parentId?: unknown }
    const department = await store.createDepartment(str(body.name, 'name'), typeof body.parentId === 'string' && body.parentId !== '' ? body.parentId : null)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'department.created', target: department.id })
    sendJson(ctx.res, 200, department)
  })

  router.get('/admin/api/users/:id/desired-state', async (ctx) => {
    await admin(ctx, false)
    const person = await store.user(ctx.params['id'] ?? '')
    if (person === undefined) throw new HttpError(404, 'user_not_found')
    const state = await composer.compose(person, undefined, composeCapabilities(PROTOCOL_VERSION))
    if (state.credentials !== undefined) state.credentials = Object.fromEntries(Object.keys(state.credentials).map(name => [name, MCP_SECRET_MASK]))
    if (state.mcp !== undefined) state.mcp = state.mcp.map(redactMcpConfig)
    await sendJsonCompressed(ctx.req, ctx.res, 200, state)
  })

  function parseAuditFilter(q: URLSearchParams) {
    const number = (name: string): number | undefined => {
      const raw = q.get(name)
      if (raw === null || raw === '') return undefined
      const parsed = Number(raw)
      return Number.isFinite(parsed) ? parsed : undefined
    }
    const sourceRaw = q.get('source')
    const source: 'server' | 'client' | undefined = sourceRaw === 'server' || sourceRaw === 'client' ? sourceRaw : undefined
    const search = q.get('q') ?? ''
    const riskOnly = q.get('risk') === '1'
    return {
      ...q.get('action') !== null && { action: q.get('action') ?? '' },
      ...q.get('actor') !== null && { actorId: q.get('actor') ?? '' },
      ...source !== undefined && { source },
      ...search.trim() !== '' && { search: search.trim() },
      ...riskOnly && { riskOnly: true },
      ...number('since') !== undefined && { since: number('since') },
      ...number('until') !== undefined && { until: number('until') },
      ...number('limit') !== undefined && { limit: number('limit') },
      ...number('before') !== undefined && { beforeSeq: number('before') },
    }
  }

  router.get('/admin/api/audit', async (ctx) => {
    await requireAuditRead(ctx)
    sendJson(ctx.res, 200, await queryAudit(db, store.tenantId, parseAuditFilter(ctx.url.searchParams)))
  })

  router.get('/admin/api/audit/export', async (ctx) => {
    const me = await requireAuditRead(ctx)
    const q = ctx.url.searchParams
    const format = q.get('format') === 'json' ? 'json' : 'csv'
    const baseFilter = parseAuditFilter(q)
    const maxRows = 10_000
    const pageSize = 1_000
    const dayTag = localDay(Date.now(), config.timeZone)
    const writeChunk = async (chunk: string): Promise<boolean> => {
      if (ctx.res.closed || ctx.res.destroyed || ctx.res.writableEnded) return false
      if (ctx.res.write(chunk)) return true
      let failed = false
      await new Promise<void>((resolve) => {
        const onDrain = (): void => { cleanup(); resolve() }
        const onClose = (): void => { cleanup(); resolve() }
        const onError = (): void => { failed = true; cleanup(); resolve() }
        const cleanup = (): void => {
          ctx.res.off('drain', onDrain)
          ctx.res.off('close', onClose)
          ctx.res.off('error', onError)
        }
        ctx.res.once('drain', onDrain)
        ctx.res.once('close', onClose)
        ctx.res.once('error', onError)
      })
      return !failed && !ctx.res.closed && !ctx.res.destroyed && !ctx.res.writableEnded
    }
    let writtenRows = 0
    let beforeSeq: number | undefined = baseFilter.beforeSeq

    if (format === 'json') {
      const [tenant, integrity] = await Promise.all([
        store.tenant(),
        verifyAudit(db, store.tenantId),
      ])
      const file = 'dsmatrix-audit-' + dayTag + '.json'
      ctx.res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="' + file + '"',
      })
      const prefix = '{"exportedAt":' + JSON.stringify(new Date().toISOString())
        + ',"organization":' + JSON.stringify({ id: tenant.id, name: tenant.name })
        + ',"integrity":' + JSON.stringify(integrity)
        + ',"events":['
      let ok = await writeChunk(prefix)
      while (ok && writtenRows < maxRows) {
        const page = await queryAudit(db, store.tenantId, {
          ...baseFilter,
          limit: Math.min(pageSize, maxRows - writtenRows),
          ...beforeSeq !== undefined && { beforeSeq },
        })
        if (page.length === 0) break
        let buf = ''
        for (const ev of page) {
          buf += (writtenRows === 0 ? '' : ',') + JSON.stringify(ev)
          writtenRows += 1
        }
        ok = await writeChunk(buf)
        const lastSeq = Number(page.at(-1)?.['seq'])
        if (page.length < pageSize || !Number.isFinite(lastSeq)) break
        beforeSeq = lastSeq
      }
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'audit.exported',
        detail: { format, rows: writtenRows },
      })
      if (ok && !ctx.res.closed && !ctx.res.destroyed) {
        ctx.res.end('],"count":' + String(writtenRows) + '}\n')
      }
      return
    }

    const file = 'dsmatrix-audit-' + dayTag + '.csv'
    const header = ['seq', 'time', 'actor_type', 'actor_id', 'actor_name', 'action', 'target', 'source', 'detail', 'hash']
    ctx.res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="' + file + '"',
    })
    const people = new Map<string, string>()
    let ok = await writeChunk('\ufeff' + header.join(',') + '\r\n')
    while (ok && writtenRows < maxRows) {
      const page = await queryAudit(db, store.tenantId, {
        ...baseFilter,
        limit: Math.min(pageSize, maxRows - writtenRows),
        ...beforeSeq !== undefined && { beforeSeq },
      })
      if (page.length === 0) break
      const missingIds = [...new Set(
        page
          .map(ev => (typeof ev['actorId'] === 'string' ? ev['actorId'] : ''))
          .filter(id => id !== '' && id !== 'bootstrap' && !people.has(id)),
      )]
      if (missingIds.length > 0) {
        const foundUsers = await store.usersByIds(missingIds)
        for (const u of foundUsers) people.set(u.id, u.name)
        for (const id of missingIds) {
          if (!people.has(id)) people.set(id, '')
        }
      }
      let buf = ''
      for (const ev of page) {
        const actorId = typeof ev['actorId'] === 'string' ? ev['actorId'] : ''
        const actorName = actorId === 'bootstrap' ? 'bootstrap' : (people.get(actorId) ?? '')
        buf += [
          ev['seq'],
          new Date(Number(ev['at'])).toISOString(),
          ev['actorType'] ?? '',
          actorId,
          actorName,
          ev['action'] ?? '',
          ev['target'] ?? '',
          ev['source'] ?? 'server',
          ev['detail'] === undefined ? '' : JSON.stringify(ev['detail']),
          ev['hash'] ?? '',
        ].map(csvCell).join(',') + '\r\n'
        writtenRows += 1
      }
      ok = await writeChunk(buf)
      const lastSeq = Number(page.at(-1)?.['seq'])
      if (page.length < pageSize || !Number.isFinite(lastSeq)) break
      beforeSeq = lastSeq
    }
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'audit.exported',
      detail: { format, rows: writtenRows },
    })
    if (ok && !ctx.res.closed && !ctx.res.destroyed) {
      ctx.res.end()
    }
  })

  router.get('/admin/api/audit/verify', async (ctx) => { await requireAuditRead(ctx); sendJson(ctx.res, 200, await verifyAudit(db, store.tenantId)) })

  router.get('/admin/api/users/:id/quotas', async (ctx) => {
    await admin(ctx, false)
    const person = await store.user(ctx.params['id'] ?? '')
    if (person === undefined) throw new HttpError(404, 'user_not_found')
    sendJson(ctx.res, 200, await metering.statusFor(person))
  })
}
