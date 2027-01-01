import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

export function registerNavConfigTests() {
  test('console EN dictionary contains zero duplicate keys across files', () => {
    const enDirUrl = new URL('../../../apps/console/src/i18n-en/', import.meta.url)
    const seen = new Map()
    const duplicates = []
    for (const fileName of readdirSync(enDirUrl).filter((name) => name.endsWith('.ts')).sort()) {
      const src = readFileSync(new URL(fileName, enDirUrl), 'utf8')
      for (const match of src.matchAll(/^\s*'((?:\\'|[^'])+)'\s*:/gm)) {
        const key = match[1].replace(/\\'/g, "'").replace(/\\n/g, '\n')
        if (seen.has(key)) duplicates.push(`${key} (${seen.get(key)}, ${fileName})`)
        else seen.set(key, fileName)
      }
    }
    assert.deepEqual(duplicates, [], 'console EN dictionary must not contain duplicate keys across files:\n' + duplicates.join('\n'))
  })

  test('console navigation Plan A layout, role visibility, and warning-badge dynamic landing hrefs', async () => {
    const { NAV, navItemMatchesHash, resolveNavItemHref, visibleNav } = await import('../../../apps/console/src/nav-config.ts')
    const groups = NAV.map((g) => ({ label: g.group, ids: g.items.map((item) => item.id) }))
    assert.deepEqual(groups, [
      { label: null, ids: ['overview'] },
      { label: '配置与资产', ids: ['profiles', 'skills', 'knowledge', 'models', 'usage'] },
      { label: '组织与接入', ids: ['members', 'devices', 'im-bindings'] },
      { label: '自动执行', ids: ['schedules', 'runners'] },
      { label: '安全与合规', ids: ['security', 'audit'] },
      { label: '系统', ids: ['branding', 'runtime-config'] },
    ])

    const byId = new Map(NAV.flatMap((g) => g.items).map((item) => [item.id, item]))
    const zeroCounts = { members: 3, devices: 2, profiles: 2, kbPendingSubmissions: 0, skillPendingSubmissions: 0, pendingApprovals: 0 }

    // Default canonical hrefs when warnCount is 0.
    assert.equal(resolveNavItemHref(byId.get('skills'), zeroCounts), '#/skills')
    assert.equal(resolveNavItemHref(byId.get('knowledge'), zeroCounts), '#/knowledge')
    assert.equal(resolveNavItemHref(byId.get('schedules'), zeroCounts), '#/schedules')
    assert.equal(resolveNavItemHref(byId.get('devices'), zeroCounts), '#/devices')

    // Actionable warnHref landing pages when warnCount > 0.
    assert.equal(resolveNavItemHref(byId.get('skills'), { ...zeroCounts, skillPendingSubmissions: 3 }), '#/skills?tab=submissions')
    assert.equal(resolveNavItemHref(byId.get('knowledge'), { ...zeroCounts, kbPendingSubmissions: 1 }), '#/knowledge?view=submissions')
    assert.equal(resolveNavItemHref(byId.get('schedules'), { ...zeroCounts, pendingApprovals: 2 }), '#/approvals')

    // Active matching uses canonical href/match prefixes, unaffected by query or warnHref.
    assert.equal(navItemMatchesHash(byId.get('schedules'), '#/approvals'), true)
    assert.equal(navItemMatchesHash(byId.get('schedules'), '#/schedules'), true)
    assert.equal(navItemMatchesHash(byId.get('skills'), '#/skills'), true)
    assert.equal(navItemMatchesHash(byId.get('skills'), '#/mcps'), true)
    assert.equal(navItemMatchesHash(byId.get('knowledge'), '#/knowledge/sp_1'), true)
    assert.equal(navItemMatchesHash(byId.get('devices'), '#/workspaces'), true)
    assert.equal(navItemMatchesHash(byId.get('devices'), '#/distribution'), true)
    assert.equal(navItemMatchesHash(byId.get('devices'), '#/updates'), true)

    // Role visibility: kb_manager reuses canonical NAV knowledge item; canViewAudit=false hides audit.
    const kbNav = visibleNav({ id: 'u1', name: 'KB', email: 'kb@example.com', role: 'member', capabilities: { consoleScope: 'kb_manager' } })
    assert.equal(kbNav.length, 1)
    assert.equal(kbNav[0].group, '配置与资产')
    assert.equal(kbNav[0].items.length, 1)
    assert.equal(kbNav[0].items[0], byId.get('knowledge'))
    assert.equal(resolveNavItemHref(kbNav[0].items[0], { ...zeroCounts, kbPendingSubmissions: 4 }), '#/knowledge?view=submissions')
    assert.equal(resolveNavItemHref(kbNav[0].items[0], zeroCounts), '#/knowledge')

    const sysNav = visibleNav({ id: 'u2', name: 'Sys', email: 'sys@example.com', role: 'sysadmin', capabilities: { consoleScope: 'full', canViewAudit: false } })
    const sysIds = sysNav.flatMap((g) => g.items.map((item) => item.id))
    assert.equal(sysIds.includes('audit'), false)
    assert.equal(sysIds.includes('security'), true)

    // warnHref must only redirect actionable roles, never read-only auditor or secadmin without permission.
    const pendingCounts = { ...zeroCounts, skillPendingSubmissions: 2, kbPendingSubmissions: 3, pendingApprovals: 4 }
    const auditorUser = { id: 'u3', name: 'Aud', email: 'aud@example.com', role: 'auditor', capabilities: { consoleScope: 'full', canManageSystem: false, canManageKbGlobal: false, canViewAudit: true } }
    assert.equal(resolveNavItemHref(byId.get('skills'), pendingCounts, { user: auditorUser }), '#/skills')
    assert.equal(resolveNavItemHref(byId.get('knowledge'), pendingCounts, { user: auditorUser }), '#/knowledge')
    assert.equal(resolveNavItemHref(byId.get('schedules'), pendingCounts, { user: auditorUser }), '#/schedules')

    const secUser = { id: 'u4', name: 'Sec', email: 'sec@example.com', role: 'secadmin', capabilities: { consoleScope: 'full', canManageSystem: false, canManageSecurity: true, canManageKbGlobal: false, canViewAudit: false } }
    assert.equal(resolveNavItemHref(byId.get('schedules'), pendingCounts, { user: secUser }), '#/schedules')
    assert.equal(resolveNavItemHref(byId.get('skills'), pendingCounts, { user: secUser }), '#/skills')
    assert.equal(resolveNavItemHref(byId.get('knowledge'), pendingCounts, { user: secUser }), '#/knowledge')

    // Inside a module detail route (e.g. #/knowledge/sp_1/documents), clicking the sidebar link returns to list instead of looping into submissions.
    const sysAdminUser = { id: 'u5', name: 'Admin', email: 'admin@example.com', role: 'sysadmin', capabilities: { consoleScope: 'full', canManageSystem: true, canManageKbGlobal: true, canViewAudit: false } }
    assert.equal(resolveNavItemHref(byId.get('knowledge'), pendingCounts, { user: sysAdminUser, activePathHash: '#/knowledge/sp_1/documents' }), '#/knowledge')
    assert.equal(resolveNavItemHref(byId.get('skills'), pendingCounts, { user: sysAdminUser, activePathHash: '#/skills/my-skill' }), '#/skills')
    // On #/approvals (not starting with #/schedules/), warnHref remains #/approvals.
    assert.equal(resolveNavItemHref(byId.get('schedules'), pendingCounts, { user: sysAdminUser, activePathHash: '#/approvals' }), '#/approvals')
  })

  test('isAllowedOidcIssuer aligns frontend IPv6 ULA, public-domain, and control-plane rules with server policy', async () => {
    const { isAllowedOidcIssuer } = await import('../../../apps/console/src/page-identity.ts')
    const intranet = { mode: 'intranet', allowPrivateEndpoints: false, allowedPrivateHosts: [] }
    const allowAll = { mode: 'allow-all', allowPrivateEndpoints: true, allowedPrivateHosts: [] }
    assert.equal(isAllowedOidcIssuer('http://fcorp.example.com/oidc', allowAll), false)
    assert.equal(isAllowedOidcIssuer('http://fdic.gov/oidc', allowAll), false)
    assert.equal(isAllowedOidcIssuer('http://[fd12:3456:789a::1]:8080/realms/corp', intranet), true)
    assert.equal(isAllowedOidcIssuer('http://[fd00:ec2::254]/oidc', intranet), false)
    assert.equal(isAllowedOidcIssuer('http://server.corp.internal:8080/oidc', intranet), true)
    assert.equal(isAllowedOidcIssuer('http://orchestrator:8091/oidc', intranet), false)
    assert.equal(isAllowedOidcIssuer('http://dsmatrix-orchestrator.dsmatrix.svc.cluster.local:8091/oidc', intranet), false)
  })
}
